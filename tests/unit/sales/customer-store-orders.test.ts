import { describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '@r4/capability-runtime';
import { assertProductionComposition, type ProductionProfile, type ThreadEntry, type VerifiedAccount } from '@r4/live-ops';
import {
  STORE_ORDERS_CAPABILITY_ID, STORE_ORDERS_CONTRACT_REF, STORE_ORDERS_DOMAIN, StoreOrdersHttpClient, StoreOrdersUnavailable, loadStoreOrdersConfig, storeOrdersCapability, storeOrdersOutput,
  type StoreOrder, type StoreOrdersFetch, type StoreOrdersOutcome,
} from '@r4-sales/agent';
import { SALES_PRODUCTION_PROFILE_V13, SALES_WEB_PROFILE_V33, composeStoreOrders } from '@r4-sales/agent/production';

/** (ADR-084 D3/D4) customer.store_orders@1 and its Customer Profile client: the session comes from the binding only. */
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const ISSUER = 'store:shop-prod';
const ACCOUNT: VerifiedAccount = { issuer: ISSUER, ref: '4711', hint: 'an***@example.com', until: '2026-12-11T15:09:30.000Z' };
const ORDER: StoreOrder = {
  reference: 'ABCDEFGHI', purchasedAt: '2026-12-03', products: ['Trotadora X', 'Mancuernas 10 kg'],
  state: { name: 'En Reparto', at: '2026-12-05', kind: 'out_for_delivery' }, deliveryMethod: 'direct_dispatch',
};
const context = { execution: { taskId: 'task-1', correlationId: 'c' }, attempt: 1, signal: new AbortController().signal } as never;
type Binding = { channel: string; status: 'open' | 'closed'; account: VerifiedAccount | null } | null;
const said = (kind: ThreadEntry['kind'], text: string, i: number): ThreadEntry => ({ cursor: `2026-12-11T14:5${i}:00.000Z|${i}`, at: '', kind, text, refs: {}, delivery: null });
/** The customer asked, the agent showed the account and asked, the customer answered. */
const ASKED: ThreadEntry[] = [said('contact', '¿Dónde está mi pedido?', 1), said('agent', 'Puedo revisar los pedidos de la cuenta an***@example.com. ¿Quieres? [[opciones: Sí | No]]', 2), said('contact', 'Sí', 3)];

function harness(options: { binding?: Binding; orders?: () => Promise<readonly StoreOrder[]>; thread?: ThreadEntry[] } = {}) {
  const calls: string[] = [];
  const outcomes: StoreOrdersOutcome[] = [];
  const binding: Binding = options.binding === undefined ? { channel: 'web', status: 'open', account: ACCOUNT } : options.binding;
  const cap = storeOrdersCapability({
    bindings: { verifiedAccountByTask: (taskId) => Promise.resolve(taskId === 'task-1' ? binding : null), thread: () => Promise.resolve(options.thread ?? ASKED) },
    channel: 'web',
    orders: { issuer: ISSUER, recentOrders: (ref) => (calls.push(ref), (options.orders ?? (() => Promise.resolve([ORDER])))()) },
    now: () => NOW,
    onOutcome: (e) => outcomes.push(e),
  });
  return { calls, outcomes, run: async (confirmed: boolean) => storeOrdersOutput.parse(await cap.handler({ confirmed }, context)) };
}

describe('customer.store_orders@1', () => {
  it('confirmed=false: only that there is a session and the masked account; Customer Profile is not called', async () => {
    const h = harness();
    expect(await h.run(false)).toEqual({ session: 'active', account: 'an***@example.com' });
    expect(h.calls).toEqual([]);
    expect(h.outcomes).toMatchObject([{ outcome: 'account', reason: null, orders: 0 }]);
  });

  it('confirmed=true: the orders of the account on the binding, exactly the allowlisted fields', async () => {
    const h = harness();
    expect(await h.run(true)).toEqual({ session: 'active', account: 'an***@example.com', orders: [ORDER] });
    expect(h.calls).toEqual(['4711']);
    expect(h.outcomes).toMatchObject([{ outcome: 'orders', reason: null, orders: 1 }]);
  });

  it('confirmed=true reads only after the agent showed this account and the customer answered; otherwise only the account', async () => {
    const notAsked: [string, ThreadEntry[]][] = [
      ['no reply yet', [said('contact', '¿Dónde está mi pedido?', 1)]],
      ['asked something else', [said('contact', 'Mi pedido no ha llegado', 1), said('agent', '¿Cuándo lo compraste?', 2), said('contact', 'Sí', 3)]],
      ['shown but not answered (same turn)', [said('contact', '¿Dónde está mi pedido?', 1), said('agent', 'Cuenta an***@example.com. ¿La reviso?', 2)]],
      ['shown in an older reply only', [...ASKED, said('agent', 'Tu pedido figura como Embalando.', 4), said('contact', '¿Y el otro?', 5)]],
      ['another account shown', [said('contact', '¿Mi pedido?', 1), said('agent', 'Cuenta zz***@example.com. ¿La reviso?', 2), said('contact', 'Sí', 3)]],
    ];
    for (const [why, thread] of notAsked) {
      const h = harness({ thread });
      expect(await h.run(true), why).toEqual({ session: 'active', account: 'an***@example.com' });
      expect(h.calls, why).toEqual([]);
      expect(h.outcomes, why).toMatchObject([{ outcome: 'account', reason: 'not_asked' }]);
    }
    const markdown = [said('contact', '¿Mi pedido?', 1), said('agent', 'Puedo revisar la cuenta **an\\*\\*\\*@example.com**. ¿Quieres?', 2), said('contact', 'dale', 3)];
    expect(await harness({ thread: markdown }).run(true)).toMatchObject({ orders: [ORDER] });
  });

  it('an order sent by an external carrier reaches the model without a state (the store never closes them)', async () => {
    const carrier: StoreOrder = { ...ORDER, state: { name: 'Entregado a BlueExpress', at: '2026-12-05', kind: 'handed_to_carrier' }, deliveryMethod: 'external_carrier' };
    expect(await harness({ orders: () => Promise.resolve([carrier, ORDER]) }).run(true))
      .toEqual({ session: 'active', account: 'an***@example.com', orders: [{ ...carrier, state: null }, ORDER] });
  });

  it('nothing the owner adds reaches the model, and the output schema refuses any extra field', async () => {
    const leaky = { ...ORDER, total: 199990, address: 'Calle 1', email: 'ana@example.com', state: { ...ORDER.state, history: [] } } as unknown as StoreOrder;
    const out = await harness({ orders: () => Promise.resolve([leaky]) }).run(true);
    expect(out).toEqual({ session: 'active', account: 'an***@example.com', orders: [ORDER] });
    expect(JSON.stringify(out)).not.toMatch(/199990|Calle|ana@|history/);
    expect(storeOrdersOutput.safeParse({ session: 'none', account: 'x' }).success).toBe(false);
    expect(storeOrdersOutput.safeParse({ session: 'active', account: 'x', orders: [leaky] }).success).toBe(false);
    expect(storeOrdersOutput.safeParse({ session: 'active', account: 'x', orders: [ORDER], customerId: '4711' }).success).toBe(false);
  });

  it('no usable session is session=none, whatever the cause, and Customer Profile is never called', async () => {
    const cases: [Binding, string][] = [
      [null, 'not_open'],
      [{ channel: 'web', status: 'closed', account: ACCOUNT }, 'not_open'],
      [{ channel: 'whatsapp', status: 'open', account: ACCOUNT }, 'other_channel'],
      [{ channel: 'web', status: 'open', account: null }, 'no_session'],
      [{ channel: 'web', status: 'open', account: { ...ACCOUNT, until: '2026-12-11T15:00:00.000Z' } }, 'expired'],
      [{ channel: 'web', status: 'open', account: { ...ACCOUNT, issuer: 'store:shop-qa' } }, 'other_issuer'],
    ];
    for (const [binding, reason] of cases) {
      for (const confirmed of [false, true]) {
        const h = harness({ binding });
        expect(await h.run(confirmed), reason).toEqual({ session: 'none' });
        expect(h.calls).toEqual([]);
        expect(h.outcomes).toMatchObject([{ outcome: 'none', reason }]);
      }
    }
  });

  it('a Customer Profile failure or timeout is session=none (the reason only for metrics)', async () => {
    for (const [error, reason] of [[new StoreOrdersUnavailable('timeout'), 'timeout'], [new StoreOrdersUnavailable('http_503'), 'http_503'], [new Error('boom'), 'error']] as const) {
      const h = harness({ orders: () => Promise.reject(error) });
      expect(await h.run(true)).toEqual({ session: 'none' });
      expect(h.outcomes).toMatchObject([{ outcome: 'none', reason }]);
    }
  });

  it('takes no identity input and registers (its JSON schemas build); the description names no personal data source', () => {
    const registration = storeOrdersCapability({ bindings: { verifiedAccountByTask: () => Promise.resolve(null), thread: () => Promise.resolve([]) }, channel: 'web', orders: { issuer: ISSUER, recentOrders: () => Promise.resolve([]) } });
    expect(registration.input.safeParse({ confirmed: true }).success).toBe(true);
    expect(registration.input.safeParse({ confirmed: true, email: 'ana@example.com' }).success).toBe(false);
    expect(registration.input.safeParse({ confirmed: true, customerId: '4711' }).success).toBe(false);
    expect(registration.input.safeParse({}).success).toBe(false);
    const registry = new CapabilityRegistry();
    registry.register(registration);
    expect(registry.list().map((c) => `${c.capabilityId}@${c.version}`)).toEqual(['customer.store_orders@1']);
    expect(registration.definition).toMatchObject({ riskClass: 'READ', requiredScopes: ['customer.store_orders.read'] });
  });
});

describe('Customer Profile store-orders client', () => {
  const env = { R4_CUSTOMER_PROFILE_BASE_URL: 'https://cp.example', R4_CUSTOMER_PROFILE_BEARER_TOKEN: 't'.repeat(43), R4_WEB_STORE_SESSION_SHOP: 'shop-prod' };
  const config = loadStoreOrdersConfig(env, { allowNetwork: true });
  type Seen = { url: string; headers: Record<string, string>; redirect: string };
  function client(answer: (init: { signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>, timeoutMs = 1_500) {
    const seen: Seen[] = [];
    const fetch: StoreOrdersFetch = (url, init) => (seen.push({ url, headers: init.headers, redirect: init.redirect }), answer(init));
    return { seen, client: new StoreOrdersHttpClient({ config: { ...config, timeoutMs }, fetch }) };
  }
  const json = (body: unknown, status = 200) => () => Promise.resolve({ status, text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)) });
  const wire = { ...ORDER, products: ['  Trotadora\nX ', 'Mancuernas 10 kg'] };
  const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof StoreOrdersUnavailable ? e.code : 'other'));

  it('configuration: required values, https (http only on loopback), the network opt-in, token and timeout bounds, the shop', () => {
    expect(config).toEqual({ baseUrl: 'https://cp.example', bearerToken: 't'.repeat(43), timeoutMs: 1_500, issuer: 'store:shop-prod' });
    expect(loadStoreOrdersConfig({ ...env, R4_CUSTOMER_PROFILE_BASE_URL: 'http://127.0.0.1:3000/', R4_CUSTOMER_STORE_ORDERS_TIMEOUT_MS: '2500' }, { allowNetwork: false })).toMatchObject({ baseUrl: 'http://127.0.0.1:3000', timeoutMs: 2_500 });
    const refused: [Record<string, string | undefined>, boolean, RegExp][] = [
      [{ R4_CUSTOMER_PROFILE_BASE_URL: undefined }, true, /BASE_URL is missing/],
      [{ R4_CUSTOMER_PROFILE_BASE_URL: 'http://cp.example' }, true, /https/],
      [{ R4_CUSTOMER_PROFILE_BASE_URL: 'https://user:pw@cp.example' }, true, /credentials/],
      [{}, false, /R4_PROD_ALLOW_NETWORK/],
      [{ R4_CUSTOMER_PROFILE_BEARER_TOKEN: 'short' }, true, /plausible token/],
      [{ R4_CUSTOMER_STORE_ORDERS_TIMEOUT_MS: '199' }, true, /200 and 2500/],
      [{ R4_CUSTOMER_STORE_ORDERS_TIMEOUT_MS: '2501' }, true, /200 and 2500/],
      [{ R4_WEB_STORE_SESSION_SHOP: undefined }, true, /R4_WEB_STORE_SESSION_SHOP/],
    ];
    for (const [over, allowNetwork, message] of refused) expect(() => loadStoreOrdersConfig({ ...env, ...over }, { allowNetwork }), String(message)).toThrow(message);
  });

  it('GET /v1/customers/<id>/store-orders with the bearer, no redirects; the answer parsed strictly and cleaned', async () => {
    const c = client(json({ orders: [wire] }));
    expect(await c.client.recentOrders('4711')).toEqual([ORDER]);
    expect(c.seen).toEqual([{ url: 'https://cp.example/v1/customers/4711/store-orders', headers: { accept: 'application/json', authorization: `Bearer ${'t'.repeat(43)}` }, redirect: 'manual' }]);
    expect(await c.client.recentOrders('4711').then(() => c.seen.length)).toBe(2);
    expect(await client(json({ orders: [] })).client.recentOrders('4711')).toEqual([]);
  });

  it('an unknown delivery method reads as unknown; a state without a name is kept as ""', async () => {
    const [order] = await client(json({ orders: [{ ...ORDER, deliveryMethod: 'drone', state: { ...ORDER.state, name: '' } }] })).client.recentOrders('4711');
    expect(order).toMatchObject({ deliveryMethod: 'unknown', state: { name: '', kind: 'out_for_delivery' } });
  });

  it('never asks for an account that is not a store customer id', async () => {
    const c = client(json({ orders: [] }));
    for (const bad of ['0', '04711', 'abc', '4711/../x', '12345678901']) expect(await code(c.client.recentOrders(bad))).toBe('invalid_account');
    expect(c.seen).toEqual([]);
  });

  it('every failure is StoreOrdersUnavailable: another status, a malformed or extended answer, the network, the deadline', async () => {
    for (const status of [400, 401, 404, 503, 504, 302]) expect(await code(client(json({ orders: [] }, status)).client.recentOrders('4711'))).toBe(`http_${status}`);
    const invalid = [
      'not json', [], { orders: [ORDER], extra: 1 }, { orders: [{ ...ORDER, total: 1 }] }, { orders: Array(6).fill(ORDER) },
      { orders: [{ ...ORDER, products: Array(11).fill('x') }] }, { orders: [{ ...ORDER, state: { ...ORDER.state, kind: 'lost' } }] },
      { orders: [{ ...ORDER, purchasedAt: '03-12-2026' }] }, { orders: [{ ...ORDER, products: [''] }] }, 'x'.repeat(70_000),
    ];
    for (const body of invalid) expect(await code(client(json(body)).client.recentOrders('4711')), JSON.stringify(body).slice(0, 60)).toBe('invalid_response');
    expect(await code(client(() => Promise.reject(new TypeError('fetch failed'))).client.recentOrders('4711'))).toBe('unreachable');
    const hang = ({ signal }: { signal: AbortSignal }) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    expect(await code(client(hang, 200).client.recentOrders('4711'))).toBe('timeout');
  });
});

describe('composition (ADR-084): registered only where a profile grants it', () => {
  const grant = (base: ProductionProfile): ProductionProfile => ({
    ...base,
    domains: { ...base.domains, [STORE_ORDERS_DOMAIN]: { status: 'REAL', contractRef: STORE_ORDERS_CONTRACT_REF, note: 'fixture' } },
    capabilities: [...base.capabilities, { capabilityId: STORE_ORDERS_CAPABILITY_ID, domain: STORE_ORDERS_DOMAIN, effect: 'read' as const }],
  });
  const store = { verifiedAccountByTask: () => Promise.resolve(null) } as never;
  const logger = { info: () => undefined } as never;
  const storeOrders = { issuer: ISSUER, recentOrders: () => Promise.resolve([]) };

  it('a web profile that grants it composes it, bound REAL; one that does not, never', () => {
    const registry = new CapabilityRegistry();
    expect(composeStoreOrders(grant(SALES_WEB_PROFILE_V33), { store, logger, storeOrders }, registry)).toBe(true);
    expect(registry.list().map((c) => c.capabilityId)).toEqual([STORE_ORDERS_CAPABILITY_ID]);
    expect(() => assertProductionComposition(grant(SALES_WEB_PROFILE_V33), [{ domain: STORE_ORDERS_DOMAIN, bindingKind: 'real' }], [STORE_ORDERS_CAPABILITY_ID])).not.toThrow();
    const none = new CapabilityRegistry();
    expect(composeStoreOrders(SALES_WEB_PROFILE_V33, { store, logger, storeOrders }, none)).toBe(false);
    expect(none.list()).toEqual([]);
    expect(() => assertProductionComposition(SALES_WEB_PROFILE_V33, [], [STORE_ORDERS_CAPABILITY_ID])).toThrow(/unavailable_capability_registered/);
  });

  it('refuses outside the web chat, and without Customer Profile configured', () => {
    expect(() => composeStoreOrders(grant(SALES_PRODUCTION_PROFILE_V13), { store, logger, storeOrders }, new CapabilityRegistry())).toThrow(/outside the web chat/);
    expect(() => composeStoreOrders(grant(SALES_WEB_PROFILE_V33), { store, logger }, new CapabilityRegistry())).toThrow(/R4_CUSTOMER_PROFILE_BASE_URL/);
  });
});
