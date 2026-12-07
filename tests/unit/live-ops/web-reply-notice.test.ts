import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReplyNoticeSendError } from '@r4/live-ops';
import { GmailReplyNotifier, loadWebReplyNoticeConfig, replyNoticeMessage, resumeToken, type WebReplyNoticeConfig } from '@r4-adapters/web';

/** ADR-081 D3d/e: the signed link back to the conversation (edge contract) and the notice email through Gmail. */
const KEY = 'k'.repeat(40);
const ENV = {
  R4_WEB_REPLY_NOTICE: 'on', R4_WEB_RESUME_KEY: KEY, R4_WEB_RESUME_URL: 'https://chat.example/volver', R4_REPLY_NOTICE_BRAND: 'La Tienda',
  R4_MAIL_GMAIL_CLIENT_ID: 'cid', R4_MAIL_GMAIL_CLIENT_SECRET: 'csecret', R4_MAIL_GMAIL_REFRESH_TOKEN: 'rtoken', R4_MAIL_FROM_ADDRESS: 'avisos@tienda.example', R4_MAIL_FROM_NAME: 'La Tienda',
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
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_MAIL_GMAIL_REFRESH_TOKEN: '' })).toThrow(/R4_MAIL_GMAIL_REFRESH_TOKEN/);
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_WEB_REPLY_NOTICE: 'yes' })).toThrow(/on or off/);
  });
});

describe('notice message', () => {
  it('names the person and the store, carries the link, nothing of the conversation, and a header-safe name', () => {
    const raw = replyNoticeMessage(config, 'ana@mail.cl', 'Ana\r\nBcc: x@y.z', 'https://chat.example/volver?t=v1.a.b', 'n-1');
    const headers = raw.split('\r\n\r\n')[0]!;
    expect(headers).not.toMatch(/^Bcc:/m);
    expect(headers).toMatch(/^To: <ana@mail\.cl>$/m);
    expect(headers).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    const parts = [...raw.matchAll(/base64\r\n\r\n([A-Za-z0-9+/=]+)/g)].map((m) => Buffer.from(m[1]!, 'base64').toString('utf8'));
    expect(parts).toHaveLength(2);
    for (const p of parts) {
      expect(p).toContain('te respondió en el chat de La Tienda');
      expect(p).toContain('https://chat.example/volver?t=v1.a.b');
    }
    expect(replyNoticeMessage(config, 'ana@mail.cl', null, 'https://x/v', 'n-2')).toContain('Subject: =?UTF-8?B?' + Buffer.from('El equipo te respondió en el chat de La Tienda').toString('base64'));
  });
});

describe('Gmail notifier', () => {
  const calls: { url: string; body: string }[] = [];
  const fake = (send: () => Response | Promise<Response>) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    return String(url).includes('oauth2') ? new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 })) : send();
  }) as typeof fetch;
  const notice = { noticeId: 'n-1', to: 'ana@mail.cl', authorName: 'Ana', conversationRef: 'ref_1' };

  it('refreshes the token once and sends the raw message with a link signed for that conversation', async () => {
    calls.length = 0;
    const n = new GmailReplyNotifier(config, { fetch: fake(() => new Response(JSON.stringify({ id: 'gm-1' }))), now: () => new Date('2026-12-07T17:00:00Z') });
    expect(await n.send(notice)).toEqual({ providerRef: 'gm-1' });
    await n.send(notice);
    expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1);
    const raw = Buffer.from((JSON.parse(calls[1]!.body) as { raw: string }).raw, 'base64url').toString('utf8');
    const link = /https:\/\/chat\.example\/volver\?t=(v1\.[A-Za-z0-9_.-]+)/.exec(Buffer.from(/base64\r\n\r\n([A-Za-z0-9+/=]+)/.exec(raw)![1]!, 'base64').toString('utf8'))![1]!;
    expect(edgeVerifies(link, KEY, new Date('2026-12-07T17:00:00Z'))?.r).toBe('ref_1');
  });

  it('a 4xx is a failure, a 5xx or a lost connection is unknown (never retried)', async () => {
    const outcome = async (send: () => Response | Promise<Response>) => new GmailReplyNotifier(config, { fetch: fake(send) }).send(notice).then(() => 'sent', (e: unknown) => (e instanceof ReplyNoticeSendError ? `${e.outcome}:${e.code}` : 'other'));
    expect(await outcome(() => new Response('{}', { status: 400 }))).toBe('failed:gmail_400');
    expect(await outcome(() => new Response('{}', { status: 503 }))).toBe('unknown:gmail_503');
    expect(await outcome(() => Promise.reject(new Error('socket hang up')))).toBe('unknown:send_unconfirmed');
    const noToken = new GmailReplyNotifier(config, { fetch: (async () => new Response('{}', { status: 400 })) as typeof fetch });
    await expect(noToken.send(notice)).rejects.toMatchObject({ outcome: 'failed', code: 'token_400' });
  });
});
