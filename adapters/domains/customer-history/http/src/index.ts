import { CATALOG_KEY_PATTERN } from '@r4-adapters/domains';

/**
 * (ADR-083) What a customer already owns and the compatible complements, for `customer.owned_and_suggested@1`:
 *
 *   1. Customer Profile   POST /v1/capabilities/customer/owned-products  { phone }  → owned products + a customer reference
 *   2. opportunity engine GET  /internal/v1/customers/{customerRef}/opportunities   → the opportunities of the latest run
 *
 * Transport only, outside R4 Core. The customer reference is personal data: it lives in one function's memory between
 * the two calls and is never returned, logged or stored (nor is the phone or a token). Every answer is projected by
 * allowlist (names, catalog keys, year-month, relation label): amounts, scores, campaign keys and unknown fields never
 * leave this module. An owner's failure is never thrown: the caller always gets a typed outcome.
 *
 * Configuration (each service is optional; without Customer Profile the outcome is `unavailable/not_configured`,
 * without the opportunity engine a found history carries no suggestions):
 *   R4_CUSTOMER_PROFILE_BASE_URL        the Customer Profile service (the existing variable: same service)
 *   R4_CUSTOMER_PROFILE_BEARER_TOKEN    R4's token there (secret: never printed); needs customer.owned_products.read
 *   R4_CUSTOMER_OWNED_TIMEOUT_MS        optional, 200–2500 ms (default 2500)
 *   R4_OPPORTUNITY_ENGINE_BASE_URL      the opportunity engine
 *   R4_OPPORTUNITY_ENGINE_BEARER_TOKEN  R4's token there (secret: never printed)
 *   R4_OPPORTUNITY_ENGINE_TIMEOUT_MS    optional, 200–2500 ms (default 2500)
 * A URL without its token (or the reverse), a malformed value, or a non-local URL without https and the network opt-in
 * is a configuration error, never a silent fallback. R4_CUSTOMER_MODE is not read: it gates the sales-context adapter.
 */
export interface CustomerHistoryEndpoint {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly timeoutMs: number;
}

export interface CustomerHistoryConfig {
  readonly profile: CustomerHistoryEndpoint | null;
  readonly opportunities: CustomerHistoryEndpoint | null;
}

export const CUSTOMER_HISTORY_TIMEOUT_MAX_MS = 2_500;
export const OWNED_PRODUCTS_ROUTE = '/v1/capabilities/customer/owned-products';
/** Hard bound of an answer, in characters (40 owned products, or one customer's opportunities, are far below it). */
const MAX_RESPONSE_CHARS = 256 * 1024;
/**
 * The customer reference is an opaque `<source>:<id>` token of Customer Profile. Only its shape is checked, before it
 * becomes a URL path segment: anything else is an invalid answer, never a request.
 */
const CUSTOMER_REF = /^[a-z]{2,8}:[A-Za-z0-9._-]{1,40}$/;
const YEAR_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export function loadCustomerHistoryConfig(env: Readonly<Record<string, string | undefined>>, options: { readonly allowNetwork: boolean }): CustomerHistoryConfig {
  return {
    profile: endpoint(env, 'R4_CUSTOMER_PROFILE_BASE_URL', 'R4_CUSTOMER_PROFILE_BEARER_TOKEN', 'R4_CUSTOMER_OWNED_TIMEOUT_MS', options.allowNetwork),
    opportunities: endpoint(env, 'R4_OPPORTUNITY_ENGINE_BASE_URL', 'R4_OPPORTUNITY_ENGINE_BEARER_TOKEN', 'R4_OPPORTUNITY_ENGINE_TIMEOUT_MS', options.allowNetwork),
  };
}

function endpoint(env: Readonly<Record<string, string | undefined>>, urlName: string, tokenName: string, timeoutName: string, allowNetwork: boolean): CustomerHistoryEndpoint | null {
  const rawUrl = env[urlName]?.trim();
  const bearerToken = env[tokenName]?.trim();
  if (!rawUrl && !bearerToken) return null;
  if (!rawUrl || !bearerToken) throw new Error(`${urlName} and ${tokenName} go together: one is missing`);
  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    throw new Error(`${urlName} is not a URL`);
  }
  if (base.search || base.hash || base.username || base.password) throw new Error(`${urlName} must not carry credentials, a query or a fragment`);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new Error(`${urlName} must be http(s)`);
  const loopback = base.hostname === 'localhost' || base.hostname === '127.0.0.1' || base.hostname === '[::1]';
  if (!loopback && !allowNetwork) throw new Error(`refusing a non-local ${urlName} without R4_PROD_ALLOW_NETWORK=true`);
  if (!loopback && base.protocol !== 'https:') throw new Error(`a non-local ${urlName} must use https`);
  if (!/^[\x21-\x7e]{32,512}$/.test(bearerToken)) throw new Error(`${tokenName} is not a plausible token (32–512 printable characters)`);
  const rawTimeout = env[timeoutName]?.trim();
  const timeoutMs = !rawTimeout ? CUSTOMER_HISTORY_TIMEOUT_MAX_MS : /^\d{1,5}$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
  if (!(timeoutMs >= 200 && timeoutMs <= CUSTOMER_HISTORY_TIMEOUT_MAX_MS)) throw new Error(`${timeoutName} must be an integer between 200 and ${CUSTOMER_HISTORY_TIMEOUT_MAX_MS}`);
  return { baseUrl: base.toString().replace(/\/+$/, ''), bearerToken, timeoutMs };
}

export interface OwnedProduct {
  /** The catalog key, or null for a product bought outside the store catalog. */
  readonly productKey: string | null;
  readonly name: string;
  /** Year-month of the last purchase (`YYYY-MM`). */
  readonly lastPurchasedOn: string;
}

export interface SuggestedProduct {
  readonly productKey: string;
  readonly name: string;
  /** The signed relation's label (for example «Discos sugeridos») and the owned product it complements. */
  readonly relationLabel: string;
  readonly anchorName: string;
}

/** Why there is nothing to use: a code for metrics, never personal data. */
export type CustomerHistoryFailure = 'not_configured' | 'timeout' | 'unreachable' | 'invalid_response' | `http_${number}`;

export type CustomerHistory =
  | {
      readonly status: 'found';
      readonly owned: readonly OwnedProduct[];
      /** Best rank first. */
      readonly suggestions: readonly SuggestedProduct[];
      /** null: the opportunities were read; otherwise why they were not (the owned products still stand). */
      readonly suggestionsFailure: CustomerHistoryFailure | null;
    }
  | { readonly status: 'not_found' | 'ambiguous' }
  | { readonly status: 'unavailable'; readonly reason: CustomerHistoryFailure };

/** The subset of `fetch` the client uses (injected). `redirect: 'manual'`: a 3xx is never followed. */
export type CustomerHistoryFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: 'manual' },
) => Promise<{ status: number; text(): Promise<string> }>;

export class CustomerHistoryHttpClient {
  readonly bindingKind = 'http' as const;
  readonly #config: CustomerHistoryConfig;
  readonly #fetch: CustomerHistoryFetch;

  constructor(options: { readonly config: CustomerHistoryConfig; readonly fetch: CustomerHistoryFetch }) {
    this.#config = options.config;
    this.#fetch = options.fetch;
  }

  /** `phone`: the conversation's verified number as `+56` and 9 digits. Never throws for an owner's failure. */
  async ownedAndSuggested(phone: string, options: { readonly signal?: AbortSignal } = {}): Promise<CustomerHistory> {
    const profile = this.#config.profile;
    if (!profile) return { status: 'unavailable', reason: 'not_configured' };
    const answer = await this.#json(profile, 'POST', OWNED_PRODUCTS_ROUTE, JSON.stringify({ phone }), options.signal);
    if ('failure' in answer) return { status: 'unavailable', reason: answer.failure };
    const body = answer.json;
    if (body.status === 'not_found' || body.status === 'ambiguous') return { status: body.status };
    const customerRef = body.customerRef;
    if (body.status !== 'found' || typeof customerRef !== 'string' || !CUSTOMER_REF.test(customerRef) || !Array.isArray(body.owned)) return { status: 'unavailable', reason: 'invalid_response' };
    const owned = body.owned.flatMap((raw): OwnedProduct[] => {
      const p = record(raw);
      const name = text(p.name);
      if (name === null || typeof p.lastPurchasedOn !== 'string' || !YEAR_MONTH.test(p.lastPurchasedOn)) return [];
      return [{ productKey: catalogKey(p.productKey), name, lastPurchasedOn: p.lastPurchasedOn }];
    });
    const found = (suggestions: readonly SuggestedProduct[], suggestionsFailure: CustomerHistoryFailure | null): CustomerHistory => ({ status: 'found', owned, suggestions, suggestionsFailure });
    const engine = this.#config.opportunities;
    if (!engine) return found([], 'not_configured');
    const read = await this.#json(engine, 'GET', `/internal/v1/customers/${encodeURIComponent(customerRef)}/opportunities`, undefined, options.signal);
    if ('failure' in read) return found([], read.failure);
    if (!Array.isArray(read.json.opportunities)) return found([], 'invalid_response');
    const ranked = read.json.opportunities.flatMap((raw): (SuggestedProduct & { rank: number })[] => {
      const o = record(raw);
      const productKey = catalogKey(o.targetProductKey);
      const [name, relationLabel, anchorName] = [text(o.targetName), text(record(o.relation).label), text(record(o.anchor).name)];
      if (productKey === null || name === null || relationLabel === null || anchorName === null) return [];
      return [{ productKey, name, relationLabel, anchorName, rank: typeof o.rank === 'number' && Number.isFinite(o.rank) ? o.rank : Number.MAX_SAFE_INTEGER }];
    });
    // Best rank first (ties keep the engine's order); the rank itself stays here.
    return found(ranked.sort((a, b) => a.rank - b.rank).map(({ rank: _rank, ...suggestion }) => suggestion), null);
  }

  async #json(endpoint: CustomerHistoryEndpoint, method: 'GET' | 'POST', path: string, body: string | undefined, caller: AbortSignal | undefined): Promise<{ json: Record<string, unknown> } | { failure: CustomerHistoryFailure }> {
    const deadline = AbortSignal.timeout(endpoint.timeoutMs);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    let raw: string;
    try {
      const response = await this.#fetch(`${endpoint.baseUrl}${path}`, {
        method,
        headers: { accept: 'application/json', authorization: `Bearer ${endpoint.bearerToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body }),
        signal,
        redirect: 'manual',
      });
      if (response.status !== 200) return { failure: `http_${response.status}` };
      // ponytail: the body is bounded by the deadline, then by length, not streamed against a byte cap; stream it if these services ever sit outside our own network.
      raw = await response.text();
    } catch {
      return { failure: signal.aborted ? 'timeout' : 'unreachable' };
    }
    if (raw.length > MAX_RESPONSE_CHARS) return { failure: 'invalid_response' };
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { json: parsed as Record<string, unknown> } : { failure: 'invalid_response' };
    } catch {
      return { failure: 'invalid_response' };
    }
  }
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
/** A display text: one line, trimmed, at most 120 characters; null when there is none. */
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, 120) : null);
const catalogKey = (value: unknown): string | null => (typeof value === 'string' && CATALOG_KEY_PATTERN.test(value) ? value : null);
