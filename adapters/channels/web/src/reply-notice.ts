import { createHmac } from 'node:crypto';
import { ReplyNoticeSendError, type ReplyNotifier } from '@r4/live-ops';

/**
 * (ADR-081 D3d/e) The web channel's «someone replied» notice: an email with a signed link that opens only that
 * conversation on the edge (`GET {resumeUrl}?t=<token>`), sent through Gmail's HTTP API (no dependency). The text is a
 * fixed system notice, never model output, and carries nothing of the conversation.
 */

/** The edge keeps a conversation 7 days after its last activity: the link never outlives that. */
export const RESUME_TTL_MS = 7 * 24 * 3_600_000;

/** Edge contract: `v1.<b64url(JSON {r, e})>.<b64url(HMAC-SHA256(key, "r4-resume|v1|" + payload))>`, e in epoch seconds. */
export function resumeToken(key: string, conversationRef: string, expiresAt: Date): string {
  const payload = Buffer.from(JSON.stringify({ r: conversationRef, e: Math.floor(expiresAt.getTime() / 1000) })).toString('base64url');
  return `v1.${payload}.${createHmac('sha256', key).update(`r4-resume|v1|${payload}`).digest('base64url')}`;
}

export interface WebReplyNoticeConfig {
  readonly resumeKey: string;
  /** The edge's /volver page, e.g. https://chat.example/volver. */
  readonly resumeUrl: string;
  /** The store's name, as the contact knows it ("… te respondió en el chat de {brand}"). */
  readonly brand: string;
  readonly gmail: { readonly clientId: string; readonly clientSecret: string; readonly refreshToken: string };
  readonly from: { readonly address: string; readonly name: string };
  readonly replyTo: string | null;
}

/** Null unless R4_WEB_REPLY_NOTICE=on; then every value is required (refuses to start half-configured). */
export function loadWebReplyNoticeConfig(env: Readonly<Record<string, string | undefined>>): WebReplyNoticeConfig | null {
  if ((env.R4_WEB_REPLY_NOTICE ?? 'off') === 'off') return null;
  const v = (name: string) => env[name]?.trim() ?? '';
  const problems: string[] = [];
  if (env.R4_WEB_REPLY_NOTICE !== 'on') problems.push('R4_WEB_REPLY_NOTICE must be on or off');
  if (v('R4_WEB_RESUME_KEY').length < 32) problems.push('R4_WEB_RESUME_KEY must have at least 32 characters');
  if (!/^https:\/\/[^\s/]+\/\S*$/.test(v('R4_WEB_RESUME_URL'))) problems.push('R4_WEB_RESUME_URL must be an https URL');
  for (const name of ['R4_REPLY_NOTICE_BRAND', 'R4_MAIL_GMAIL_CLIENT_ID', 'R4_MAIL_GMAIL_CLIENT_SECRET', 'R4_MAIL_GMAIL_REFRESH_TOKEN', 'R4_MAIL_FROM_NAME']) if (!v(name)) problems.push(`${name} is required`);
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v('R4_MAIL_FROM_ADDRESS'))) problems.push('R4_MAIL_FROM_ADDRESS must be an email address');
  if (problems.length > 0) throw new Error(`invalid reply notice configuration: ${problems.join('; ')}`);
  return Object.freeze({
    resumeKey: v('R4_WEB_RESUME_KEY'),
    resumeUrl: v('R4_WEB_RESUME_URL'),
    brand: v('R4_REPLY_NOTICE_BRAND'),
    gmail: { clientId: v('R4_MAIL_GMAIL_CLIENT_ID'), clientSecret: v('R4_MAIL_GMAIL_CLIENT_SECRET'), refreshToken: v('R4_MAIL_GMAIL_REFRESH_TOKEN') },
    from: { address: v('R4_MAIL_FROM_ADDRESS'), name: v('R4_MAIL_FROM_NAME') },
    replyTo: v('R4_MAIL_REPLY_TO') || null,
  });
}

/** Never echoes a secret. */
export function describeWebReplyNoticeConfig(config: WebReplyNoticeConfig | null): Record<string, string> {
  return config ? { replyNotice: 'on', resumeUrl: config.resumeUrl, mailFrom: config.from.address, mailProvider: 'gmail' } : { replyNotice: 'off' };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** RFC 2047 for a non-ASCII header value. */
const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
/** A person's display name, as a single safe line. */
const cleanName = (s: string | null) => (s ?? '').replace(/[\r\n<>"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

/** The notice's MIME message (text and HTML). Exported for tests. */
export function replyNoticeMessage(config: WebReplyNoticeConfig, to: string, authorName: string | null, link: string, noticeId: string): string {
  const who = cleanName(authorName) || 'El equipo';
  const subject = `${who} te respondió en el chat de ${config.brand}`;
  const text = `Hola:\n\n${who} te respondió en el chat de ${config.brand}. Para leer la respuesta y seguir la conversación, abre este enlace:\n\n${link}\n\nEl enlace abre solo tu conversación y sirve por 7 días. Si no escribiste en nuestro chat, ignora este correo.\n`;
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#222;line-height:1.5">`
    + `<p>Hola:</p><p><b>${escapeHtml(who)}</b> te respondió en el chat de ${escapeHtml(config.brand)}. Para leer la respuesta y seguir la conversación:</p>`
    + `<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#e6007e;color:#fff;padding:12px 20px;border-radius:5px;text-decoration:none">Volver a la conversación</a></p>`
    + `<p style="color:#666;font-size:13px">El enlace abre solo tu conversación y sirve por 7 días. Si no escribiste en nuestro chat, ignora este correo.</p></body></html>`;
  const boundary = `r4-${noticeId}`;
  return [
    `From: ${header(config.from.name)} <${config.from.address}>`,
    `To: <${to}>`,
    ...(config.replyTo ? [`Reply-To: <${config.replyTo}>`] : []),
    `Subject: ${header(subject)}`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(text, 'utf8').toString('base64'),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(html, 'utf8').toString('base64'),
    `--${boundary}--`, '',
  ].join('\r\n');
}

type Fetch = typeof fetch;

/** Sends through the Gmail API with an OAuth refresh token (the same account as the quote owner's emails). */
export class GmailReplyNotifier implements ReplyNotifier {
  readonly #config: WebReplyNoticeConfig;
  readonly #fetch: Fetch;
  readonly #now: () => Date;
  #token: { value: string; until: number } | null = null;

  constructor(config: WebReplyNoticeConfig, options: { readonly fetch?: Fetch; readonly now?: () => Date } = {}) {
    this.#config = config;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
  }

  async send(n: { readonly noticeId: string; readonly to: string; readonly authorName: string | null; readonly conversationRef: string }, signal?: AbortSignal): Promise<{ readonly providerRef: string }> {
    const link = `${this.#config.resumeUrl}?t=${resumeToken(this.#config.resumeKey, n.conversationRef, new Date(this.#now().getTime() + RESUME_TTL_MS))}`;
    const raw = Buffer.from(replyNoticeMessage(this.#config, n.to, n.authorName, link, n.noticeId), 'utf8').toString('base64url');
    const token = await this.#accessToken(signal);
    let res: Response;
    try {
      res = await this.#fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ raw }), ...(signal ? { signal } : {}),
      });
    } catch {
      // The request may have reached Gmail: never retried (the notice row says unknown).
      throw new ReplyNoticeSendError('send_unconfirmed', 'unknown');
    }
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
      return { providerRef: typeof body?.id === 'string' ? body.id : 'gmail' };
    }
    if (res.status === 401) this.#token = null;
    throw new ReplyNoticeSendError(`gmail_${res.status}`, res.status >= 500 ? 'unknown' : 'failed');
  }

  async #accessToken(signal?: AbortSignal): Promise<string> {
    if (this.#token && this.#token.until > this.#now().getTime()) return this.#token.value;
    let res: Response;
    try {
      res = await this.#fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: this.#config.gmail.clientId, client_secret: this.#config.gmail.clientSecret, refresh_token: this.#config.gmail.refreshToken }).toString(),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new ReplyNoticeSendError('token_unreachable', 'failed'); // nothing was sent yet
    }
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (!res.ok || typeof body?.access_token !== 'string') throw new ReplyNoticeSendError(`token_${res.status}`, 'failed');
    const ttl = typeof body.expires_in === 'number' ? body.expires_in : 3_000;
    this.#token = { value: body.access_token, until: this.#now().getTime() + (ttl - 60) * 1000 };
    return this.#token.value;
  }
}
