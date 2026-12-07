import { createHmac, randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { ReplyNoticeSendError, type ReplyNotifier } from '@r4/live-ops';

/**
 * (ADR-081 D3d/e) The web channel's «someone replied» notice: an email with a signed link that opens only that
 * conversation on the edge (`GET {resumeUrl}?t=<token>`), sent through Brevo's SMTP relay with the quote owner's
 * credential (no dependency). The text is a fixed system notice, never model output, and carries nothing of the
 * conversation.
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
  /** Brevo SMTP relay credential (the SMTP login and key, not an API key). */
  readonly smtp: { readonly login: string; readonly key: string };
  readonly from: { readonly address: string; readonly name: string };
  readonly replyTo: string | null;
}

/** One strict mailbox: no spaces, no list or header syntax. */
const MAILBOX = /^[^\s<>,;:"()[\]\\@]{1,64}@[^\s<>,;:"()[\]\\@]{1,189}\.[^\s<>,;:"()[\]\\@]{2,63}$/;

/** Null unless R4_WEB_REPLY_NOTICE=on; then every value is required (refuses to start half-configured). */
export function loadWebReplyNoticeConfig(env: Readonly<Record<string, string | undefined>>): WebReplyNoticeConfig | null {
  if ((env.R4_WEB_REPLY_NOTICE ?? 'off') === 'off') return null;
  const v = (name: string) => env[name]?.trim() ?? '';
  const problems: string[] = [];
  if (env.R4_WEB_REPLY_NOTICE !== 'on') problems.push('R4_WEB_REPLY_NOTICE must be on or off');
  if (v('R4_WEB_RESUME_KEY').length < 32) problems.push('R4_WEB_RESUME_KEY must have at least 32 characters');
  if (!/^https:\/\/[^\s/]+\/\S*$/.test(v('R4_WEB_RESUME_URL'))) problems.push('R4_WEB_RESUME_URL must be an https URL');
  for (const name of ['R4_REPLY_NOTICE_BRAND', 'R4_MAIL_BREVO_SMTP_LOGIN', 'R4_MAIL_BREVO_SMTP_KEY', 'R4_MAIL_FROM_NAME']) if (!v(name)) problems.push(`${name} is required`);
  if (!MAILBOX.test(v('R4_MAIL_FROM_ADDRESS'))) problems.push('R4_MAIL_FROM_ADDRESS must be an email address');
  if (v('R4_MAIL_REPLY_TO') && !MAILBOX.test(v('R4_MAIL_REPLY_TO'))) problems.push('R4_MAIL_REPLY_TO must be an email address');
  if (problems.length > 0) throw new Error(`invalid reply notice configuration: ${problems.join('; ')}`);
  return Object.freeze({
    resumeKey: v('R4_WEB_RESUME_KEY'),
    resumeUrl: v('R4_WEB_RESUME_URL'),
    brand: v('R4_REPLY_NOTICE_BRAND'),
    smtp: { login: v('R4_MAIL_BREVO_SMTP_LOGIN'), key: v('R4_MAIL_BREVO_SMTP_KEY') },
    from: { address: v('R4_MAIL_FROM_ADDRESS'), name: v('R4_MAIL_FROM_NAME') },
    replyTo: v('R4_MAIL_REPLY_TO') || null,
  });
}

/** Never echoes a secret. */
export function describeWebReplyNoticeConfig(config: WebReplyNoticeConfig | null): Record<string, string> {
  return config ? { replyNotice: 'on', resumeUrl: config.resumeUrl, mailFrom: config.from.address, mailProvider: 'brevo-smtp' } : { replyNotice: 'off' };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** A display name, as a single safe line. */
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

/** RFC 2047 for a header value (one line: CR/LF never reach a header). */
const header = (s: string) => {
  const line = s.replace(/[\r\n]+/g, ' ');
  return /^[\x20-\x7e]*$/.test(line) ? line : `=?UTF-8?B?${Buffer.from(line, 'utf8').toString('base64')}?=`;
};
/** Base64 in lines of 76 (SMTP lines must stay short). */
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');

/** The notice as one MIME message (text and HTML), CRLF lines. Exported for tests. */
export function replyNoticeMime(config: WebReplyNoticeConfig, to: string, content: { subject: string; text: string; html: string }, noticeId: string, now: Date): string {
  const boundary = `r4-${randomUUID()}`;
  return [
    `From: ${header(config.from.name)} <${config.from.address}>`,
    `To: <${to}>`,
    ...(config.replyTo ? [`Reply-To: <${config.replyTo}>`] : []),
    `Subject: ${header(content.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${config.from.address.split('@')[1]}>`,
    `X-R4-Notice: ${header(noticeId)}`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(content.text),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(content.html),
    `--${boundary}--`, '',
  ].join('\r\n');
}

/** Reads complete (possibly multi-line) SMTP replies; rejects on a malformed line, an error or a close. */
function replyReader(socket: Duplex): () => Promise<number> {
  const codes: number[] = [];
  let buffer = '';
  let failure: Error | null = null;
  let waiter: { resolve: (code: number) => void; reject: (error: Error) => void } | null = null;
  const settle = () => {
    if (!waiter) return;
    const code = codes.shift();
    if (code !== undefined) {
      waiter.resolve(code);
      waiter = null;
    } else if (failure) {
      waiter.reject(failure);
      waiter = null;
    }
  };
  const fail = (error: Error) => {
    failure ??= error;
    settle();
  };
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('latin1');
    let end: number;
    while ((end = buffer.indexOf('\r\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const m = /^(\d{3})([ -]|$)/.exec(line);
      if (!m) {
        fail(new Error('malformed SMTP reply'));
        socket.destroy();
        return;
      }
      if (m[2] !== '-') codes.push(Number(m[1]));
    }
    if (buffer.length > 4096) {
      fail(new Error('SMTP reply line too long'));
      socket.destroy();
    }
    settle();
  });
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('SMTP connection closed')));
  return () => new Promise<number>((resolve, reject) => {
    waiter = { resolve, reject };
    settle();
  });
}

/**
 * Sends through Brevo's SMTP relay (implicit TLS on 465; one transaction: EHLO, AUTH PLAIN, MAIL, RCPT, DATA), with
 * the quote owner's provider, credential and sender domain. The relay takes responsibility only with its reply to the
 * final ".": before it, anything is `failed` (nothing was sent); after it, a 2xx is sent, a 4xx/5xx failed, and a drop
 * or a timeout `unknown` (never retried). Nothing here logs; the credential and the address stay in this module.
 */
export class BrevoReplyNotifier implements ReplyNotifier {
  readonly #config: WebReplyNoticeConfig;
  readonly #connect: () => Duplex;
  readonly #now: () => Date;
  readonly #timeoutMs: number;

  constructor(config: WebReplyNoticeConfig, options: { readonly connect?: () => Duplex; readonly now?: () => Date; readonly timeoutMs?: number } = {}) {
    this.#config = config;
    this.#connect = options.connect ?? (() => tls.connect({ host: 'smtp-relay.brevo.com', port: 465, servername: 'smtp-relay.brevo.com', minVersion: 'TLSv1.2' }));
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async send(n: { readonly noticeId: string; readonly to: string; readonly authorName: string | null; readonly conversationRef: string }, signal?: AbortSignal): Promise<{ readonly providerRef: string }> {
    if (!MAILBOX.test(n.to)) throw new ReplyNoticeSendError('invalid_recipient', 'failed');
    const now = this.#now();
    const link = `${this.#config.resumeUrl}?t=${resumeToken(this.#config.resumeKey, n.conversationRef, new Date(now.getTime() + RESUME_TTL_MS))}`;
    const message = replyNoticeMime(this.#config, n.to, replyNoticeContent(this.#config.brand, n.authorName, link), n.noticeId, now);
    const socket = this.#connect();
    const state = { dotWritten: false };
    let timer: NodeJS.Timeout | undefined;
    const stop = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('SMTP timeout')), this.#timeoutMs);
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    stop.catch(() => undefined);
    try {
      await Promise.race([this.#transaction(socket, message, n.to, state), stop]);
      socket.end('QUIT\r\n');
      return { providerRef: 'brevo-smtp' };
    } catch (error) {
      socket.destroy();
      if (error instanceof ReplyNoticeSendError) throw error;
      // Network, TLS, close or timeout: only after the final "." can the relay have taken it.
      throw new ReplyNoticeSendError(state.dotWritten ? 'send_unconfirmed' : 'smtp_unavailable', state.dotWritten ? 'unknown' : 'failed');
    } finally {
      clearTimeout(timer);
      socket.on('error', () => undefined);
      setTimeout(() => socket.destroy(), 5_000).unref();
    }
  }

  async #transaction(socket: Duplex, message: string, to: string, state: { dotWritten: boolean }): Promise<void> {
    const next = replyReader(socket);
    const step = async (phase: string, line: string | null, wanted: number) => {
      if (line !== null) socket.write(`${line}\r\n`);
      const code = await next();
      if (code !== wanted) throw new ReplyNoticeSendError(`smtp_${phase}_${code}`, 'failed');
    };
    const { from, smtp } = this.#config;
    await step('greeting', null, 220);
    await step('ehlo', `EHLO ${from.address.split('@')[1]}`, 250);
    await step('auth', `AUTH PLAIN ${Buffer.from(`\0${smtp.login}\0${smtp.key}`, 'utf8').toString('base64')}`, 235);
    await step('mail', `MAIL FROM:<${from.address}>`, 250);
    await step('rcpt', `RCPT TO:<${to}>`, 250);
    await step('data', 'DATA', 354);
    state.dotWritten = true;
    // RFC 5321 transparency: a line starting with "." gets one more.
    socket.write(`${message.replace(/(^|\r\n)\./g, '$1..')}.\r\n`);
    const code = await next();
    if (code < 200 || code > 299) throw new ReplyNoticeSendError(`smtp_dot_${code}`, 'failed');
  }
}
