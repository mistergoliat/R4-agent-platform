import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createGatewayPlatform, type GatewayPlatform } from '@r4/channel-gateway';
import { cachedSkillSets, type SkillSetReader } from '@r4/context-compiler';
import { LOAD_SKILL_CAPABILITY_ID, skillInstructions, skillSetKind, systemClock } from '@r4/contracts';
import { FakeModelProvider, type ModelRequest } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresArtifacts, PostgresIncidents, PostgresInsights, PostgresObservationStore, PostgresProductionStore, type Pool } from '@r4/persistence-postgres';
import { loadProductionConfig } from '@r4/live-ops';
import { createWorkerPlatform, type WorkerPlatform } from '@r4/worker';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { signWebBody } from '@r4-adapters/web';
import { migrateSales } from '@r4-sales/agent';
import { SALES_F1_CANARY_LIMITS, composeSalesProductionWorker, composeSalesWebGateway, loadSalesWebAgentDefinition, loadSalesWebSkills, readArtifact, runProductionBootstrap, withSkills } from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/** ADR-085 end to end over PostgreSQL: web gateway → worker with sales-web@50, a fake model that keeps what it was sent. */
const SECRET = 'w'.repeat(40);
const KIND = skillSetKind('sales-web');
const REF = 's-skills-1';
const http = <T extends object>(port: T) => Object.assign(port, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const set = loadSalesWebSkills();
const textOf = (id: string) => set.skills.find((s) => s.id === id)!.text;

let db: TestDatabase;
let pool: Pool;
let gateway: GatewayPlatform;
let worker: WorkerPlatform;
let edge: Server;
let artifacts: PostgresArtifacts;
let sets: SkillSetReader;
let seq = 0;
const requests: ModelRequest[] = [];
const script: unknown[] = [];

/** What the agent's rules were in one model call: its instructions and the skills loaded after them. */
const rules = (r: ModelRequest) => {
  const [definition, ...skills] = r.context!.sections.agent;
  return { instructions: (definition!.content as { instructions: string }).instructions, version: definition!.provenance.recordVersion, skills: skills.map((s) => s.itemId), texts: skills.map((s) => (s.content as { instructions: string }).instructions) };
};
async function says(text: string, ...decisions: unknown[]): Promise<ReturnType<typeof rules>[]> {
  script.push(...decisions);
  const from = requests.length;
  const body = JSON.stringify({ events: [{ type: 'message', eventId: `evt-${REF}-${String((seq += 1))}`, accountRef: 'shop-test', conversationRef: REF, occurredAt: new Date().toISOString(), text }] });
  const ts = String(Date.now());
  const r = await gateway.app.inject({ method: 'POST', url: '/v1/channels/web/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-r4-web-timestamp': ts, 'x-r4-web-signature': signWebBody(SECRET, ts, body) } });
  expect(r.statusCode).toBe(200);
  for (let i = 0; i < 20 && (await worker.worker.runOnce()).kind !== 'idle'; i += 1);
  await gateway.delivery.tick();
  return requests.slice(from).map(rules);
}
const reply = { type: 'respond', content: 'Hola, te ayudo.' };
const sign = async (version: number) => {
  await artifacts.sign({ kind: KIND, version, signedBy: 'oidc:owner', note: null, correlationId: 'it' });
  await vi.waitFor(async () => expect((await sets.current('sales-web', new Date()))?.version).toBe(version));
};

beforeAll(async () => {
  edge = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: `edge-${String((seq += 1))}` })));
  });
  await new Promise<void>((resolve) => edge.listen(0, '127.0.0.1', resolve));
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  artifacts = new PostgresArtifacts(pool);
  sets = cachedSkillSets((name) => readArtifact(artifacts, skillSetKind(name), 'signed'), { info: () => undefined, warn: () => undefined }, 0);
  const env = {
    R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: 'sales-web@50', R4_PROD_ROLLOUT_PERCENT: '100', R4_PROD_IDENTITY_HASH_KEY: 'k'.repeat(40),
    R4_PROD_ALLOW_NETWORK: 'false', R4_PROD_HOLD_RECHECK_MS: '10', R4_DATABASE_URL: db.url,
    R4_WEB_ACCOUNT_REF: 'shop-test', R4_WEB_SHARED_SECRET: SECRET, R4_WEB_EDGE_URL: `http://127.0.0.1:${String((edge.address() as { port: number }).port)}`,
  };
  const lines: string[] = [];
  expect(await runProductionBootstrap(env, { out: (l) => lines.push(l), err: (l) => lines.push(l) }), lines.join('\n')).toBe(0);
  const production = loadProductionConfig(env);
  gateway = await createGatewayPlatform(
    { databaseUrl: db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', dbPoolMax: 4, gatewayId: 'web-gateway-085', dispatch: false, resumeAfterMs: 1000, workingSignal: false },
    composeSalesWebGateway({ pool, production, env }).bindings,
    { logger: createSilentLogger() },
  );
  const store = new PostgresProductionStore(pool);
  await store.setControl({ scope: 'global', autonomyEnabled: true, reason: 'test', changedBy: 'test', correlationId: 'test' });
  const model = new FakeModelProvider((request: ModelRequest) => {
    requests.push(request);
    return { type: 'structured', data: script.shift() ?? reply };
  });
  const composition = composeSalesProductionWorker({
    pool, store, production, modelProvider: model, logger: createSilentLogger(), skillSets: sets,
    catalog: http(new FixtureCatalog() as CatalogPort), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
    quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
    deskIngest: { url: 'http://127.0.0.1:9/desk', key: 'k'.repeat(40), fetch: () => Promise.resolve(new Response('{}', { status: 201 })) },
    taskObservations: new PostgresObservationStore(pool), storeKnowledge: () => Promise.resolve([]), storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
    replyNotices: { setNoticeAddress: () => Promise.resolve(true) },
    incoming: { master: { current: () => Promise.reject(new Error('unused')) }, presale: null, presaleStoreUrl: null } as never,
  });
  worker = await createWorkerPlatform(
    {
      databaseUrl: db.url, logLevel: 'silent', dbPoolMax: 3, workerId: 'web-worker-085', leaseDurationMs: 60_000, heartbeatIntervalMs: 10_000, pollIntervalMs: 20, maxRunRecoveries: 3, maxRunFailureRecoveries: 1,
      execution: { maxIterations: 10, maxModelCalls: 10, maxReadCapabilityCalls: 10, maxRunDurationMs: 60_000, modelCallTimeoutMs: 10_000, maxWriteActions: 5 },
      context: { budget: { mode: 'unbounded' } },
    },
    composition.bindings,
    { logger: createSilentLogger() },
  );
}, 120_000);

afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await gateway?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await db?.drop().catch(() => undefined);
  await new Promise((resolve) => edge?.close(resolve));
});

describe('ADR-085: sales-web@50 runs with the signed skills', () => {
  it('nothing signed: its own text; a signed version enters by itself, a skill loads when it is needed and stays, and signing an older version brings it back', async () => {
    const { version: first } = await artifacts.createVersion({ kind: KIND, content: set, createdBy: 'it', note: null });
    // Written but not signed: the agent keeps its definition's own rules, all of them.
    const [before] = await says('hola');
    expect(before).toEqual({ instructions: loadSalesWebAgentDefinition(50).instructions, version: '50', skills: [], texts: [] });

    await sign(first.version);
    const [short] = await says('¿tienen bancos planos?');
    expect(short).toEqual({ instructions: skillInstructions(set), version: '50+skills.v1', skills: [], texts: [] });

    // The agent asks for one: its rules are there in its next step, inside the same turn.
    const asked = await says('estoy viendo cómo entrenar', { type: 'read_capability', capabilityId: LOAD_SKILL_CAPABILITY_ID, arguments: { skill: 'gimnasio' } }, reply);
    expect(asked.map((r) => r.skills)).toEqual([[], ['skill:sales-web.gimnasio']]);
    expect(asked[1]!.texts).toEqual([textOf('gimnasio')]);

    // What the customer writes loads another before the first call of the turn; the one in use stays.
    const [quote] = await says('necesito una cotización');
    expect(quote!.skills).toEqual(['skill:sales-web.cotizacion', 'skill:sales-web.gimnasio']);
    expect((await pool.query("select distinct item_id from context_snapshot_items where item_id like 'skill:%' order by 1")).rows).toEqual([{ item_id: 'skill:sales-web.cotizacion' }, { item_id: 'skill:sales-web.gimnasio' }]);

    // What the console shows: in how many conversations each one was loaded.
    const insights = new PostgresInsights(pool, systemClock, new PostgresIncidents(pool, systemClock));
    expect(await insights.skillUsage('sales-web', 7)).toMatchObject({ tasks: 1, skills: { cotizacion: 1, gimnasio: 1 } });
    expect(await insights.skillUsage('other', 7)).toMatchObject({ tasks: 0, skills: {} });

    // A correction: one skill changes, the rest is the same version of the agent. Then back, by signing the older one.
    const fixed = withSkills(set, [{ ...set.skills.find((s) => s.id === 'cotizacion')!, text: 'Formal quote\n- Corrected.' }]);
    const { version: second } = await artifacts.createVersion({ kind: KIND, content: fixed, createdBy: 'it', note: null, baseVersion: first.version });
    await sign(second.version);
    const [corrected] = await says('¿y la cotización?');
    expect(corrected).toMatchObject({ version: '50+skills.v2', texts: ['Formal quote\n- Corrected.', textOf('gimnasio')] });
    await sign(first.version);
    const [back] = await says('gracias');
    expect(back).toMatchObject({ version: '50+skills.v1', texts: [textOf('cotizacion'), textOf('gimnasio')] });
  }, 120_000);
});
