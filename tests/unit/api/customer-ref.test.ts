import { describe, expect, it } from 'vitest';
import { createCustomerRefLookup, invoiceInText, loadConfig, type TaskChannelKey } from '@r4/api';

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

  it('finds the last invoice-like number the customer wrote, not amounts, phones or RUTs', () => {
    expect(invoiceInText(['hola, mi factura es la 204512, la otra factura 204100'])).toBe('204100');
    expect(invoiceInText(['mi factura es la 204512, me cobraron 204100'])).toBe('204512');
    expect(invoiceInText(['gracias', 'El pedido Nº 204512 no llega'])).toBe('204512');
    expect(invoiceInText(['boleta: 1002'])).toBe('1002');
    expect(invoiceInText(['la compra fue de $204.512', 'compré por 204.512 pesos'])).toBeNull();
    expect(invoiceInText(['mi número es +56 9 1234 5670', 'número 912345670123'])).toBeNull();
    expect(invoiceInText(['factura a nombre de 12.345.678-5', 'quiero 2 discos de 20 kg'])).toBeNull();
    expect(invoiceInText(['la última', 'factura 204513'])).toBe('204513');
  });

  it('an invoice number: the seller\'s wins, otherwise the conversation\'s; reported apart from the channel', async () => {
    const asked: string[] = [];
    const fetch = ((url: string) => {
      asked.push(url);
      if (url.includes('phone=')) return Promise.resolve(json({ status: 'found', customerRef: 'ps:12' }));
      if (url.includes('invoice=204512')) return Promise.resolve(json({ status: 'found', customerRef: 'ps:40', matchedBy: 'invoice', source: 'web', accounts: { store: 1, sap: 0 } }));
      if (url.includes('source=pos')) return Promise.resolve(json({ status: 'not_found' }));
      if (url.includes('invoice=204513')) return Promise.resolve(json({ status: 'ambiguous', candidates: 2, reason: 'web_or_pos' }));
      if (url.includes('invoice=1001')) return Promise.resolve(json({ status: 'generic' }));
      return Promise.resolve(json({ status: 'not_found' }));
    }) as typeof globalThis.fetch;
    const texts = ['¿me ayudan con la factura 204512?'];
    const run = createCustomerRefLookup({ url: URL, token: TOKEN, keyOf: () => Promise.resolve({ channel: 'whatsapp', phone: '56933330001', email: null }), textsOf: () => Promise.resolve(texts), fetch });
    expect(await run('t')).toEqual({ status: 'found', customerRef: 'ps:12', matchedBy: 'whatsapp', invoice: { number: '204512', from: 'conversation', status: 'found', customerRef: 'ps:40', source: 'web' } });
    expect(await run('t', { invoice: '204513' })).toMatchObject({ invoice: { number: '204513', from: 'seller', status: 'ambiguous', reason: 'web_or_pos' } });
    expect(await run('t', { invoice: '204513', source: 'pos' })).toMatchObject({ invoice: { status: 'not_found' } });
    expect(asked.at(-1)).toBe('http://cp.test/v1/unified-customers/resolve?invoice=204513&source=pos');
    expect(await run('t', { invoice: '1001' })).toMatchObject({ invoice: { status: 'generic' } });
    texts.length = 0;
    expect(await run('t')).toEqual({ status: 'found', customerRef: 'ps:12', matchedBy: 'whatsapp' });
  });

  it('web without email still uses an invoice number; CP failing on it = unavailable for the number only', async () => {
    const fetch = (() => Promise.resolve(json({ error: 'x' }, 503))) as typeof globalThis.fetch;
    const run = createCustomerRefLookup({ url: URL, token: TOKEN, keyOf: () => Promise.resolve({ channel: 'web', phone: 'a'.repeat(64), email: null }), fetch });
    expect(await run('t', { invoice: '204512' })).toEqual({ status: 'no_key', invoice: { number: '204512', from: 'seller', status: 'unavailable' } });
  });

  it('config: URL and token go together', () => {
    const base = { R4_DATABASE_URL: 'postgres://x' };
    expect(loadConfig(base).customerProfile).toBeUndefined();
    expect(loadConfig({ ...base, R4_CUSTOMER_PROFILE_URL: 'http://127.0.0.1:3100', R4_CUSTOMER_PROFILE_TOKEN: TOKEN }).customerProfile).toEqual({ url: 'http://127.0.0.1:3100', token: TOKEN });
    expect(() => loadConfig({ ...base, R4_CUSTOMER_PROFILE_URL: 'http://127.0.0.1:3100' })).toThrow(/go together/);
  });
});
