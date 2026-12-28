import { createHmac } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ReplyNoticeSendError } from '@r4/live-ops';
import { BrevoReplyNotifier, describeWebReplyNoticeConfig, loadWebReplyNoticeConfig, replyNoticeContent, replyNoticeMime, resumeToken, type WebReplyNoticeConfig } from '@r4-adapters/web';

/** ADR-081 D3d/e: the signed link back to the conversation (edge contract) and the notice email through the Brevo SMTP relay. */
const KEY = 'k'.repeat(40);
const ENV = {
  R4_WEB_REPLY_NOTICE: 'on', R4_WEB_RESUME_KEY: KEY, R4_WEB_RESUME_URL: 'https://chat.example/volver', R4_REPLY_NOTICE_BRAND: 'La Tienda',
  R4_MAIL_BREVO_SMTP_LOGIN: 'login@smtp-brevo.com', R4_MAIL_BREVO_SMTP_KEY: 'xsmtpsib-secret', R4_MAIL_REPLY_TO: 'ventas@tienda.example', R4_MAIL_FROM_ADDRESS: 'avisos@tienda.example', R4_MAIL_FROM_NAME: 'La Tienda',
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
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_MAIL_BREVO_SMTP_KEY: '' })).toThrow(/R4_MAIL_BREVO_SMTP_KEY/);
    expect(() => loadWebReplyNoticeConfig({ ...ENV, R4_MAIL_REPLY_TO: 'nope' })).toThrow(/R4_MAIL_REPLY_TO/);
    expect(JSON.stringify(describeWebReplyNoticeConfig(config))).not.toContain('xsmtpsib-secret');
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
    // Nobody's name (the agent wrote it): it never says a person answered.
    const agent = replyNoticeContent('La Tienda', null, 'https://x/v');
    expect(agent.subject).toBe('Tienes un mensaje nuevo en el chat de La Tienda');
    expect(agent.html).toContain('<strong style="color:#e6007e">Tienes un mensaje nuevo</strong> en el chat de La Tienda.');
    expect(agent.text + agent.html).not.toContain('te respondió');
    expect(replyNoticeContent('La Tienda', '<b>x</b>', 'https://x/v').html).not.toContain('<b>x</b>');
  });

  it('the store look: preheader, highlighted escaped name, a button to the link, brand and site in the footer', () => {
    const link = 'https://chat.example/volver?t=v1.a.b&x=1';
    const { html, text } = replyNoticeContent('La Tienda', 'Ana & Co', link, 'tienda.example');
    expect(html).toMatch(/<div style="display:none[^"]*">Ana &amp; Co te respondió en el chat de La Tienda<\/div>/);
    expect(html).toContain('<strong style="color:#e6007e">Ana &amp; Co</strong>');
    expect(replyNoticeContent('La Tienda', 'Ana <img src=x>', link).html).not.toContain('<img');
    expect(html).toMatch(/<a href="https:\/\/chat\.example\/volver\?t=v1\.a\.b&amp;x=1" style="display:inline-block[^"]*">Volver a la conversación<\/a>/);
    expect(html).toContain('La Tienda · <a href="https://tienda.example"');
    expect(html).toContain('Este correo es un aviso automático: la respuesta está en el chat.');
    expect(text).toContain(`\n${link}\n`);
    expect(text.trimEnd().endsWith('La Tienda · tienda.example')).toBe(true);
  });
});

describe('Brevo SMTP notifier', () => {
  const notice = { noticeId: 'n-1', to: 'ana@mail.cl', authorName: 'Ana', conversationRef: 'ref_1' };
  /** A local fake relay: answers each command with the scripted code (by phase), records what it got. */
  async function relay(codes: Partial<Record<'greeting' | 'ehlo' | 'auth' | 'mail' | 'rcpt' | 'data' | 'dot', number | 'drop'>> = {}) {
    const got: string[] = [];
    let data = '';
    const server: Server = createServer((sock) => {
      let inData = false;
      let buf = '';
      const say = (phase: keyof typeof codes, ok: number) => {
        const c = codes[phase] ?? ok;
        if (c === 'drop') sock.destroy();
        else sock.write(`${c} ${phase}\r\n`);
      };
      say('greeting', 220);
      sock.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          data = buf.slice(0, end + 2);
          buf = buf.slice(end + 5);
          inData = false;
          say('dot', 250);
        }
        let e: number;
        while (!inData && (e = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, e);
          buf = buf.slice(e + 2);
          got.push(line);
          const verb = line.split(' ')[0]!.toUpperCase();
          if (verb === 'EHLO') { sock.write('250-relay\r\n'); say('ehlo', 250); }
          else if (verb === 'AUTH') say('auth', 235);
          else if (verb === 'MAIL') say('mail', 250);
          else if (verb === 'RCPT') say('rcpt', 250);
          else if (verb === 'DATA') { inData = true; say('data', 354); }
          else if (verb === 'QUIT') { sock.end('221 bye\r\n'); }
        }
      });
      sock.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return { got, data: () => data, close: () => server.close(), connect: () => connect(port, '127.0.0.1') };
  }

  it('authenticates with the SMTP login and key and sends one MIME message with a link signed for that conversation', async () => {
    const r = await relay();
    const n = new BrevoReplyNotifier(config, { connect: r.connect, now: () => new Date('2026-12-07T17:00:00Z') });
    expect(await n.send(notice)).toEqual({ providerRef: 'brevo-smtp' });
    r.close();
    expect(r.got.slice(0, 1)).toEqual(['EHLO tienda.example']);
    expect(Buffer.from(r.got[1]!.replace('AUTH PLAIN ', ''), 'base64').toString()).toBe('\0login@smtp-brevo.com\0xsmtpsib-secret');
    expect(r.got.slice(2, 5)).toEqual(['MAIL FROM:<avisos@tienda.example>', 'RCPT TO:<ana@mail.cl>', 'DATA']);
    const msg = r.data();
    expect(msg).toMatch(/^From: La Tienda <avisos@tienda\.example>\r\nTo: <ana@mail\.cl>\r\nReply-To: <ventas@tienda\.example>\r\nSubject: =\?UTF-8\?B\?/);
    expect(msg.split('\r\n').every((l) => l.length <= 998)).toBe(true);
    const text = Buffer.from(/text\/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/.exec(msg)![1]!.replace(/\r\n/g, ''), 'base64').toString('utf8');
    expect(text).toContain('Ana te respondió en el chat de La Tienda');
    const link = /https:\/\/chat\.example\/volver\?t=(v1\.[A-Za-z0-9_.-]+)/.exec(text)![1]!;
    expect(edgeVerifies(link, KEY, new Date('2026-12-07T17:00:00Z'))?.r).toBe('ref_1');
  });

  it('before the final dot anything is failed; after it a rejection is failed and a drop is unknown (never retried)', async () => {
    const outcome = async (codes: Parameters<typeof relay>[0]) => {
      const r = await relay(codes);
      const result = await new BrevoReplyNotifier(config, { connect: r.connect, timeoutMs: 2_000 }).send(notice).then(() => 'sent', (e: unknown) => (e instanceof ReplyNoticeSendError ? `${e.outcome}:${e.code}` : String(e)));
      r.close();
      return result;
    };
    expect(await outcome({ auth: 535 })).toBe('failed:smtp_auth_535');
    expect(await outcome({ rcpt: 550 })).toBe('failed:smtp_rcpt_550');
    expect(await outcome({ mail: 'drop' })).toBe('failed:smtp_unavailable');
    expect(await outcome({ dot: 554 })).toBe('failed:smtp_dot_554');
    expect(await outcome({ dot: 'drop' })).toBe('unknown:send_unconfirmed');
    await expect(new BrevoReplyNotifier(config).send({ ...notice, to: 'a@b.cl, c@d.cl' })).rejects.toMatchObject({ outcome: 'failed', code: 'invalid_recipient' });
  });

  it('a header never carries a line break from the configuration or a name', () => {
    const mime = replyNoticeMime({ ...config, from: { ...config.from, name: 'La\r\nBcc: x@y.z' } }, 'ana@mail.cl', replyNoticeContent('La Tienda', 'Ana', 'https://x/v'), 'n\r\nBcc: y', new Date());
    expect(mime.split('\r\n\r\n')[0]).not.toMatch(/^Bcc:/m);
  });
});
