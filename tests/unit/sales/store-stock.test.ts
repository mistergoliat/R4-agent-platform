import { describe, expect, it } from 'vitest';
import { FixtureCatalog } from '@r4-adapters/domains';
import { INCOMING_REFRESH_MS, INCOMING_STALE_MS, STORE_STOCK_NOTE, catalogCapabilities, catalogProductsContextCapability, deskSignature, productContextOutput, productsContextOutput, storeStockRead, type ProductContextView, type ProductsContextView, type StoreLevel, type StoreStockLoad } from '@r4-sales/agent';

/** (ADR-087) What the physical store has: a level per product from the sales desk, inside the product reads. */
const KEY = 'k'.repeat(40);
const NOW = Date.parse('2026-12-22T18:00:00Z');
const context = { signal: new AbortController().signal, execution: { correlationId: 'c-1' } } as never;
const value = <T>(out: unknown): T => (out as { value?: T }).value ?? (out as T);

/** A desk that answers what it is told, and what it was asked. */
function desk(answers: readonly (() => Response)[]) {
  const asked: { url: string; init: RequestInit }[] = [];
  return { asked, config: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: KEY, fetch: (url: string, init: RequestInit) => { asked.push({ url, init }); return Promise.resolve(answers[Math.min(asked.length, answers.length) - 1]!()); } } };
}
const levels = (l: Record<string, unknown>) => () => new Response(JSON.stringify({ levels: l }), { status: 200 });

describe('storeStockRead: the desk answers a level per SKU over its signed channel', () => {
  it('asks the desk that takes the records, signed over the path, and reads the SKU in any case', async () => {
    const d = desk([levels({ 'bar-oly20': 'available', X1: 'none' })]);
    const loads: StoreStockLoad[] = [];
    const got = await storeStockRead(d.config, { now: () => NOW, onLoad: (e) => loads.push(e) })();
    expect(got).toEqual(new Map([['BAR-OLY20', 'available'], ['X1', 'none']]));
    expect(d.asked[0]!.url).toBe('http://127.0.0.1:3201/api/r4/store-stock');
    const at = String(NOW / 1000);
    expect(d.asked[0]!.init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { 'x-r4-timestamp': at, 'x-r4-signature': deskSignature(KEY, at, '/api/r4/store-stock') } });
    expect(loads).toMatchObject([{ ok: true, code: null, products: 2 }]);
  });

  it('is asked once while the copy is recent, and never used past two hours', async () => {
    let now = NOW;
    const d = desk([levels({ A: 'few' }), () => new Response('{}', { status: 503 })]);
    const read = storeStockRead(d.config, { now: () => now });
    await Promise.all([read(), read()]);
    expect(d.asked).toHaveLength(1);
    now += INCOMING_REFRESH_MS + 1;
    expect(await read()).toEqual(new Map([['A', 'few']]));
    now = NOW + INCOMING_STALE_MS + 1;
    expect(await read()).toBeNull();
  });

  it.each([
    ['the desk is down', () => { throw new TypeError('fetch failed'); }, 'unreachable'],
    ['it refuses the signature', () => new Response('{"error":{"code":"bad_signature"}}', { status: 401 }), 'http_401'],
    ['a level it does not know', levels({ A: '7' }), 'invalid_response'],
    ['a count instead of a level', levels({ A: 7 }), 'invalid_response'],
    ['not JSON', () => new Response('<html>', { status: 200 }), 'invalid_response'],
  ])('answers null, never an error, when %s', async (_name, response, code) => {
    const loads: StoreStockLoad[] = [];
    expect(await storeStockRead(desk([response]).config, { now: () => NOW, onLoad: (e) => loads.push(e) })()).toBeNull();
    expect(loads).toMatchObject([{ ok: false, code, products: 0 }]);
  });
});

describe('the product reads carry the level only where it is declared', () => {
  const catalog = new FixtureCatalog();
  const store = (l: Record<string, StoreLevel> | null) => ({ stockCount: true, storeStock: () => Promise.resolve(l && new Map(Object.entries(l))) });
  const read = async (key: string, options: object) => productContextOutput.parse(value<ProductContextView>(await catalogCapabilities(catalog, options)[1].handler({ productKey: key }, context)));
  const skus = async (key: string) => { const v = await read(key, {}); return v.status === 'found' ? { sku: v.facts.sku, variants: v.facts.variantOptions.map((o) => o.sku) } : null; };

  it('on the product when it has no variants; a SKU the desk does not list is unknown, not none', async () => {
    const { sku } = (await skus('BAR-OLY20'))!;
    const at = async (l: Record<string, StoreLevel> | null) => { const v = await read('BAR-OLY20', store(l)); return v.status === 'found' ? v.derived.storeStock : null; };
    expect(await at({ [sku!.toUpperCase()]: 'available' })).toBe('available');
    expect(await at({ [sku!.toUpperCase()]: 'none' })).toBe('none');
    expect(await at({ OTHER: 'available' })).toBe('unknown');
    expect(await at(null)).toBe('unknown');
  });

  it('on each variant when it has them, and not on the product', async () => {
    const { variants } = (await skus('KB-COMP'))!;
    const v = await read('KB-COMP', store({ [variants[0]!.toUpperCase()]: 'few' }));
    if (v.status !== 'found') throw new Error('found expected');
    expect(v.facts.variantOptions.map((o) => o.storeStock)).toEqual(['few', ...variants.slice(1).map(() => 'unknown')]);
    expect(v.derived).not.toHaveProperty('storeStock');
  });

  it('the batch carries it too, and an unknown product stays not_found', async () => {
    const { sku } = (await skus('BAR-OLY20'))!;
    const out = productsContextOutput.parse(value<ProductsContextView>(await catalogProductsContextCapability(catalog, store({ [sku!.toUpperCase()]: 'few' })).handler({ productKeys: ['BAR-OLY20', 'NO-SUCH'] }, context)));
    expect(out.products.map((p) => (p.status === 'found' ? p.derived.storeStock : p.status))).toEqual(['few', 'not_found']);
  });

  it('is version 4 with its note; without it the read is version 3, word for word, and has no field', async () => {
    const [with4, with3] = [catalogCapabilities(catalog, store(null))[1].definition, catalogCapabilities(catalog, { stockCount: true })[1].definition];
    expect([with4.version, with3.version]).toEqual([4, 3]);
    expect(with4.description).toBe(with3.description + STORE_STOCK_NOTE);
    expect(JSON.stringify([await read('BAR-OLY20', { stockCount: true }), await read('KB-COMP', { stockCount: true })])).not.toContain('storeStock');
  });
});
