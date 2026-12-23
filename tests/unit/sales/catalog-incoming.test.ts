import { describe, expect, it } from 'vitest';
import {
  INCOMING_REFRESH_MS, INCOMING_STALE_MS, INCOMING_STORE_NOTE, PRESALE_NOTE, SnapshotCache, arrivalOf, chileToday, incomingCapability, incomingOutput, incomingSources, indexMaster, indexPresale, loadIncomingConfig,
  type IncomingFetch, type IncomingLoad, type IncomingOutcome, type IncomingSources, type MasterIndex, type PresaleIndex,
} from '@r4-sales/agent';

/** (ADR-066) catalog.incoming@1 with fictitious data only: no real SKU, date, discount or quantity. */
const NOW = Date.parse('2027-02-10T15:00:00.000Z'); // 2027-02-10 in Chile
const TODAY = '2027-02-10';
const context = { execution: { taskId: 'task-1', correlationId: 'c' }, attempt: 1, signal: new AbortController().signal } as never;

const op = (estado: string, eta: string | null, tipo: string | null, sku = 'AB-100', extra: Record<string, unknown> = {}) => ({ numero_operacion: 'OP-1', estado_operacion: estado, codigo_producto: sku, nombre: 'Producto ficticio', cantidad: '10.000000', ordenes_compra: [1], reservado: 2, eta, eta_real: null, eta_calculado: null, eta_tipo: tipo, imagen_url: null, ...extra });
const lot = (sku: string, fecha: string, opts: { estado?: string; stock?: number; valid?: boolean; loteValid?: boolean; descuento?: number; code?: string } = {}) => ({
  producto_lote_id: 1, codigo_compuesto: opts.code ?? `${sku}-9`, descuento_preventa: opts.descuento ?? 0.15, descuento_mayorista: 0.3, precio_base_lote: 99990, valid: opts.valid ?? true,
  producto: { codigo: sku, nombre: 'Producto ficticio', valid: 1, precio_base: 99990 },
  lote: { fecha_arribo: fecha, estado: opts.estado ?? 'NO LLEGA AUN', valid: opts.loteValid ?? true },
  stock: { stock_final: opts.stock ?? 5, ventas_web: 1, stock_comprometido: 0 },
});

function sources(master: unknown[] | null, presale: unknown[] | null, presaleStoreUrl: string | null = 'https://preventa.example'): IncomingSources {
  const fixed = <T>(value: T | null) => ({ current: () => Promise.resolve(value === null ? null : { value, at: NOW - 60_000 }) }) as unknown as SnapshotCache<T>;
  return {
    master: fixed<MasterIndex>(master ? indexMaster(master).index : null),
    presale: presaleStoreUrl ? fixed<PresaleIndex>(presale ? indexPresale(presale).index : null) : null,
    presaleStoreUrl,
  };
}
async function read(src: IncomingSources, skus: string[]) {
  const outcomes: IncomingOutcome[] = [];
  const cap = incomingCapability({ sources: src, now: () => NOW, onOutcome: (e) => outcomes.push(e) });
  return { out: incomingOutput.parse(await cap.handler({ skus }, context)), outcome: outcomes[0]! };
}
const ok = (out: unknown) => {
  const parsed = incomingOutput.parse(out);
  if (parsed.status !== 'ok') throw new Error('expected ok');
  return parsed.products;
};

describe('(ADR-087) catalog.incoming@2: whether the physical store has it', () => {
  const src = sources([op('EN CAMINO', '2027-03-15', 'real')], []);
  const at = async (levels: Record<string, 'available' | 'few' | 'none'> | null) => {
    const cap = incomingCapability({ sources: src, now: () => NOW, storeStock: () => Promise.resolve(levels && new Map(Object.entries(levels))) });
    return ok(await cap.handler({ skus: ['ab-100', 'ZZ-1'] }, context)).map((p) => [p.incoming, p.storeStock]);
  };

  it('on every product asked, on its way or not; a SKU the store does not list is unknown, not none', async () => {
    expect(await at({ 'AB-100': 'available' })).toEqual([[true, 'available'], [false, 'unknown']]);
    expect(await at({ 'AB-100': 'none', 'ZZ-1': 'few' })).toEqual([[true, 'none'], [false, 'few']]);
    expect(await at(null)).toEqual([[true, 'unknown'], [false, 'unknown']]);
  });

  it('is version 2 with its note; without it the read is version 1, word for word, and has no field', async () => {
    const [with2, with1] = [incomingCapability({ sources: src, storeStock: () => Promise.resolve(null) }).definition, incomingCapability({ sources: src }).definition];
    expect([with2.version, with1.version]).toEqual([2, 1]);
    expect(with2.description).toBe(with1.description + INCOMING_STORE_NOTE);
    expect(ok((await read(src, ['AB-100'])).out)[0]).not.toHaveProperty('storeStock');
  });
});

describe('Decision 2: the arrival sentence', () => {
  it('a future real ETA gives the date; a calculated one only the half-month (with the year when it is not this year)', () => {
    expect(arrivalOf([{ eta: '2027-03-15', etaType: 'real' }], TODAY)).toEqual({ text: 'llega a bodega aproximadamente el 15-03-2027', date: '2027-03-15' });
    expect(arrivalOf([{ eta: '2027-03-15', etaType: 'calculado_etd' }], TODAY).text).toBe('se espera en bodega para la primera quincena de marzo');
    expect(arrivalOf([{ eta: '2027-03-16', etaType: 'calculado_pago' }], TODAY).text).toBe('se espera en bodega para la segunda quincena de marzo');
    expect(arrivalOf([{ eta: '2028-01-20', etaType: 'calculado_etd' }], TODAY).text).toBe('se espera en bodega para la segunda quincena de enero de 2028');
  });

  it('an ETA already past, a missing one or sin_dato: no confirmed date', () => {
    for (const o of [{ eta: '2027-02-09', etaType: 'real' }, { eta: null, etaType: 'sin_dato' }, { eta: '2027-04-01', etaType: 'sin_dato' }]) {
      expect(arrivalOf([o], TODAY)).toEqual({ text: 'viene en camino, sin fecha confirmada', date: null });
    }
    expect(arrivalOf([{ eta: TODAY, etaType: 'real' }], TODAY).text).toBe('llega a bodega aproximadamente el 10-02-2027');
  });

  it('a SKU in several operations: the earliest real date wins, even over an earlier calculated one', () => {
    const ops = [{ eta: '2027-05-01', etaType: 'real' }, { eta: '2027-03-01', etaType: 'calculado_etd' }, { eta: '2027-04-01', etaType: 'real' }, { eta: '2027-01-01', etaType: 'real' }];
    expect(arrivalOf(ops, TODAY).date).toBe('2027-04-01');
    expect(arrivalOf([{ eta: '2027-06-20', etaType: 'calculado_etd' }, { eta: '2027-05-02', etaType: 'calculado_pago' }], TODAY).date).toBe('2027-05-02');
  });

  it('today is the date in Chile', () => {
    expect(chileToday(Date.parse('2027-02-11T02:00:00.000Z'))).toBe('2027-02-10');
    expect(chileToday(NOW)).toBe(TODAY);
  });
});

describe('Decision 3: what counts as on its way', () => {
  it('only En Origen and En Camino, in any case; arrived states silently out; an unknown state reported; bad rows dropped; new fields ignored', () => {
    const { index, dropped, unknownStates } = indexMaster([
      op('En Origen', '2027-03-01', 'real', 'A1'), op('en origen', '2027-03-01', 'real', 'A2'), op('EN  CAMINO', '2027-03-01', 'real', 'A3'),
      op('En Bodega', '2027-01-01', 'real', 'B1'), op('En Bodega - Ingresado', '2027-01-01', 'real', 'B2'), op('ingresado a sap', '2027-01-01', 'real', 'B3'),
      op('Retenido en aduana', '2027-03-01', 'real', 'C1'), { estado_operacion: 'En Origen' }, op('En Camino', 'mañana', 'real', 'D1', { campo_nuevo: { x: 1 } }),
    ]);
    expect([...index.keys()].sort()).toEqual(['A1', 'A2', 'A3', 'D1']);
    expect(index.get('D1')).toEqual([{ eta: null, etaType: 'real' }]);
    expect(unknownStates).toEqual(['Retenido en aduana']);
    expect(dropped).toBe(1);
  });
});

describe('Decision 6: the four cases and the presale conditions', () => {
  const master = [op('En Camino', '2027-03-15', 'real', 'AB-100'), op('En Origen', '2027-04-20', 'calculado_etd', 'CD-200')];

  it('case 1: on its way with a valid lot: the arrival, the discount, the lot date and its link, subject to confirmation', async () => {
    const { out, outcome } = await read(sources(master, [lot('AB-100', '2027-03-22', { code: 'AB-100-77' })]), ['ab-100']);
    expect(ok(out)).toEqual([{ sku: 'ab-100', incoming: true, arrivalText: 'llega a bodega aproximadamente el 15-03-2027', presale: { discountPercent: 15, deliveryFrom: '22-03-2027', url: 'https://preventa.example/producto/AB-100-77', note: PRESALE_NOTE } }]);
    expect(outcome).toMatchObject({ outcome: 'ok', skus: 1, incoming: 1, presale: 1, review: [] });
  });

  it('case 2: on its way without presale: only the arrival', async () => {
    expect(ok((await read(sources(master, []), ['CD-200'])).out)).toEqual([{ sku: 'CD-200', incoming: true, arrivalText: 'se espera en bodega para la segunda quincena de abril', presale: null }]);
  });

  it('case 3: on presale without a Master operation: no offer, recorded for review', async () => {
    const { out, outcome } = await read(sources(master, [lot('ZZ-9', '2027-03-22')]), ['ZZ-9']);
    expect(ok(out)).toEqual([{ sku: 'ZZ-9', incoming: false, arrivalText: null, presale: null }]);
    expect(outcome.review).toEqual([{ sku: 'ZZ-9', reason: 'presale_without_master' }]);
  });

  it('case 4: in neither: not incoming, nothing to review', async () => {
    const { out, outcome } = await read(sources(master, []), ['P0000']);
    expect(ok(out)).toEqual([{ sku: 'P0000', incoming: false, arrivalText: null, presale: null }]);
    expect(outcome.review).toEqual([]);
  });

  it('a lot dated before the Master ETA is not offered and is recorded; a later valid lot of the same SKU is', async () => {
    const before = await read(sources(master, [lot('AB-100', '2027-03-10')]), ['AB-100']);
    expect(ok(before.out)[0]!.presale).toBeNull();
    expect(before.outcome.review).toEqual([{ sku: 'AB-100', reason: 'presale_before_eta' }]);
    const both = await read(sources(master, [lot('AB-100', '2027-03-10', { code: 'AB-100-1' }), lot('AB-100', '2027-04-30', { code: 'AB-100-3' }), lot('AB-100', '2027-03-29', { code: 'AB-100-2' })]), ['AB-100']);
    expect(ok(both.out)[0]!.presale).toMatchObject({ deliveryFrom: '29-03-2027', url: 'https://preventa.example/producto/AB-100-2' });
    expect(both.outcome.review).toEqual([]);
  });

  it('a lot without balance, already arrived, past, not valid or unparseable is never offered', async () => {
    const lots = [lot('AB-100', '2027-03-22', { stock: 0 }), lot('AB-100', '2027-03-22', { estado: 'ARRIBADO' }), lot('AB-100', '2027-02-01'), lot('AB-100', '2027-03-22', { valid: false }), lot('AB-100', '2027-03-22', { loteValid: false }), lot('AB-100', '2027-03-22', { descuento: 1.5 })];
    expect(ok((await read(sources(master, lots), ['AB-100'])).out)[0]!.presale).toBeNull();
  });

  it('no presale offer when Master has no date to compare with', async () => {
    expect(ok((await read(sources([op('En Camino', null, 'sin_dato', 'AB-100')], [lot('AB-100', '2027-03-22')]), ['AB-100'])).out)[0]).toMatchObject({ arrivalText: 'viene en camino, sin fecha confirmada', presale: null });
  });

  it('the presale catalog down, or presale off: the arrival only', async () => {
    expect(ok((await read(sources(master, null), ['AB-100'])).out)[0]).toMatchObject({ incoming: true, presale: null });
    expect(ok((await read(sources(master, [lot('AB-100', '2027-03-22')], null), ['AB-100'])).out)[0]).toMatchObject({ incoming: true, presale: null });
  });

  it('Master down past its copy: unavailable, whatever presale says', async () => {
    const { out, outcome } = await read(sources(null, [lot('AB-100', '2027-03-22')]), ['AB-100']);
    expect(out).toEqual({ status: 'unavailable' });
    expect(outcome.outcome).toBe('unavailable');
  });

  it('the answer never carries a quantity, a balance or a price, and the input refuses anything but SKUs', async () => {
    const text = JSON.stringify((await read(sources(master, [lot('AB-100', '2027-03-22')]), ['AB-100', 'AB-100'])).out);
    for (const word of ['cantidad', 'reservado', 'stock', 'balance', 'precio', 'price', '99990', 'ordenes']) expect(text).not.toContain(word);
    expect(JSON.parse(text).products).toHaveLength(1);
    const cap = incomingCapability({ sources: sources(master, []) });
    expect(cap.input.safeParse({ skus: [] }).success).toBe(false);
    expect(cap.input.safeParse({ skus: Array.from({ length: 11 }, (_, i) => `S${String(i)}`) }).success).toBe(false);
    expect(cap.input.safeParse({ skus: ['AB-100'], quantity: 2 }).success).toBe(false);
    expect(cap.input.safeParse({ skus: ['línea\nnueva'] }).success).toBe(false);
  });
});

describe('Decision 4: the copies in memory', () => {
  it('the first read waits; past 30 min the old copy serves while a new one loads; a failed renewal keeps the old copy up to 2 h, then nothing', async () => {
    let now = NOW;
    let answer: () => Promise<number> = () => Promise.resolve(1);
    let loads = 0;
    const cache = new SnapshotCache<number>({ now: () => now, load: () => (loads++, answer()) });
    expect(await cache.current()).toEqual({ value: 1, at: NOW });
    now += INCOMING_REFRESH_MS - 1;
    expect((await cache.current())?.value).toBe(1);
    expect(loads).toBe(1);
    now += 2;
    answer = () => Promise.resolve(2);
    expect((await cache.current())?.value).toBe(1); // served at once; the renewal runs behind it
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect((await cache.current())?.value).toBe(2);
    const renewedAt = now;
    answer = () => Promise.reject(new Error('down'));
    now = renewedAt + INCOMING_REFRESH_MS + 1;
    expect((await cache.current())?.value).toBe(2);
    now = renewedAt + INCOMING_STALE_MS + 1;
    expect(await cache.current()).toBeNull();
  });

  it('a source that fails is not called again within a minute', async () => {
    let now = NOW;
    let loads = 0;
    const cache = new SnapshotCache<number>({ now: () => now, load: () => (loads++, Promise.reject(new Error('down'))) });
    expect(await cache.current()).toBeNull();
    expect(await cache.current()).toBeNull();
    expect(loads).toBe(1);
    now += 60_000;
    expect(await cache.current()).toBeNull();
    expect(loads).toBe(2);
  });
});

describe('the two HTTP reads and their configuration', () => {
  const env = { R4_MASTER_BASE_URL: 'https://master.example/', R4_MASTER_API_TOKEN: 'pcmt_' + 'x'.repeat(43), R4_PRESALE_CATALOG_URL: 'https://api.example/catalog', R4_PRESALE_STORE_URL: 'https://preventa.example' };

  it('loads a valid configuration and refuses a bad one', () => {
    expect(loadIncomingConfig(env, { allowNetwork: true })).toEqual({ masterUrl: 'https://master.example', masterToken: env.R4_MASTER_API_TOKEN, presaleCatalogUrl: 'https://api.example/catalog', presaleStoreUrl: 'https://preventa.example', timeoutMs: 8_000 });
    expect(loadIncomingConfig({ R4_MASTER_BASE_URL: 'http://127.0.0.1:9', R4_MASTER_API_TOKEN: env.R4_MASTER_API_TOKEN }, { allowNetwork: false })).toMatchObject({ presaleCatalogUrl: null, presaleStoreUrl: null });
    expect(() => loadIncomingConfig(env, { allowNetwork: false })).toThrow(/R4_PROD_ALLOW_NETWORK/);
    expect(() => loadIncomingConfig({ ...env, R4_MASTER_BASE_URL: 'http://master.example' }, { allowNetwork: true })).toThrow(/https/);
    expect(() => loadIncomingConfig({ ...env, R4_MASTER_API_TOKEN: 'short' }, { allowNetwork: true })).toThrow(/R4_MASTER_API_TOKEN/);
    expect(() => loadIncomingConfig({ ...env, R4_PRESALE_STORE_URL: '' }, { allowNetwork: true })).toThrow(/R4_PRESALE_STORE_URL/);
    expect(() => loadIncomingConfig({ ...env, R4_INCOMING_TIMEOUT_MS: '50' }, { allowNetwork: true })).toThrow(/TIMEOUT/);
  });

  it('reads Master with its token and the presale catalog without one; never follows a redirect; reports loads without the token', async () => {
    const calls: { url: string; headers: Record<string, string>; redirect: string }[] = [];
    const fetcher: IncomingFetch = (url, init) => {
      calls.push({ url, headers: init.headers, redirect: init.redirect });
      const body = url.startsWith('https://master.example') ? { status: 'ok', items: [op('En Camino', '2027-03-15', 'real', 'AB-100'), op('Raro', '2027-03-15', 'real', 'X')] } : { data: [lot('AB-100', '2027-03-22')], message: '' };
      return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
    };
    const loads: IncomingLoad[] = [];
    const src = incomingSources(loadIncomingConfig(env, { allowNetwork: true }), { fetch: fetcher, now: () => NOW, onLoad: (e) => loads.push(e) });
    const products = ok(await incomingCapability({ sources: src, now: () => NOW }).handler({ skus: ['AB-100'] }, context));
    expect(products[0]!.presale?.url).toBe('https://preventa.example/producto/AB-100-9');
    expect(calls.map((c) => c.url).sort()).toEqual(['https://api.example/catalog', 'https://master.example/api/preventas/importaciones']);
    expect(calls.find((c) => c.url.includes('master'))!.headers.authorization).toBe(`Bearer ${env.R4_MASTER_API_TOKEN}`);
    expect(calls.find((c) => c.url.includes('catalog'))!.headers.authorization).toBeUndefined();
    expect(calls.every((c) => c.redirect === 'manual')).toBe(true);
    expect(loads.map((l) => [l.source, l.ok, l.unknownStates])).toEqual(expect.arrayContaining([['master', true, ['Raro']], ['presale', true, []]]));
    expect(JSON.stringify(loads)).not.toContain('pcmt_');
  });

  it('a refused, unreachable or malformed source is reported by its code and leaves the read unavailable', async () => {
    for (const [fetcher, code] of [
      [() => Promise.resolve({ status: 401, text: () => Promise.resolve('{}') }), 'http_401'],
      [() => Promise.reject(new Error('ECONNREFUSED')), 'unreachable'],
      [() => Promise.resolve({ status: 200, text: () => Promise.resolve('<html>') }), 'invalid_response'],
      [() => Promise.resolve({ status: 200, text: () => Promise.resolve('{"rows":[]}') }), 'invalid_response'],
    ] as [IncomingFetch, string][]) {
      const loads: IncomingLoad[] = [];
      const src = incomingSources(loadIncomingConfig({ R4_MASTER_BASE_URL: env.R4_MASTER_BASE_URL, R4_MASTER_API_TOKEN: env.R4_MASTER_API_TOKEN }, { allowNetwork: true }), { fetch: fetcher, now: () => NOW, onLoad: (e) => loads.push(e) });
      expect(await incomingCapability({ sources: src, now: () => NOW }).handler({ skus: ['AB-100'] }, context)).toEqual({ status: 'unavailable' });
      expect(loads).toEqual([expect.objectContaining({ source: 'master', ok: false, code })]);
    }
  });
});
