import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReplyNoticeSendError } from '@r4/live-ops';
import { BrevoReplyNotifier, describeWebReplyNoticeConfig, loadWebReplyNoticeConfig, replyNoticeContent, resumeToken, type WebReplyNoticeConfig } from '@r4-adapters/web';

/** ADR-081 D3d/e: the signed link back to the conversation (edge contract) and the notice email through Brevo. */
const KEY = 'k'.repeat(40);
const ENV = {
  R4_WEB_REPLY_NOTICE: 'on', R4_WEB_RESUME_KEY: KEY, R4_WEB_RESUME_URL: 'https://chat.example/volver', R4_REPLY_NOTICE_BRAND: 'La Tienda',
  R4_MAIL_BREVO_API_KEY: 'xkeysib-secret', R4_MAIL_REPLY_TO: 'ventas@tienda.example', R4_MAIL_FROM_ADDRESS: 'avisos@tienda.example', R4_MAIL_FROM_NAME: 'La Tienda',
};
const config = loadWebReplyNoticeConfig(ENV) as WebReplyNoticeConfig;

/** The edge's verification, written independently from the contract. */
function edgeVerifies(token: string, key: string, now: Date): { r: string; e: number } | null {
  const [v, payload, sig] = token.split('.');
  if (v !== 'v1' || !payload || !sig) return null;
  if (createHmac('sha256', key).update(`r4-resume|v1|${payload}`).digest('base64url') !== sig) return null;
  const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { r: string; e: number };
  return body.e >= Math.floor(now.getTime() / 1000) ? body : null;
}

describe('resume link (edge contract)', () => {
  it('signs the conversation ref with its expiry; a tampered, foreign-key or expired token fails', () => {
    const now = new Date('2026-12-07T17:00:00Z');
    const t = resumeToken(KEY, 'AbC_123-x_2', new Date(now.getTime() + 7 * 86_400_000));
    expect(t).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(edgeVerifies(t, KEY, now)).toEqual({ r: 'AbC_123-x_2', e: Math.floor(now.getTime() / 1000) + 7 * 86_400 });
    expect(edgeVerifies(t, 'x'.repeat(40), now)).toBeNull();
    const [, payload, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ r: 'otra', e: 9_999_999_999 })).toString('base64url');
    expect(edgeVerifies(`v1.${forged}.${sig}`, KEY, now)).toBeNull();
    expect(edgeVerifies(`v1.${payload}.${sig}`, KEY, new Date(now.getTime() + 8 * 86_400_000))).toBeNull();
  });
});

describe('notice configuration', () => {
  it('is off by default and refuses to start half-configured', () => {
    expect(loadWebReplyNoticeConfig({})).toBeNull();
    expect(loadWebReplyNoticeConfig({ R4_WEB_REPLY_NOTICE: 'off' })).toBeNull();
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_WEB_RESUME_KEY: 'short' })).toThrow(/R4_WEB_RESUME_KEY/);
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_WEB_RESUME_URL: 'http://chat.example/volver' })).toThrow(/https/);
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_MAIL_BREVO_API_KEY: '' })).toThrow(/R4_MAIL_BREVO_API_KEY/);
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_MAIL_REPLY_TO: 'nope' })).toThrow(/R4_MAIL_REPLY_TO/);
    expect(JSON.stringify(describeWebReplyNoticeConfig(config))).not.toContain('xkeysib-secret');
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_WEB_REPLY_NOTICE: 'yes' })).toThrow(/on or off/);
  });
});

describe('notice message', () => {
  it('names the person and the store, carries the link and nothing of the conversation, on one safe line', () => {
    const c = replyNoticeContent('La Tienda', 'Ana\r\nBcc: x@y.z', 'https://chat.example/volver?t=v1.a.b');
    expect(c.subject).toBe('Ana Bcc: x@y.z te respondió en el chat de La Tienda');
    for (const p of [c.text, c.html]) {
      expect(p).toContain('te respondió en el chat de La Tienda');
      expect(p).toContain('https://chat.example/volver?t=v1.a.b');
    }
    expect(replyNoticeContent('La Tienda', null, 'https://x/v').subject).toBe('El equipo te respondió en el chat de La Tienda');
    expect(replyNoticeContent('La Tienda', '<b>x</b>', 'https://x/v').html).not.toContain('<b>x</b>');
  });
});

describe('Brevo notifier', () => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fake = (send: () => Response | Promise<Response>) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body ?? '') });
    return send();
  }) as typeof fetch;
  const notice = { noticeId: 'n-1', to: 'ana@mail.cl', authorName: 'Ana', conversationRef: 'ref_1' };

  it('sends one transactional email with the sender, the reply-to and a link signed for that conversation', async () => {
    calls.length = 0;
    const n = new BrevoReplyNotifier(config, { fetch: fake(() => new Response(JSON.stringify({ messageId: '<m-1@brevo>' }), { status: 201 })), now: () => new Date('2026-12-07T17:00:00Z') });
    expect(await n.send(notice)).toEqual({ providerRef: '<m-1@brevo>' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(calls[0]!.headers['api-key']).toBe('xkeysib-secret');
    const body = JSON.parse(calls[0]!.body) as { sender: unknown; to: unknown; replyTo: unknown; subject: string; textContent: string };
    expect(body.sender).toEqual({ name: 'La Tienda', email: 'avisos@tienda.example' });
    expect(body.to).toEqual([{ email: 'ana@mail.cl' }]);
    expect(body.replyTo).toEqual({ email: 'ventas@tienda.example' });
    expect(body.subject).toBe('Ana te respondió en el chat de La Tienda');
    const link = /https:\/\/chat\.example\/volver\?t=(v1\.[A-Za-z0-9_.-]+)/.exec(body.textContent)![1]!;
    expect(edgeVerifies(link, KEY, new Date('2026-12-07T17:00:00Z'))?.r).toBe('ref_1');
  });

  it('a 4xx is a failure, a 5xx or a lost connection is unknown (never retried)', async () => {
    const outcome = async (send: () => Response | Promise<Response>) => new BrevoReplyNotifier(config, { fetch: fake(send) }).send(notice).then(() => 'sent', (e: unknown) => (e instanceof ReplyNoticeSendError ? `${e.outcome}:${e.code}` : 'other'));
    expect(await outcome(() => new Response('{}', { status: 401 }))).toBe('failed:brevo_401');
    expect(await outcome(() => new Response('{}', { status: 503 }))).toBe('unknown:brevo_503');
    expect(await outcome(() => Promise.reject(new Error('socket hang up')))).toBe('unknown:send_unconfirmed');
  });
});
