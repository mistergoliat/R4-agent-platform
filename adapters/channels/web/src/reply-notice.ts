import { createHmac } from 'node:crypto';
import { ReplyNoticeSendError, type ReplyNotifier } from '@r4/live-ops';

/**
 * (ADR-081 D3d/e) The web channel's «someone replied» notice: an email with a signed link that opens only that
 * conversation on the edge (`GET {resumeUrl}?t=<token>`), sent through Brevo's transactional HTTP API (the quote owner's provider; no dependency). The text is a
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
  readonly brevoApiKey: string;
  readonly from: { readonly address: string; readonly name: string };
  readonly replyTo: string | null;
}

/** Null unless R4_WEB_REPLY_NOTICE=on; then every value is required (refuses to start half-configured). */
export function loadWebReplyNoticeConfig(env: Readonly<Record<string, string | undefined>>): WebReplyNoticeConfig | null {
  if ((env.R4_WEB_REPLY_NOTICE ?? 'off') === 'off') return null;
  const v = (name: string) => env[name]?.trim() ?? '';
  const email = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
  const problems: string[] = [];
  if (env.R4_WEB_REPLY_NOTICE !== 'on') problems.push('R4_WEB_REPLY_NOTICE must be on or off');
  if (v('R4_WEB_RESUME_KEY').length < 32) problems.push('R4_WEB_RESUME_KEY must have at least 32 characters');
  if (!/^https:\/\/[^\s/]+\/\S*$/.test(v('R4_WEB_RESUME_URL'))) problems.push('R4_WEB_RESUME_URL must be an https URL');
  for (const name of ['R4_REPLY_NOTICE_BRAND', 'R4_MAIL_BREVO_API_KEY', 'R4_MAIL_FROM_NAME']) if (!v(name)) problems.push(`${name} is required`);
  if (!email.test(v('R4_MAIL_FROM_ADDRESS'))) problems.push('R4_MAIL_FROM_ADDRESS must be an email address');
  if (v('R4_MAIL_REPLY_TO') && !email.test(v('R4_MAIL_REPLY_TO'))) problems.push('R4_MAIL_REPLY_TO must be an email address');
  if (problems.length > 0) throw new Error(`invalid reply notice configuration: ${problems.join('; ')}`);
  return Object.freeze({
    resumeKey: v('R4_WEB_RESUME_KEY'),
    resumeUrl: v('R4_WEB_RESUME_URL'),
    brand: v('R4_REPLY_NOTICE_BRAND'),
    brevoApiKey: v('R4_MAIL_BREVO_API_KEY'),
    from: { address: v('R4_MAIL_FROM_ADDRESS'), name: v('R4_MAIL_FROM_NAME') },
    replyTo: v('R4_MAIL_REPLY_TO') || null,
  });
}

/** Never echoes a secret. */
export function describeWebReplyNoticeConfig(config: WebReplyNoticeConfig | null): Record<string, string> {
  return config ? { replyNotice: 'on', resumeUrl: config.resumeUrl, mailFrom: config.from.address, mailProvider: 'brevo' } : { replyNotice: 'off' };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** A person's display name, as a single safe line. */
const cleanName = (s: string | null) => (s ?? '').replace(/[\r\n<>"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

/** The notice's subject, text and HTML: a fixed platform template. Exported for tests. */
export function replyNoticeContent(brand: string, authorName: string | null, link: string): { subject: string; text: string; html: string } {
  const who = cleanName(authorName) || 'El equipo';
  const subject = `${who} te respondió en el chat de ${brand}`;
  const text = `Hola:\n\n${who} te respondió en el chat de ${brand}. Para leer la respuesta y seguir la conversación, abre este enlace:\n\n${link}\n\nEl enlace abre solo tu conversación y sirve por 7 días. Si no escribiste en nuestro chat, ignora este correo.\n`;
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#222;line-height:1.5">`
    + `<p>Hola:</p><p><b>${escapeHtml(who)}</b> te respondió en el chat de ${escapeHtml(brand)}. Para leer la respuesta y seguir la conversación:</p>`
    + `<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#e6007e;color:#fff;padding:12px 20px;border-radius:5px;text-decoration:none">Volver a la conversación</a></p>`
    + `<p style="color:#666;font-size:13px">El enlace abre solo tu conversación y sirve por 7 días. Si no escribiste en nuestro chat, ignora este correo.</p></body></html>`;
  return { subject, text, html };
}

type Fetch = typeof fetch;

/** Sends through Brevo's transactional API (POST /v3/smtp/email), the quote owner's provider and sender domain. */
export class BrevoReplyNotifier implements ReplyNotifier {
  readonly #config: WebReplyNoticeConfig;
  readonly #fetch: Fetch;
  readonly #now: () => Date;

  constructor(config: WebReplyNoticeConfig, options: { readonly fetch?: Fetch; readonly now?: () => Date } = {}) {
    this.#config = config;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
  }

  async send(n: { readonly noticeId: string; readonly to: string; readonly authorName: string | null; readonly conversationRef: string }, signal?: AbortSignal): Promise<{ readonly providerRef: string }> {
    const link = `${this.#config.resumeUrl}?t=${resumeToken(this.#config.resumeKey, n.conversationRef, new Date(this.#now().getTime() + RESUME_TTL_MS))}`;
    const { subject, text, html } = replyNoticeContent(this.#config.brand, n.authorName, link);
    const body = {
      sender: { name: this.#config.from.name, email: this.#config.from.address },
      to: [{ email: n.to }],
      ...(this.#config.replyTo ? { replyTo: { email: this.#config.replyTo } } : {}),
      subject, textContent: text, htmlContent: html,
      headers: { 'Auto-Submitted': 'auto-generated', 'X-R4-Notice': n.noticeId },
      tags: ['r4-reply-notice'],
    };
    let res: Response;
    try {
      res = await this.#fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', headers: { 'api-key': this.#config.brevoApiKey, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}),
      });
    } catch {
      // The request may have reached Brevo: never retried (the notice row says unknown).
      throw new ReplyNoticeSendError('send_unconfirmed', 'unknown');
    }
    if (res.ok) {
      const json = (await res.json().catch(() => null)) as { messageId?: unknown } | null;
      return { providerRef: typeof json?.messageId === 'string' ? json.messageId : 'brevo' };
    }
    // 4xx: Brevo refused it (bad key, unauthorized IP, invalid address): nothing was sent.
    throw new ReplyNoticeSendError(`brevo_${res.status}`, res.status >= 500 ? 'unknown' : 'failed');
  }
}
