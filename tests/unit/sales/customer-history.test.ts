import { describe, expect, it } from 'vitest';
import { dataUseState, decideDataUse, type DataUseFacts } from '@r4/live-ops';
import { CustomerHistoryHttpClient, loadCustomerHistoryConfig } from '@r4-adapters/customer-history-http';
import { WebInboundAdapter, WebOutboundAdapter, citedProducts, loadWebChannelConfig } from '@r4-adapters/web';

const NOW = new Date('2026-12-24T12:00:00Z'), at = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();
const facts = (over: { open?: boolean; account?: Partial<NonNullable<DataUseFacts['account']>> | null; latest?: Partial<NonNullable<DataUseFacts['latest']>> | null } = {}): DataUseFacts => ({
  channel: 'web', conversationRef: 'conversa-1', open: over.open ?? true,
  account: over.account === null ? null : { issuer: 'store:s', ref: '1', hint: 'a***@x.cl', until: at(5), ...over.account },
  latest: over.latest === null ? null : { permissionId: 'p1', state: 'granted', identityIssuer: 'store:s', noticeVersion: 'n1', validUntil: at(60), ...over.latest },
});

describe('decideDataUse (ADR-091): anything missing, old or unclear refuses', () => {
  it('allows only a current grant, under the notice in force, of an account verified now', () => expect(decideDataUse(facts(), NOW, 'n1')).toMatchObject({ allowed: true, permissionId: 'p1' }));
  it.each([
    ['no conversation', null, 'no_conversation'], ['closed', facts({ open: false }), 'no_conversation'], ['never asked', facts({ latest: null }), 'not_asked'],
    ['denied', facts({ latest: { state: 'denied', validUntil: null } }), 'denied'], ['revoked', facts({ latest: { state: 'revoked', validUntil: null } }), 'revoked'],
    ['expired', facts({ latest: { validUntil: at(0) } }), 'expired'], ['no end', facts({ latest: { validUntil: null } }), 'expired'], ['unreadable end', facts({ latest: { validUntil: 'mañana' } }), 'expired'],
    ['another notice', facts({ latest: { noticeVersion: 'n0' } }), 'notice_changed'], ['signed out', facts({ account: null }), 'no_identity'],
    ['old proof', facts({ account: { until: at(-1) } }), 'no_identity'], ['another issuer', facts({ account: { issuer: 'store:otra' } }), 'no_identity'],
  ] as const)('%s → %s', (_name, f, reason) => expect(decideDataUse(f, NOW, 'n1')).toEqual({ allowed: false, reason }));
});

const env = { R4_CUSTOMER_PROFILE_BASE_URL: 'http://127.0.0.1:1', R4_CUSTOMER_PROFILE_BEARER_TOKEN: 'p'.repeat(40), R4_OPPORTUNITY_ENGINE_BASE_URL: 'http://127.0.0.1:2', R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: 'e'.repeat(40) };
const client = (profile: unknown, engine: unknown, status = 200) => new CustomerHistoryHttpClient({
  config: loadCustomerHistoryConfig(env, { allowNetwork: false }),
  fetch: (url) => { const body = url.includes(':1/') ? profile : engine; return body instanceof Error ? Promise.reject(body) : Promise.resolve({ status, text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)) }); },
});
const owned = [{ productKey: 'P1', name: ' Rack \n A ', lastPurchasedOn: '2026-11', netClp: 9 }, { productKey: 'P2', name: 'Banco', lastPurchasedOn: '2026-10' }, { productKey: 'P 3', name: 'Mala clave', lastPurchasedOn: '2026-10' }, { productKey: 'P4', name: null, lastPurchasedOn: '2026-10' }];
const found = { status: 'found', customerRef: 'ps:1', owned };

describe('the purchases reader', () => {
  it('rebuilds by allowlist, drops what the customer denied and explains only with this account’s purchases', async () => {
    expect(await client(found, { notOwned: ['P2'], suggestions: [
      { productKey: 'P9', name: 'Barra', because: { productKey: 'P1' }, fit: 'VERIFIED', confidence: 1 }, { productKey: 'P8', name: 'Disco', because: { productKey: 'P1' }, fit: 'otra' }, { productKey: 'P6', name: 'Colchoneta', because: { productKey: 'P1' }, fit: 'NOT_NEEDED' },
      { productKey: 'P7', name: 'Por lo que negó', because: { productKey: 'P2' } }, { productKey: 'P1', name: 'Ya comprado', because: { productKey: 'P1' } }] }).ofStoreAccount('1', 'conversa-1')).toEqual({
      status: 'found', purchases: [{ productKey: 'P1', name: 'Rack A', lastPurchasedOn: '2026-11' }],
      suggestions: [{ productKey: 'P9', name: 'Barra', boughtWith: 'Rack A', fit: 'reviewed' }, { productKey: 'P8', name: 'Disco', boughtWith: 'Rack A', fit: 'unknown' }, { productKey: 'P6', name: 'Colchoneta', boughtWith: 'Rack A', fit: 'not_needed' }],
    });
  });
  it('both answers or nothing; a failure is an outcome, never an exception', async () => {
    const ok = { notOwned: [], suggestions: [] };
    expect(await client(found, new Error('down')).ofStoreAccount('1', 'conversa-1')).toEqual({ status: 'unavailable', reason: 'engine_unreachable' });
    expect(await client(found, { suggestions: [] }).ofStoreAccount('1', 'conversa-1')).toMatchObject({ status: 'unavailable' });
    expect(await client('<html>', ok).ofStoreAccount('1', 'conversa-1')).toEqual({ status: 'unavailable', reason: 'profile_invalid_response' });
    expect(await client(found, ok, 302).ofStoreAccount('1', 'conversa-1')).toEqual({ status: 'unavailable', reason: 'profile_http_302' });
    expect(await client({ ...found, customerRef: '../otra' }, ok).ofStoreAccount('1', 'conversa-1')).toMatchObject({ status: 'unavailable' });
    expect(await client({ status: 'ambiguous' }, ok).ofStoreAccount('1', 'conversa-1')).toEqual({ status: 'ambiguous' });
    expect(await client(found, ok).ofStoreAccount('1 or 1=1', 'conversa-1')).toEqual({ status: 'not_found' });
  });
  it('a missing or unsafe configuration refuses', () => {
    for (const bad of [{ R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: undefined }, { R4_CUSTOMER_PROFILE_BASE_URL: 'https://otra.example' }, { R4_CUSTOMER_PROFILE_BASE_URL: 'http://u:p@127.0.0.1' }, { R4_CUSTOMER_PROFILE_BEARER_TOKEN: 'corto' }])
      expect(() => loadCustomerHistoryConfig({ ...env, ...bad }, { allowNetwork: false })).toThrow();
  });
});

describe('what the control may show (dataUseState)', () => {
  it.each([
    ['nobody signed in', facts({ account: null, latest: null }), 'unavailable'], ['closed', facts({ open: false }), 'unavailable'], ['never asked', facts({ latest: null }), 'ask'],
    ['said no', facts({ latest: { state: 'denied', validUntil: null } }), 'declined'], ['turned off', facts({ latest: { state: 'revoked', validUntil: null } }), 'declined'], ['on', facts(), 'active'],
    ['on, proof to be renewed', facts({ account: { until: at(-1) } }), 'active'], ['expired', facts({ latest: { validUntil: at(0) } }), 'ask'], ['another notice', facts({ latest: { noticeVersion: 'n0' } }), 'ask'], ['no conversation', null, 'unavailable'],
  ] as const)('%s → %s', (_name, f, state) => expect(dataUseState(f, NOW, 'n1').state).toBe(state));
});

describe('the reference of each suggestion', () => {
  const env2 = { R4_WEB_ACCOUNT_REF: 'shop', R4_WEB_SHARED_SECRET: 's'.repeat(40), R4_WEB_EDGE_URL: 'http://127.0.0.1:3', R4_WEB_STORE_SESSION_KEY: 'k'.repeat(40), R4_WEB_STORE_SESSION_SHOP: 'shop' };
  const send = async (text: string, references: ConstructorParameters<typeof WebOutboundAdapter>[1] extends infer O ? NonNullable<O> extends { references?: infer R } ? R : never : never, origin: 'agent' | 'operator' = 'agent') => {
    let body: Record<string, unknown> = {};
    const adapter = new WebOutboundAdapter(loadWebChannelConfig(env2, { allowNetwork: false }), { references, fetch: (_url, init) => { body = JSON.parse(init.body) as Record<string, unknown>; return Promise.resolve({ status: 201, text: () => Promise.resolve('{"messageId":"m1"}') }); } });
    const r = await adapter.submit({ outboundId: 'o1', idempotencyKey: 'i1', accountRef: 'shop', recipientRef: 'conversa-1', text, attempt: 1, origin }, { timeoutMs: 1000 });
    return { outcome: r.outcome, body };
  };
  const all = (_c: string, products: readonly { productKey: string; variantId: number }[]) => Promise.resolve(products.map((p) => ({ ...p, suggestionId: '00000000-0000-4000-8000-000000000001' })));
  it('reads the cards of a text once each, in order', () => expect(citedProducts('a [[P5 x2]] b [[P7-V3]] c [[P5]] [[opciones: P9]]')).toEqual([{ productKey: 'P5', variantId: 0 }, { productKey: 'P7', variantId: 3 }]));
  it('travels signed next to the text, which never carries it', async () => {
    const { body } = await send('Mira [[P5]]', all);
    expect(body.text).toBe('Mira [[P5]]');
    const [s] = body.suggestions as { id: number; variantId: number; token: string }[];
    expect(s).toMatchObject({ id: 5, variantId: 0 });
    expect(JSON.parse(Buffer.from(s!.token.split('.')[1]!, 'base64url').toString('utf8'))).toMatchObject({ r: '00000000-0000-4000-8000-000000000001', p: 5, a: 0, c: 'conversa-1' });
  });
  it.each([['the engine is down', () => Promise.resolve(null)], ['it throws', () => Promise.reject(new Error('down'))]] as const)('%s: the reply goes anyway, without references', async (_n, references) => expect(await send('Mira [[P5]]', references)).toMatchObject({ outcome: 'accepted', body: { text: 'Mira [[P5]]' } }));
  it('what a person of the team recommends is theirs', async () => expect((await send('Mira [[P5]]', all, 'operator')).body.suggestions).toBeUndefined());
});

describe('the chat’s control', () => {
  const web = (notice?: string) => new WebInboundAdapter(loadWebChannelConfig({ R4_WEB_ACCOUNT_REF: 'shop', R4_WEB_SHARED_SECRET: 's'.repeat(40), R4_WEB_EDGE_URL: 'http://127.0.0.1:3', R4_WEB_STORE_SESSION_KEY: 'k'.repeat(40), R4_WEB_STORE_SESSION_SHOP: 'shop', ...(notice ? { R4_WEB_DATA_NOTICE_VERSION: notice } : {}) }, { allowNetwork: false }));
  const event = (over: object) => JSON.stringify({ events: [{ type: 'data_use', accountRef: 'shop', eventId: 'evt-000001', conversationRef: 'conversa-1', occurredAt: at(0), purpose: 'conversation_personalization', decision: 'granted', noticeVersion: 'n1', ...over }] });
  it('without a notice nobody can allow, but anybody can refuse or revoke', () => {
    expect(web().parse(event({}))).toMatchObject({ rejected: [{ reason: 'notice_not_current' }] });
    expect(web().parse(event({ decision: 'revoked', noticeVersion: undefined })).dataUse).toMatchObject([{ decision: 'revoked', noticeVersion: null }]);
    expect(web('n1').parse(event({})).dataUse).toMatchObject([{ decision: 'granted', noticeVersion: 'n1' }]);
  });
  it('a sentence in the chat is never a permission', () => {
    const parsed = web('n1').parse(JSON.stringify({ events: [{ type: 'message', accountRef: 'shop', eventId: 'evt-000002', conversationRef: 'conversa-1', occurredAt: at(0), text: 'Sí, autorizo que usen mis compras' }] }));
    expect(parsed.inbound).toHaveLength(1);
    expect(parsed.dataUse).toBeUndefined();
  });
});
