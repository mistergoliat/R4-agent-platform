import { describe, expect, it } from 'vitest';
import { createCustomerRefLookup, loadConfig, type TaskChannelKey } from '@r4/api';

const URL = 'http://cp.test/';
const TOKEN = 'cp-token-0123456789abcdef';

function lookup(key: TaskChannelKey, answer: (url: string) => Response | Promise<Response>) {
  const asked: { url: string; auth: string | null }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    asked.push({ url, auth: new Headers(init?.headers).get('authorization') });
    return answer(url);
  }) as typeof globalThis.fetch;
  return { run: createCustomerRefLookup({ url: URL, token: TOKEN, keyOf: () => Promise.resolve(key), fetch })('t'), asked };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('customer reference of a conversation (CP resolve)', () => {
  it('WhatsApp asks by phone and returns only the reference', async () => {
    const { run, asked } = lookup({ channel: 'whatsapp', phone: '56933330001', email: null }, () => json({ status: 'found', customerRef: 'uc_abc123', matchedBy: 'phone', accounts: { store: 1, sap: 0 } }));
    expect(await run).toEqual({ status: 'found', customerRef: 'uc_abc123', matchedBy: 'whatsapp' });
    expect(asked).toEqual([{ url: 'http://cp.test/v1/unified-customers/resolve?phone=56933330001', auth: `Bearer ${TOKEN}` }]);
  });

  it('web asks by the visitor\'s notice email; not found and ambiguous carry no reference', async () => {
    const web = { channel: 'web', phone: 'a'.repeat(64), email: 'Ana+x@Example.cl' };
    const nf = lookup(web, () => json({ status: 'not_found' }));
    expect(await nf.run).toEqual({ status: 'not_found', matchedBy: 'email' });
    expect(nf.asked[0]?.url).toBe('http://cp.test/v1/unified-customers/resolve?email=Ana%2Bx%40Example.cl');
    expect(await lookup(web, () => json({ status: 'ambiguous', candidates: 2 })).run).toEqual({ status: 'ambiguous', matchedBy: 'email' });
  });

  it('no key: web without email, a redacted number, another channel; CP is not asked', async () => {
    for (const key of [{ channel: 'web', phone: 'a'.repeat(64), email: null }, { channel: 'whatsapp', phone: null, email: null }, { channel: 'instagram', phone: '123', email: null }]) {
      const { run, asked } = lookup(key, () => json({}));
      expect(await run).toEqual({ status: 'no_key' });
      expect(asked).toEqual([]);
    }
  });

  it('CP down, refusing, or answering something unexpected = unavailable', async () => {
    const wa = { channel: 'whatsapp', phone: '56933330001', email: null };
    expect(await lookup(wa, () => json({ error: 'forbidden' }, 403)).run).toEqual({ status: 'unavailable' });
    expect(await lookup(wa, () => { throw new TypeError('fetch failed'); }).run).toEqual({ status: 'unavailable' });
    expect(await lookup(wa, () => new Response('<html>', { status: 200 })).run).toEqual({ status: 'unavailable' });
    expect(await lookup(wa, () => json({ status: 'found' })).run).toEqual({ status: 'unavailable' });
    expect(await lookup(wa, () => json({ status: 'found', customerRef: 'x/../y' })).run).toEqual({ status: 'unavailable' });
  });

  it('config: URL and token go together', () => {
    const base = { R4_DATABASE_URL: 'postgres://x' };
    expect(loadConfig(base).customerProfile).toBeUndefined();
    expect(loadConfig({ ...base, R4_CUSTOMER_PROFILE_URL: 'http://127.0.0.1:3100', R4_CUSTOMER_PROFILE_TOKEN: TOKEN }).customerProfile).toEqual({ url: 'http://127.0.0.1:3100', token: TOKEN });
    expect(() => loadConfig({ ...base, R4_CUSTOMER_PROFILE_URL: 'http://127.0.0.1:3100' })).toThrow(/go together/);
  });
});
