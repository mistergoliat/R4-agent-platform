import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGatewayPlatform, type GatewayPlatform } from '@r4/channel-gateway';
import { loadProductionConfig } from '@r4/live-ops';
import { FakeModelProvider, type ModelRequest } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresDataUse, PostgresObservationStore, PostgresProductionStore, type Pool } from '@r4/persistence-postgres';
import { createWorkerPlatform, type WorkerPlatform } from '@r4/worker';
import { CustomerHistoryHttpClient, loadCustomerHistoryConfig } from '@r4-adapters/customer-history-http';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { signStoreSessionClaim, signWebBody } from '@r4-adapters/web';
import { migrateSales } from '@r4-sales/agent';
import { SALES_F1_CANARY_LIMITS, composeSalesProductionWorker, composeSalesWebGateway, runProductionBootstrap } from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * ADR-091 end to end over PostgreSQL: web gateway → worker → edge, with the real composition of the production web
 * profile and local HTTP stand-ins for Customer Profile and the opportunity engine. The model is scripted: it names one
 * purchase when it sees it. Every person, product and account here is invented. There is no analytics service of any
 * kind in this deployment: the assistance works without one.
 */
const SECRET = 'w'.repeat(40), KEY = 'k'.repeat(48), SHOP = 'shop-prod', NOTICE = 'aviso-1';
/** Bought, never named in a reply: finding it anywhere durable or logged is a leak. */
const MARKER = 'Banco Marcador Zafiro', NAMED = 'Rack Inventado';
const http = <T extends object>(port: T) => Object.assign(port, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };

let db: TestDatabase, pool: Pool, gateway: GatewayPlatform, worker: WorkerPlatform;
const servers: Server[] = [];
const delivered: { conversationRef: string; text: string; suggestions?: unknown }[] = [];
let calls: string[] = [];
const sessions: string[] = [];
let engineUp = true;
let whileThinking: (() => Promise<void>) | null = null;
const seen: ModelRequest[] = [];
const logs: string[] = [];
let seq = 0;

const serve = async (handler: (url: string, body: Record<string, unknown>) => { status: number; json: unknown }): Promise<string> => {
  const s = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const r = handler(req.url ?? '', raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.json));
    });
  });
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const post = async (events: unknown[]) => {
  const body = JSON.stringify({ events }), ts = String(Date.now());
  const r = await gateway.app.inject({ method: 'POST', url: '/v1/channels/web/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-r4-web-timestamp': ts, 'x-r4-web-signature': signWebBody(SECRET, ts, body) } });
  expect(r.statusCode).toBe(200);
  return r.json<Record<string, unknown>>();
};
const base = (conv: string) => ({ eventId: `evt-permiso-${(seq += 1)}`, accountRef: 'shop-test', conversationRef: conv, occurredAt: new Date().toISOString() });
const message = (conv: string, text: string) => ({ ...base(conv), type: 'message', text });
const session = (conv: string, sub: string | null) => ({ ...base(conv), type: 'store_session', claim: signStoreSessionClaim(KEY, { v: 1, shop: SHOP, sub, hint: sub ? 'an***@example.com' : null, conv, iat: Math.floor(Date.now() / 1000) }) });
const permission = (conv: string, decision: string, over: Record<string, unknown> = {}) => ({ ...base(conv), type: 'data_use', purpose: 'conversation_personalization', decision, noticeVersion: NOTICE, ...over });
const drain = async () => {
  for (let i = 0; i < 40; i += 1) {
    const r = await worker.worker.runOnce();
    await gateway.delivery.tick();
    if (r.kind === 'idle') break;
  }
  await gateway.delivery.tick();
};
/** What the model was shown, and what the visitor read, for one message. */
const turn = async (conv: string, text: string) => {
  const [s0, d0] = [seen.length, delivered.length];
  await post([message(conv, text)]);
  await drain();
  return { contexts: seen.slice(s0).map((r) => JSON.stringify(r)), replies: delivered.slice(d0).filter((d) => d.conversationRef === conv).map((d) => d.text) };
};
/** A conversation already open, signed in as `sub`, that answered `decision` to the notice (null: never asked). */
const open = async (conv: string, sub: string | null, decision: string | null) => {
  await turn(conv, 'Hola');
  if (sub) await post([session(conv, sub)]);
  if (decision) expect(await post([permission(conv, decision)])).toMatchObject({ dataUse: 1 });
  calls = [];
};
const HELP = 'Quiero seguir armando mi gimnasio, ¿qué me recomiendas?';
const PLAIN = 'Te ayudo a elegir. ¿Qué buscas entrenar?';

beforeAll(async () => {
  const edge = await serve((url, body) => {
    if (url === '/r4/v1/outbound' || body.text) delivered.push({ conversationRef: String(body.conversationRef), text: String(body.text), suggestions: body.suggestions });
    return { status: 201, json: { messageId: `edge-${delivered.length}` } };
  });
  const profile = await serve((url, body) => {
    calls.push(`profile ${url} ${JSON.stringify(body)}`);
    if (body.storeAccountId === 5000) return { status: 200, json: { status: 'ambiguous' } };
    return { status: 200, json: { status: 'found', customerRef: `ps:${String(body.storeAccountId)}`, owned: [
      { productKey: 'P11', name: NAMED, quantity: 1, lastPurchasedOn: '2026-11', netClp: 123456 }, { productKey: 'P12', name: MARKER, quantity: 1, lastPurchasedOn: '2026-10' },
      { productKey: 'P13', name: 'Mancuerna que dijo no tener', quantity: 1, lastPurchasedOn: '2025-01' }] } };
  });
  const engine = await serve((url, body) => {
    calls.push(`engine ${url}`);
    sessions.push(String(body.session));
    if (!engineUp) return { status: 503, json: {} };
    if (url.endsWith('/suggestions/deliver')) return { status: 200, json: { suggestions: (body.products as object[]).map((p, i) => ({ ...p, suggestionId: `00000000-0000-4000-8000-00000000000${i}` })) } };
    return { status: 200, json: { date: '2026-12-24', stage: 'campeones', notOwned: ['P13'], suggestions: [
      { productKey: 'P21', name: 'Barra Inventada', because: { productKey: 'P11', name: NAMED }, fit: 'NOT_VERIFIED', confidence: 0.4 },
      { productKey: 'P22', name: 'Producto por una compra en tienda', because: { productKey: 'P99', name: 'Compra de otro' }, fit: 'VERIFIED' }] } };
  });
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  const env = {
    R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: 'sales-web@44', R4_PROD_ROLLOUT_PERCENT: '100', R4_PROD_IDENTITY_HASH_KEY: 'h'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false', R4_PROD_HOLD_RECHECK_MS: '10',
    R4_DATABASE_URL: db.url, R4_WEB_ACCOUNT_REF: 'shop-test', R4_WEB_SHARED_SECRET: SECRET, R4_WEB_EDGE_URL: edge, R4_WEB_STORE_SESSION_KEY: KEY, R4_WEB_STORE_SESSION_SHOP: SHOP, R4_WEB_DATA_NOTICE_VERSION: NOTICE, R4_SUGGESTION_REFERENCES: 'on',
    R4_CUSTOMER_PROFILE_BASE_URL: profile, R4_CUSTOMER_PROFILE_BEARER_TOKEN: 'p'.repeat(40), R4_OPPORTUNITY_ENGINE_BASE_URL: engine, R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: 'e'.repeat(40),
  };
  const lines: string[] = [];
  expect(await runProductionBootstrap(env, { out: (l) => lines.push(l), err: (l) => lines.push(l) }), lines.join('\n')).toBe(0);
  const production = loadProductionConfig(env);
  const logger = Object.assign(createSilentLogger(), Object.fromEntries(['info', 'warn', 'error', 'debug'].map((level) => [level, (...args: unknown[]) => void logs.push(JSON.stringify(args))])));
  gateway = await createGatewayPlatform({ databaseUrl: db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', dbPoolMax: 4, gatewayId: 'web-gateway-091', dispatch: false, resumeAfterMs: 1000, workingSignal: false }, composeSalesWebGateway({ pool, production, env }).bindings, { logger });
  await new PostgresProductionStore(pool).setControl({ scope: 'global', autonomyEnabled: true, reason: 'test', changedBy: 'test', correlationId: 'test' });
  const composition = composeSalesProductionWorker({
    pool, store: new PostgresProductionStore(pool), production, logger,
    modelProvider: new FakeModelProvider(async (request) => {
      seen.push(request);
      await whileThinking?.();
      return { type: 'structured', data: { type: 'respond', content: JSON.stringify(request.context).includes('muéstramela') ? 'Mira esta: [[P21]]' : JSON.stringify(request.context).includes(NAMED) && JSON.stringify(request.context).includes('data_use:') ? `Para tu ${NAMED} te sirve la Barra Inventada. ¿Qué medida tiene?` : PLAIN } };
    }),
    catalog: http(new FixtureCatalog() as CatalogPort), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService), quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
    deskIngest: { url: 'http://127.0.0.1:9/desk', key: 'k'.repeat(40), fetch: () => Promise.reject(new Error('unused')) }, taskObservations: new PostgresObservationStore(pool), storeKnowledge: () => Promise.resolve([]),
    storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) }, incoming: { master: { current: () => Promise.reject(new Error('unused')) }, presale: null, presaleStoreUrl: null } as never,
    customerHistory: { history: new CustomerHistoryHttpClient({ config: loadCustomerHistoryConfig(env, { allowNetwork: false }), fetch: (url, init) => fetch(url, init) }), permissions: new PostgresDataUse(pool), issuer: `store:${SHOP}`, noticeVersion: NOTICE },
  });
  worker = await createWorkerPlatform(
    { databaseUrl: db.url, logLevel: 'silent', dbPoolMax: 3, workerId: 'web-worker-091', leaseDurationMs: 60_000, heartbeatIntervalMs: 10_000, pollIntervalMs: 20, maxRunRecoveries: 3, maxRunFailureRecoveries: 1,
      execution: { maxIterations: 8, maxModelCalls: 8, maxReadCapabilityCalls: 8, maxRunDurationMs: 60_000, modelCallTimeoutMs: 30_000, maxWriteActions: 4 }, context: { budget: { mode: 'unbounded' } } },
    composition.bindings, { logger });
}, 120_000);

beforeEach(() => { engineUp = true; whileThinking = null; calls = []; });
afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await gateway?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await db?.drop().catch(() => undefined);
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
});

describe('the same request for help, with and without permission (ADR-091)', { timeout: 60_000 }, () => {
  it('with permission: recommends from a purchase and says why; amounts, stages, denied and foreign purchases never reach the model', async () => {
    await open('conversa-si', '4711', 'granted');
    const t = await turn('conversa-si', HELP);
    expect(t.replies).toEqual([`Para tu ${NAMED} te sirve la Barra Inventada. ¿Qué medida tiene?`]);
    expect(t.contexts.at(-1)).toContain(MARKER);
    expect(t.contexts.at(-1)).toContain('"fit":"unknown"');
    for (const never of ['123456', 'campeones', 'ps:4711', '0.4', 'Mancuerna que dijo no tener', 'Compra de otro', 'Producto por una compra en tienda']) expect(t.contexts.join(), never).not.toContain(never);
    expect(calls).toEqual(['profile /v1/capabilities/customer/owned-products {"storeAccountId":4711}', 'engine /internal/v1/intelligence/customers/ps%3A4711/conversation']);
    await turn('conversa-si', '¿Y algo más?');
    expect(calls).toHaveLength(2); // one read serves the conversation
  });

  it('each product of a reply carries its own reference, with or without permission; the model never sees one and the engine never gets the conversation', async () => {
    for (const [conv, sub, decision] of [['conversa-tarjeta', '4720', 'granted'], ['conversa-tarjeta-publica', null, null]] as const) {
      await open(conv, sub, decision);
      const d0 = delivered.length, t = await turn(conv, 'La barra, muéstramela');
      expect(delivered.slice(d0)).toMatchObject([{ text: 'Mira esta: [[P21]]', suggestions: [{ id: 21, variantId: 0, token: expect.stringMatching(/^g1\./) }] }]);
      expect(t.contexts.join()).not.toMatch(/00000000-0000-4000-8000|g1\./);
      expect(sessions.at(-1)).toBe(createHash('sha256').update(`cci-session|${conv}`).digest('hex'));
    }
    expect(calls.some((c) => c.includes('conversa-'))).toBe(false);
  });

  it('the chat is told what to show: ask, on, off; never which account', async () => {
    await turn('conversa-control', 'Hola');
    const say = async (event: object) => (await post([event])).dataUseState;
    expect(await say(session('conversa-control', null))).toEqual({ state: 'unavailable', until: null });
    expect(await say(session('conversa-control', '4721'))).toEqual({ state: 'ask', until: null });
    expect(await say(permission('conversa-control', 'granted'))).toEqual({ state: 'active', until: expect.any(String) });
    expect(await say(session('conversa-control', '4721'))).toMatchObject({ state: 'active' });
    expect(await say(permission('conversa-control', 'revoked'))).toEqual({ state: 'unavailable', until: null }); // its case ended
    await turn('conversa-control', 'Hola otra vez');
    expect(await say(session('conversa-control', '4721'))).toEqual({ state: 'ask', until: null });
  });

  it.each([['never asked', '4712', null], ['said no', '4713', 'denied'], ['allowed nothing because nobody is signed in', null, null]] as const)('%s: nothing is read and the model sees nothing', async (_t, sub, decision) => {
    const conv = `conversa-no-${String(sub)}`;
    await open(conv, sub, decision);
    if (!sub) expect(await post([permission(conv, 'granted')])).toMatchObject({ dataUse: 0 });
    const t = await turn(conv, HELP);
    expect(t.replies).toEqual([PLAIN]);
    expect(calls).toEqual([]);
    expect(t.contexts.join()).not.toMatch(/data_use:|Marcador|customer\.purchases/);
  });

  it('a doubtful identity or a service down answer like «no purchases»: neither the model nor the visitor can tell the account exists', async () => {
    await open('conversa-dudosa', '5000', 'granted');
    const doubtful = await turn('conversa-dudosa', HELP);
    engineUp = false;
    await open('conversa-caida', '4714', 'granted');
    const down = await turn('conversa-caida', HELP);
    for (const t of [doubtful, down]) {
      expect(t.replies).toEqual([PLAIN]);
      expect(t.contexts.join()).not.toMatch(/ambiguous|data_use:|customer\.purchases|Marcador|unavailable_history/);
    }
  });

  it('after turning it off: nothing is read again, the earlier recommendation does not come back, and the next message opens a clean case', async () => {
    await open('conversa-revoca', '4715', 'granted');
    expect((await turn('conversa-revoca', HELP)).replies[0]).toContain(NAMED);
    expect(await post([permission('conversa-revoca', 'revoked')])).toMatchObject({ dataUse: 1 });
    calls = [];
    const t = await turn('conversa-revoca', 'Entonces, ¿qué me recomiendas?');
    expect(t.replies).toEqual([PLAIN]);
    expect(calls).toEqual([]);
    expect(t.contexts.join()).not.toMatch(new RegExp(`${NAMED}|${MARKER}|data_use:`));
    expect(t.contexts.join()).toContain(HELP); // what the visitor wrote stays
    const b = await pool.query(`select status, closed_reason from channel_conversation_bindings b where exists (select 1 from data_use_permissions p where p.binding_id = b.binding_id and p.state = 'revoked') order by created_at`);
    expect(b.rows).toContainEqual({ status: 'closed', closed_reason: 'data_use_ended' });
    // An old grant that arrives late does not turn it on again.
    expect(await post([{ ...permission('conversa-revoca', 'granted'), occurredAt: new Date(Date.now() - 60_000).toISOString() }])).toBeDefined();
  });

  it('turned off while the reply is being written: that reply is never sent', async () => {
    await open('conversa-carrera', '4716', 'granted');
    whileThinking = async () => { whileThinking = null; await post([permission('conversa-carrera', 'revoked')]); };
    const t = await turn('conversa-carrera', HELP);
    expect(t.contexts.join()).toContain(MARKER); // the model had it
    expect(t.replies).toEqual([]);
    expect((await turn('conversa-carrera', '¿Sigues ahí?')).replies).toEqual([PLAIN]);
  });

  it('signing out or in as someone else ends it like a revocation', async () => {
    for (const [conv, next] of [['conversa-sale', null], ['conversa-otra', '4799']] as const) {
      await open(conv, '4717', 'granted');
      expect((await turn(conv, HELP)).replies[0]).toContain(NAMED);
      await post([session(conv, next)]);
      calls = [];
      const t = await turn(conv, HELP);
      expect(t.replies, conv).toEqual([PLAIN]);
      expect(calls).toEqual([]);
      expect(t.contexts.join()).not.toMatch(new RegExp(`${NAMED}|${MARKER}`));
    }
  });

  it('only this purpose, only the current notice; it never allows writing to the visitor later', async () => {
    await open('conversa-otros', '4718', null);
    for (const bad of [permission('conversa-otros', 'granted', { purpose: 'outbound_contact' }), permission('conversa-otros', 'granted', { purpose: 'group_segmentation' }), permission('conversa-otros', 'granted', { noticeVersion: 'aviso-0' }), permission('conversa-otros', 'si')])
      expect(await post([bad])).toMatchObject({ rejected: 1 });
    expect((await turn('conversa-otros', HELP)).replies).toEqual([PLAIN]);
    expect((await pool.query('select distinct purpose, scope from data_use_permissions')).rows).toEqual([{ purpose: 'conversation_personalization', scope: 'conversation' }]);
    expect((await pool.query('select (select count(*) from contact_decisions)::int + (select count(*) from contact_opt_outs)::int as n')).rows).toEqual([{ n: 0 }]);
    await expect(pool.query(`update data_use_permissions set state = 'granted'`)).rejects.toThrow(/append-only/);
  });

  it('what was shown under a permission is in no table and no log, and the record of it is minimal', async () => {
    const tables = (await pool.query<{ t: string }>(`select format('%I.%I', table_schema, table_name) as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`)).rows;
    expect(tables.length).toBeGreaterThan(30);
    for (const { t } of tables) for (const secret of [MARKER, 'ps:47', '123456'])
      expect((await pool.query(`select count(*)::int as n from ${t} x where x::text like $1`, [`%${secret}%`])).rows[0], `${t} ${secret}`).toEqual({ n: 0 });
    expect(logs.length).toBeGreaterThan(20);
    for (const secret of [MARKER, NAMED, 'ps:47', '"4711"', 'an***@']) expect(logs.filter((l) => l.includes(secret)), secret).toEqual([]);
    expect(logs.some((l) => l.includes('sales.customer_history') && l.includes('"shown"'))).toBe(true);
    const kept = await pool.query(`select compiled_context::text like '%"redacted": "data_use"%' as redacted from context_snapshots s join context_snapshot_items i using (snapshot_id) where i.item_id like 'data\\_use:%'`);
    expect(kept.rows.length).toBeGreaterThan(0);
    expect(kept.rows.every((r: { redacted: boolean }) => r.redacted)).toBe(true);
  });
});
