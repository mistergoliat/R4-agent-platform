import { createHmac, timingSafeEqual } from 'node:crypto';
import { FEEDBACK_COMMENT_MAX, FEEDBACK_VALUES } from '@r4/live-ops';
import type {
  CanonicalInbound,
  ContactBridgeEvent,
  ContactFeedbackEvent,
  ContactPresenceEvent,
  DataUseEvent,
  FeedbackValue,
  HeaderBag,
  InboundChannelAdapter,
  OutboundChannelAdapter,
  OutboundSubmission,
  ParsedNotification,
  RejectedInbound,
  SubmissionResult,
  VerifiedAccount,
  VerifiedAccountEvent,
} from '@r4/live-ops';

/**
 * Web chat channel (ADR-046). The edge (the service behind the website's chat iframe) is the "provider": it owns visitor
 * sessions and consent, signs every notification it sends to R4, and receives R4's replies. This adapter is pure transport:
 * it knows no agent, store, product or cart. The only page information it carries is a validated, explicitly unverified
 * hint appended to the visitor's text and (ADR-079 D2) the open product as the input's structured context. (ADR-084)
 * It also verifies the store's signed proof of the visitor's session, which the edge carries but cannot forge.
 *
 * Signature (both directions): `x-r4-web-timestamp: <epoch ms>` and `x-r4-web-signature: sha256=<hex>` where the hex is
 * HMAC-SHA256(secret, `${timestamp}.${rawBody}`). Fails closed on a missing, malformed, stale or wrong signature.
 */
export const WEB_CHANNEL_ID = 'web';
export const WEB_EDGE_CONTRACT_REF = 'r4-web-edge v1 (ADR-046): signed JSON events in, signed text out';
export const WEB_SIGNATURE_HEADER = 'x-r4-web-signature';
export const WEB_TIMESTAMP_HEADER = 'x-r4-web-timestamp';
const PAGES = ['index', 'product', 'category', 'cart', 'search', 'other'] as const;
/**
 * (2026-12-09, store module 0.6.38) On a phone the store's chat button says one short phrase and the chat shows it as
 * the agent's first message; the visitor's next message carries its code. The phrase is written here, from the code:
 * no browser text reaches the agent.
 */
const INVITES: Readonly<Record<string, string>> = Object.freeze({ elegir: '¿Te ayudo a elegir?', parecido: '¿Te muestro uno parecido?', despacho: '¿Te calculo el despacho?', buscas: '¿Qué buscas hoy?', buscar: '¿Te ayudo a buscarlo?' });

/** What the agent can say it is doing while it works (ADR-046): a catalog search, Discover, a product or a shipping quote. */
export const WEB_PROGRESS_STEPS = ['search', 'discover', 'product', 'shipping', 'build'] as const;
export type WebProgressStep = (typeof WEB_PROGRESS_STEPS)[number];
/** (Daily spend cap) open · new_closed (new conversations get the notice) · closed (every message gets it). */
export const WEB_BUDGET_STATES = ['open', 'new_closed', 'closed'] as const;
export type WebBudgetState = (typeof WEB_BUDGET_STATES)[number];
const SLUG = /^[a-z][a-z0-9.-]{0,63}$/;
const REF = /^[A-Za-z0-9_-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEFORE_SEND = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export interface WebChannelConfig {
  /** The site this deployment serves (the edge's account), e.g. `my-store`. */
  readonly accountRef: string;
  readonly sharedSecret: string;
  /** Base URL of the edge's R4 endpoints (`/r4/v1/outbound`, `/r4/v1/working`). */
  readonly edgeUrl: string;
  readonly maxSkewMs: number;
  /** (ADR-084) The key the store signs session proofs with, and the shop it names. Null: every proof is dropped. */
  readonly storeSession: { readonly key: string; readonly shop: string } | null;
  /** (ADR-091) The notice the chat shows before asking to use past purchases. Null: a grant is refused (a refusal or a revocation never is). */
  readonly dataNoticeVersion: string | null;
}

const NOTICE_VERSION = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function loadWebChannelConfig(env: Readonly<Record<string, string | undefined>>, options: { readonly allowNetwork: boolean }): WebChannelConfig {
  const accountRef = env.R4_WEB_ACCOUNT_REF?.trim() ?? '';
  const sharedSecret = env.R4_WEB_SHARED_SECRET ?? '';
  const edgeUrl = (env.R4_WEB_EDGE_URL?.trim() ?? '').replace(/\/+$/, '');
  const maxSkewMs = Number(env.R4_WEB_MAX_SKEW_MS ?? 300_000);
  const storeKey = env.R4_WEB_STORE_SESSION_KEY ?? '';
  const storeShop = env.R4_WEB_STORE_SESSION_SHOP?.trim() ?? '';
  const dataNoticeVersion = env.R4_WEB_DATA_NOTICE_VERSION?.trim() || null;
  const problems: string[] = [];
  if (dataNoticeVersion && !NOTICE_VERSION.test(dataNoticeVersion)) problems.push('R4_WEB_DATA_NOTICE_VERSION must be 1 to 40 characters of a-z, 0-9, dot, dash or underscore');
  if (dataNoticeVersion && !storeKey) problems.push('R4_WEB_DATA_NOTICE_VERSION needs R4_WEB_STORE_SESSION_KEY (a permission needs a verified account)');
  if (!SLUG.test(accountRef)) problems.push('R4_WEB_ACCOUNT_REF must be a slug');
  if (sharedSecret.length < 32) problems.push('R4_WEB_SHARED_SECRET must have at least 32 characters');
  if (storeKey) {
    if (storeKey.length < 32 || storeKey.length > 200) problems.push('R4_WEB_STORE_SESSION_KEY must have 32 to 200 characters');
    // The edge holds the shared secret; it must never be able to sign a store session.
    if (storeKey === sharedSecret) problems.push('R4_WEB_STORE_SESSION_KEY must differ from R4_WEB_SHARED_SECRET');
    if (!SLUG.test(storeShop)) problems.push('R4_WEB_STORE_SESSION_SHOP must be a slug when R4_WEB_STORE_SESSION_KEY is set');
  }
  let url: URL | null = null;
  try {
    url = new URL(edgeUrl);
  } catch {
    problems.push('R4_WEB_EDGE_URL must be an absolute URL');
  }
  if (url) {
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) problems.push('R4_WEB_EDGE_URL must be https (http only on loopback)');
    if (!loopback && !options.allowNetwork) problems.push('a non-loopback R4_WEB_EDGE_URL requires R4_PROD_ALLOW_NETWORK=true');
  }
  if (!Number.isInteger(maxSkewMs) || maxSkewMs < 1_000 || maxSkewMs > 900_000) problems.push('R4_WEB_MAX_SKEW_MS must be an integer in [1000, 900000]');
  if (problems.length > 0) throw new Error(`invalid web channel configuration: ${problems.join('; ')}`);
  return Object.freeze({ accountRef, sharedSecret, edgeUrl, maxSkewMs, storeSession: storeKey ? Object.freeze({ key: storeKey, shop: storeShop }) : null, dataNoticeVersion });
}

/** Never echoes a secret. */
export function describeWebChannelConfig(config: WebChannelConfig): Record<string, string> {
  return { channel: WEB_CHANNEL_ID, accountRef: config.accountRef, edgeUrl: config.edgeUrl, sharedSecret: 'set', storeSession: config.storeSession ? `on (${config.storeSession.shop})` : 'off', dataNotice: config.dataNoticeVersion ?? 'off' };
}

/** (ADR-084 D1) A store session proof holds 10 minutes from its issue; R4 allows 60 s of clock skew either way. */
export const STORE_SESSION_TTL_S = 600;
const STORE_SESSION_SKEW_S = 60;
const STORE_SESSION_CLAIM = /^s1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const STORE_SESSION_KEYS = new Set(['v', 'shop', 'sub', 'hint', 'conv', 'iat', 'exp']);
const STORE_ACCOUNT = /^[1-9][0-9]{0,9}$/;
/** The masked account email as the store writes it (`an***@example.com`): printable, no spaces, one @. */
const STORE_ACCOUNT_HINT = /^[\x21-\x3f\x41-\x7e]{1,2}\*\*\*@[\x21-\x3f\x41-\x7e]{1,253}$/;
const storeSessionMac = (key: string, body: string): string => createHmac('sha256', key).update(`r4-store-session|s1|${body}`, 'utf8').digest('base64url');

/** (ADR-084 D1) What the store signs: `s1.<payload in base64url>.<HMAC-SHA256 in base64url>` (tests and tooling). */
export function signStoreSessionClaim(key: string, payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `s1.${body}.${storeSessionMac(key, body)}`;
}

/** What a card of the chat carries to the store: the reference of one suggestion, for one product, in one conversation. */
export interface SuggestionToken {
  readonly suggestionId: string;
  readonly productId: number;
  readonly variantId: number;
  readonly conversationRef: string;
  /** Epoch seconds. */
  readonly expiresAt: number;
}
/** `g1.<payload in base64url>.<HMAC-SHA256 in base64url>`, with the key the store and R4 share: the edge and the browser can only carry it. */
export function signSuggestion(key: string, t: SuggestionToken): string {
  const body = Buffer.from(JSON.stringify({ r: t.suggestionId, p: t.productId, a: t.variantId, c: t.conversationRef, e: t.expiresAt }), 'utf8').toString('base64url');
  return `g1.${body}.${createHmac('sha256', key).update(`r4-suggestion|g1|${body}`, 'utf8').digest('base64url')}`;
}
const SUGGESTION_TTL_S = 12 * 3_600;
/** The products a text shows as cards, in its order and without repeating one (the edge's own markers and limit). */
export function citedProducts(text: string): { productKey: string; variantId: number }[] {
  const out = new Map<string, { productKey: string; variantId: number }>();
  for (const m of text.matchAll(/\[\[P([1-9]\d{0,8})(?:-V(\d{1,9}))?(?: ?x(?:10|[1-9]))?\]\]/g)) out.set(`${m[1]!}-${m[2] ?? '0'}`, { productKey: `P${m[1]!}`, variantId: Number(m[2] ?? 0) });
  return [...out.values()].slice(0, 6);
}
export type SuggestionReferences = (conversationRef: string, products: readonly { productKey: string; variantId: number }[]) => Promise<readonly { productKey: string; variantId: number; suggestionId: string }[] | null>;

export type StoreSessionVerification = { readonly ok: true; readonly issuedAt: string; readonly account: VerifiedAccount | null } | { readonly ok: false; readonly reason: string };

/**
 * (ADR-084 D1) Verifies the store's proof of the visitor's session in one conversation: a valid signature (constant
 * time), not expired (`exp` = `iat` + 10 min) nor issued in the future, the configured shop and this very conversation.
 * The payload has exactly v, shop, sub, hint, conv, iat (an `exp` key, when present, must be `iat` + 600). `sub` null
 * (with `hint` null) is a valid proof that there is no session: its account is null. The reason never carries the claim.
 */
export function verifyStoreSessionClaim(claim: unknown, expected: { readonly key: string; readonly shop: string; readonly conversationRef: string }, nowMs: number): StoreSessionVerification {
  const fail = (reason: string) => ({ ok: false as const, reason });
  const match = typeof claim === 'string' && claim.length <= 1024 ? STORE_SESSION_CLAIM.exec(claim) : null;
  if (!match) return fail('malformed');
  const body = match[1]!;
  const want = Buffer.from(storeSessionMac(expected.key, body));
  const got = Buffer.from(match[2]!);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return fail('invalid_signature');
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return fail('malformed');
  }
  if (!isObject(p) || Object.keys(p).some((k) => !STORE_SESSION_KEYS.has(k)) || p.v !== 1 || typeof p.shop !== 'string' || typeof p.conv !== 'string' || !Number.isSafeInteger(p.iat) || (p.iat as number) <= 0) return fail('malformed');
  const iat = p.iat as number;
  const exp = iat + STORE_SESSION_TTL_S;
  if (p.exp !== undefined && p.exp !== exp) return fail('malformed');
  const signedIn = typeof p.sub === 'string' && STORE_ACCOUNT.test(p.sub) && typeof p.hint === 'string' && STORE_ACCOUNT_HINT.test(p.hint);
  if (!signedIn && !(p.sub === null && p.hint === null)) return fail('malformed');
  const now = nowMs / 1000;
  if (iat > now + STORE_SESSION_SKEW_S) return fail('issued_in_future');
  if (exp + STORE_SESSION_SKEW_S <= now) return fail('expired');
  if (p.shop !== expected.shop) return fail('other_shop');
  if (p.conv !== expected.conversationRef) return fail('other_conversation');
  const at = (s: number) => new Date(s * 1000).toISOString();
  return { ok: true, issuedAt: at(iat), account: signedIn ? { issuer: `store:${expected.shop}`, ref: p.sub as string, hint: p.hint as string, until: at(exp) } : null };
}

export function signWebBody(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')}`;
}

export function verifyWebSignature(secret: string, headers: HeaderBag, rawBody: string, maxSkewMs: number, now = Date.now()): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const timestamp = headers[WEB_TIMESTAMP_HEADER] ?? '';
  const signature = headers[WEB_SIGNATURE_HEADER] ?? '';
  if (!timestamp || !signature) return { ok: false, reason: 'missing_signature' };
  if (!/^\d{13}$/.test(timestamp) || !/^sha256=[0-9a-f]{64}$/.test(signature)) return { ok: false, reason: 'invalid_signature_format' };
  if (Math.abs(now - Number(timestamp)) > maxSkewMs) return { ok: false, reason: 'stale_signature' };
  const expected = Buffer.from(signWebBody(secret, timestamp, rawBody));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The page hint, rebuilt from validated values only (an enum and an integer; no free text from the browser). It stays
 * part of the visitor's own message and says so: the browser is not an authority, the agent verifies with its owners.
 */
export function pageHint(context: unknown): string | null {
  if (!isObject(context) || !PAGES.includes(context.page as (typeof PAGES)[number])) return null;
  const parts: string[] = [];
  const productId = positiveId(context.productId);
  if (context.page === 'product' && productId !== null) {
    const variant = positiveId(context.productAttributeId);
    parts.push(`el cliente está viendo la ficha del producto P${String(productId)}${variant !== null ? ` con la opción ${catalogKey(productId, variant)} elegida` : ''}`);
  } else if (context.page === 'cart') {
    parts.push('el cliente está en su carrito');
  } else if (context.page === 'category') {
    parts.push('el cliente está viendo una categoría');
  }
  const cart = itemLines(context.cart);
  if (cart.length) parts.push(`su carrito tiene ${cart.join(', ')}`);
  const kit = itemLines(context.kit);
  if (kit.length) parts.push(`en Mi gym armó ${kit.join(', ')}`);
  const invite = typeof context.invite === 'string' && Object.hasOwn(INVITES, context.invite) ? INVITES[context.invite] : undefined;
  if (invite) parts.push(`el chat le mostró «${invite}» como tu primer mensaje y el cliente responde a eso`);
  return parts.length ? `[Contexto informado por el navegador, no verificado: ${parts.join('; ')}.]` : null;
}

/**
 * (ADR-079 D2) The input context of a message: only the open product page, rebuilt from validated integers (its catalog
 * key and, when an option is chosen, the option's key). Like the hint, the browser is no authority: it can only select
 * the read an agent definition prepares; the data comes from the catalog.
 */
export function pageContext(context: unknown): CanonicalInbound['context'] {
  if (!isObject(context) || context.page !== 'product') return undefined;
  const productId = positiveId(context.productId);
  if (productId === null) return undefined;
  const variant = positiveId(context.productAttributeId);
  return { page: 'product', productKey: catalogKey(productId, 0), ...(variant !== null ? { itemKey: catalogKey(productId, variant) } : {}) };
}

const positiveId = (v: unknown): number | null => (Number.isInteger(v) && (v as number) > 0 && (v as number) < 1e9 ? (v as number) : null);
const catalogKey = (productId: number, variantId: number): string => (variantId > 0 ? `P${String(productId)}-V${String(variantId)}` : `P${String(productId)}`);

/** Up to 10 `{productId, productAttributeId, quantity}` lines rebuilt as catalog keys and quantities; anything else is dropped. */
function itemLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((line: unknown) => {
    if (!isObject(line)) return [];
    const productId = positiveId(line.productId);
    const variantId = line.productAttributeId === 0 ? 0 : positiveId(line.productAttributeId);
    const quantity = line.quantity;
    if (productId === null || variantId === null || !Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 99) return [];
    return [`${catalogKey(productId, variantId)} x${String(quantity)}`];
  });
}

export class WebInboundAdapter implements InboundChannelAdapter {
  readonly channel = WEB_CHANNEL_ID;
  /** One visitor session = one conversation; the edge signs that the sender is the session. */
  readonly directConversations = true;
  readonly #config: WebChannelConfig;
  readonly #now: () => number;

  constructor(config: WebChannelConfig, options: { readonly now?: () => number } = {}) {
    this.#config = config;
    this.#now = options.now ?? Date.now;
  }

  verifySubscription() {
    return { ok: false as const, status: 404, reason: 'no_subscription_handshake' };
  }

  authenticate(rawBody: string, headers: HeaderBag) {
    return verifyWebSignature(this.#config.sharedSecret, headers, rawBody, this.#config.maxSkewMs, this.#now());
  }

  parse(rawBody: string): ParsedNotification {
    const inbound: CanonicalInbound[] = [];
    const rejected: RejectedInbound[] = [];
    const presence: ContactPresenceEvent[] = [];
    const feedback: ContactFeedbackEvent[] = [];
    const bridges: ContactBridgeEvent[] = [];
    const accounts: VerifiedAccountEvent[] = [];
    const dataUse: DataUseEvent[] = [];
    const dropped: string[] = [];
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return { inbound, statuses: [], rejected: [{ providerEventId: null, reason: 'invalid_json' }] };
    }
    if (!isObject(payload) || !Array.isArray(payload.events) || payload.events.length > 20) return { inbound, statuses: [], rejected: [{ providerEventId: null, reason: 'invalid_notification' }] };
    for (const e of payload.events) {
      const id = isObject(e) && typeof e.eventId === 'string' && REF.test(e.eventId) ? e.eventId : null;
      if (!isObject(e) || !id) {
        rejected.push({ providerEventId: id, reason: 'invalid_event' });
        continue;
      }
      if (e.accountRef !== this.#config.accountRef) {
        rejected.push({ providerEventId: id, reason: 'foreign_account' });
        continue;
      }
      const occurred = typeof e.occurredAt === 'string' ? new Date(e.occurredAt) : null;
      // (ADR-057 D3) The visitor opened the chat or left it: a hint for the desk, never an input of the conversation.
      if (e.type === 'presence') {
        if (typeof e.conversationRef !== 'string' || !REF.test(e.conversationRef) || (e.state !== 'present' && e.state !== 'away')) rejected.push({ providerEventId: id, reason: 'invalid_event' });
        else if (!occurred || Number.isNaN(occurred.getTime())) rejected.push({ providerEventId: id, reason: 'invalid_timestamp' });
        else presence.push({ accountRef: this.#config.accountRef, conversationRef: e.conversationRef, state: e.state, occurredAt: occurred.toISOString() });
        continue;
      }
      // (ADR-053 F2) The edge gave this conversation a bridge code: only its SHA-256 travels, never the code.
      if (e.type === 'bridge') {
        if (typeof e.conversationRef !== 'string' || !REF.test(e.conversationRef) || typeof e.codeSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.codeSha256)) rejected.push({ providerEventId: id, reason: 'invalid_event' });
        else bridges.push({ accountRef: this.#config.accountRef, conversationRef: e.conversationRef, codeSha256: e.codeSha256 });
        continue;
      }
      // (ADR-084 D2) The store's signed proof of the visitor's session in this conversation, verified here (the edge only
      // carries it). A proof that does not verify is dropped without effect; only the reason is kept, never the proof.
      if (e.type === 'store_session') {
        const session = this.#config.storeSession;
        if (typeof e.conversationRef !== 'string' || !REF.test(e.conversationRef) || typeof e.claim !== 'string') rejected.push({ providerEventId: id, reason: 'invalid_event' });
        else if (!session) dropped.push('not_configured');
        else {
          const verified = verifyStoreSessionClaim(e.claim, { key: session.key, shop: session.shop, conversationRef: e.conversationRef }, this.#now());
          if (verified.ok) accounts.push({ accountRef: this.#config.accountRef, conversationRef: e.conversationRef, issuedAt: verified.issuedAt, account: verified.account });
          else dropped.push(verified.reason);
        }
        continue;
      }
      // (ADR-091) The visitor's tap on the chat's own control. Only this purpose: a tap here never allows a message to them later.
      if (e.type === 'data_use') {
        const decision = e.decision === 'granted' || e.decision === 'denied' || e.decision === 'revoked' ? e.decision : null;
        const notice = typeof e.noticeVersion === 'string' && NOTICE_VERSION.test(e.noticeVersion) ? e.noticeVersion : null;
        if (typeof e.conversationRef !== 'string' || !REF.test(e.conversationRef) || !decision || e.purpose !== 'conversation_personalization') rejected.push({ providerEventId: id, reason: 'invalid_event' });
        else if (!occurred || Number.isNaN(occurred.getTime())) rejected.push({ providerEventId: id, reason: 'invalid_timestamp' });
        else if (decision === 'granted' && (notice === null || notice !== this.#config.dataNoticeVersion)) rejected.push({ providerEventId: id, reason: 'notice_not_current' });
        else dataUse.push({ accountRef: this.#config.accountRef, conversationRef: e.conversationRef, eventId: id, purpose: 'conversation_personalization', decision, noticeVersion: notice, occurredAt: occurred.toISOString() });
        continue;
      }
      // (ADR-067 D1) A rating of the conversation or of one reply: closed lists, delivered apart, never an input.
      if (e.type === 'feedback') {
        const scope = e.scope === 'conversation' || e.scope === 'message' ? e.scope : null;
        const value = scope && (FEEDBACK_VALUES[scope] as readonly unknown[]).includes(e.value) ? (e.value as FeedbackValue) : null;
        // A reply is rated by its outbound id (a UUID); the conversation card carries none.
        const outboundOk = scope === 'message' ? typeof e.outboundId === 'string' && UUID.test(e.outboundId) : e.outboundId == null;
        // Optional customer text, trimmed and cut to 500 characters (never mid code point). The bare «shown» card has none.
        const commentOk = e.comment == null || (typeof e.comment === 'string' && (value !== 'shown' || !e.comment.trim()));
        const comment = typeof e.comment === 'string' ? Array.from(e.comment.trim()).slice(0, FEEDBACK_COMMENT_MAX).join('') || null : null;
        if (typeof e.conversationRef !== 'string' || !REF.test(e.conversationRef) || !scope || !value || !outboundOk || !commentOk) rejected.push({ providerEventId: id, reason: 'invalid_event' });
        else if (!occurred || Number.isNaN(occurred.getTime())) rejected.push({ providerEventId: id, reason: 'invalid_timestamp' });
        else feedback.push({ accountRef: this.#config.accountRef, conversationRef: e.conversationRef, eventId: id, scope, value, outboundId: scope === 'message' ? (e.outboundId as string).toLowerCase() : null, comment, occurredAt: occurred.toISOString() });
        continue;
      }
      const text = typeof e.text === 'string' ? e.text.trim() : '';
      if (e.type !== 'message' || typeof e.conversationRef !== 'string' || !REF.test(e.conversationRef)) rejected.push({ providerEventId: id, reason: 'invalid_event' });
      else if (!occurred || Number.isNaN(occurred.getTime())) rejected.push({ providerEventId: id, reason: 'invalid_timestamp' });
      else if (!text) rejected.push({ providerEventId: id, reason: 'empty_text' });
      else {
        const hint = pageHint(e.context);
        const context = pageContext(e.context);
        const body = hint ? `${text.slice(0, 8000 - hint.length - 2)}\n\n${hint}` : text.slice(0, 8000);
        inbound.push({
          channel: WEB_CHANNEL_ID, accountRef: this.#config.accountRef, conversationRef: e.conversationRef, senderRef: e.conversationRef, providerEventId: id,
          occurredAt: occurred.toISOString(), content: { kind: 'text', text: body }, metadata: { page: isObject(e.context) && typeof e.context.page === 'string' ? e.context.page.slice(0, 16) : 'none' },
          ...(context ? { context } : {}),
        });
      }
    }
    return {
      inbound, statuses: [], rejected, ...(presence.length ? { presence } : {}), ...(feedback.length ? { feedback } : {}), ...(bridges.length ? { bridges } : {}),
      ...(accounts.length ? { verifiedAccounts: accounts } : {}), ...(dropped.length ? { droppedAccountProofs: dropped } : {}), ...(dataUse.length ? { dataUse } : {}),
    };
  }
}

export type WebFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * Text back to the edge, ONE submission per call, classified honestly (the delivery owner alone retries). The edge
 * deduplicates by R4's idempotency key, so a retried `not_sent` never doubles a message.
 *   2xx + messageId → accepted · 2xx without → unknown · 429 → not_sent · 400/401/403/404 → rejected
 *   5xx / other → unknown · connection refused/DNS → not_sent · timeout / reset after connect → unknown
 * The text goes verbatim, with the edge's markers on their own lines for the edge to render or act on and never show:
 * [[contacto]], [[nueva-conversacion]], [[opciones: A | B]], product keys like [[P1651]] and (ADR-067 D0) [[despedida]],
 * which shows the «¿Cómo te atendimos?» card.
 */
export class WebOutboundAdapter implements OutboundChannelAdapter {
  readonly channel = WEB_CHANNEL_ID;
  readonly bindingKind = 'real' as const;
  readonly contractRef = WEB_EDGE_CONTRACT_REF;
  readonly customerWindowMs = null;
  /** The edge answers a repeated idempotencyKey with the same messageId and shows the message once. */
  readonly dedupesByIdempotencyKey = true;
  readonly #config: WebChannelConfig;
  readonly #fetch: WebFetch;
  readonly #references: SuggestionReferences | null;

  /** `references`: who issues the reference of each product a reply shows. Absent, or no answer: the reply goes without them. */
  constructor(config: WebChannelConfig, options: { readonly fetch?: WebFetch; readonly references?: SuggestionReferences } = {}) {
    this.#config = config;
    this.#references = options.references ?? null;
    this.#fetch = options.fetch ?? (globalThis.fetch);
  }

  async submit(submission: OutboundSubmission, options: { readonly timeoutMs: number }): Promise<SubmissionResult> {
    const started = Date.now();
    const result = (r: Omit<SubmissionResult, 'latencyMs'>): SubmissionResult => ({ ...r, latencyMs: Date.now() - started });
    if (submission.accountRef !== this.#config.accountRef) return result({ outcome: 'rejected', providerMessageId: null, httpStatus: null, errorClass: 'foreign_account', errorCode: null, retryAfterMs: null });
    const body = { outboundId: submission.outboundId, idempotencyKey: submission.idempotencyKey, accountRef: submission.accountRef, conversationRef: submission.recipientRef, text: submission.text, ...(submission.origin === 'operator' ? { from: 'person', ...(submission.authorName ? { author: submission.authorName } : {}) } : await this.#suggestions(submission)) };
    const sent = await this.#post('/r4/v1/outbound', body, options.timeoutMs);
    if ('error' in sent) return result(sent.error);
    const { status, json } = sent;
    if (status >= 200 && status < 300) {
      const id = isObject(json) && typeof json.messageId === 'string' && json.messageId ? json.messageId.slice(0, 256) : null;
      return result(id ? { outcome: 'accepted', providerMessageId: id, httpStatus: status, errorClass: null, errorCode: null, retryAfterMs: null } : { outcome: 'unknown', providerMessageId: null, httpStatus: status, errorClass: 'protocol', errorCode: null, retryAfterMs: null });
    }
    const errorCode = isObject(json) && typeof json.error === 'string' ? json.error.slice(0, 32) : null;
    if (status === 429) return result({ outcome: 'not_sent', providerMessageId: null, httpStatus: status, errorClass: 'rate_limited', errorCode, retryAfterMs: null });
    if ([400, 401, 403, 404].includes(status)) return result({ outcome: 'rejected', providerMessageId: null, httpStatus: status, errorClass: status === 404 ? 'conversation_not_found' : status === 400 ? 'invalid_request' : 'auth', errorCode, retryAfterMs: null });
    return result({ outcome: 'unknown', providerMessageId: null, httpStatus: status, errorClass: status >= 500 ? 'provider_5xx' : 'unexpected_status', errorCode, retryAfterMs: null });
  }

  /** Only for the agent's own replies: what a person of the team recommends is theirs. A suggestion never holds a reply back. */
  async #suggestions(submission: OutboundSubmission): Promise<{ suggestions?: readonly { readonly id: number; readonly variantId: number; readonly token: string }[] }> {
    const key = this.#config.storeSession?.key, products = this.#references && key ? citedProducts(submission.text) : [];
    if (!this.#references || !key || products.length === 0) return {};
    const issued = await this.#references(submission.recipientRef, products).catch(() => null);
    if (!issued?.length) return {};
    const expiresAt = Math.floor(Date.now() / 1000) + SUGGESTION_TTL_S;
    return { suggestions: issued.map((s) => {
      const id = Number(s.productKey.slice(1));
      return { id, variantId: s.variantId, token: signSuggestion(key, { suggestionId: s.suggestionId, productId: id, variantId: s.variantId, conversationRef: submission.recipientRef, expiresAt }) };
    }) };
  }

  async signalWorking(signal: { readonly accountRef: string; readonly providerEventId: string }, options: { readonly timeoutMs: number }): Promise<boolean> {
    if (signal.accountRef !== this.#config.accountRef) return false;
    const sent = await this.#post('/r4/v1/working', { accountRef: signal.accountRef, eventId: signal.providerEventId }, options.timeoutMs).catch(() => null);
    return sent !== null && !('error' in sent) && sent.status >= 200 && sent.status < 300;
  }

  /**
   * What the agent is doing right now (a read it is making), so the chat can say it instead of only "working".
   * Best effort: never throws, and nothing depends on it. `detail` is display text for the visitor (a catalog name,
   * a commune, the agent's search words), cut to 80 characters.
   */
  async reportProgress(signal: { readonly accountRef: string; readonly providerEventId: string; readonly step: WebProgressStep; readonly detail: string | null; readonly products?: readonly string[] }, options: { readonly timeoutMs: number }): Promise<boolean> {
    if (signal.accountRef !== this.#config.accountRef || !WEB_PROGRESS_STEPS.includes(signal.step)) return false;
    const detail = typeof signal.detail === 'string' ? signal.detail.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 80) : '';
    // Catalog keys the edge may show as thumbnails (edge contract 0.5: at most 6, P<id>[-V<id>]).
    const products = (signal.products ?? []).filter((k) => /^P[1-9]\d{0,8}(?:-V\d{1,9})?$/u.test(k)).slice(0, 6);
    const sent = await this.#post('/r4/v1/working', { accountRef: signal.accountRef, eventId: signal.providerEventId, step: signal.step, ...(detail ? { detail } : {}), ...(products.length ? { products } : {}) }, options.timeoutMs).catch(() => null);
    return sent !== null && !('error' in sent) && sent.status >= 200 && sent.status < 300;
  }

  /**
   * (Daily spend cap) The chat's budget state for today, so the edge answers with the «sigue por WhatsApp» notice
   * instead of forwarding. Best effort: never throws; the edge treats a stale state as open.
   */
  async reportBudget(report: { readonly accountRef: string; readonly state: WebBudgetState; readonly spentUsd: number; readonly capUsd: number }, options: { readonly timeoutMs: number }): Promise<boolean> {
    if (report.accountRef !== this.#config.accountRef || !WEB_BUDGET_STATES.includes(report.state)) return false;
    const usd = (n: number) => Math.round(n * 100) / 100;
    const sent = await this.#post('/r4/v1/budget', { accountRef: report.accountRef, state: report.state, spentUsd: usd(report.spentUsd), capUsd: usd(report.capUsd) }, options.timeoutMs).catch(() => null);
    return sent !== null && !('error' in sent) && sent.status >= 200 && sent.status < 300;
  }

  async #post(path: string, payload: Json, timeoutMs: number): Promise<{ status: number; json: unknown } | { error: Omit<SubmissionResult, 'latencyMs'> }> {
    const raw = JSON.stringify(payload);
    const timestamp = String(Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.#fetch(`${this.#config.edgeUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [WEB_TIMESTAMP_HEADER]: timestamp, [WEB_SIGNATURE_HEADER]: signWebBody(this.#config.sharedSecret, timestamp, raw) },
        body: raw,
        signal: controller.signal,
      });
      const text = await response.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: response.status, json };
    } catch (error) {
      if (controller.signal.aborted) return { error: { outcome: 'unknown', providerMessageId: null, httpStatus: null, errorClass: 'timeout', errorCode: null, retryAfterMs: null } };
      const code = causeCode(error);
      return code && BEFORE_SEND.has(code)
        ? { error: { outcome: 'not_sent', providerMessageId: null, httpStatus: null, errorClass: 'network_before_send', errorCode: code, retryAfterMs: null } }
        : { error: { outcome: 'unknown', providerMessageId: null, httpStatus: null, errorClass: 'network_after_send', errorCode: code, retryAfterMs: null } };
    } finally {
      clearTimeout(timer);
    }
  }
}

function causeCode(error: unknown): string | null {
  const cause = isObject(error) && isObject(error.cause) ? error.cause : isObject(error) ? error : null;
  return cause && typeof cause.code === 'string' ? cause.code.slice(0, 32) : null;
}
export * from './reply-notice.js';
