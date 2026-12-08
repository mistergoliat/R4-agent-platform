import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayPlatform, type GatewayPlatform } from '@r4/channel-gateway';
import { FakeModelProvider } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresObservationStore, PostgresProductionStore, type Pool } from '@r4/persistence-postgres';
import { loadProductionConfig } from '@r4/live-ops';
import { createWorkerPlatform, type WorkerPlatform } from '@r4/worker';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { signWebBody } from '@r4-adapters/web';
import { configuredModelProvider, migrateSales } from '@r4-sales/agent';
import { SALES_F1_CANARY_LIMITS, composeSalesProductionWorker, composeSalesWebGateway, runProductionBootstrap } from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * (owner 2026-12-07) The after-sales split with the REAL model (R4_LIVE_SAC=1 and R4_MODEL_*): which topic and intent the
 * web agent records for assembly, spare parts, warranty, a fault, maintenance and a complaint, end to end (web gateway →
 * worker → edge, fixture owners, desk and notice address captured in memory). R4_LIVE_SAC_PROFILE picks the profile
 * (default sales-web@30; sales-web@29 is the baseline). Without R4_LIVE_SAC a fake model only checks the wiring.
 * Writes a report to R4_LIVE_SAC_REPORT.
 */
const LIVE = process.env.R4_LIVE_SAC === '1';
const RUNS = Number(process.env.R4_LIVE_SAC_RUNS ?? (LIVE ? 3 : 1));
const PROFILE = process.env.R4_LIVE_SAC_PROFILE ?? 'sales-web@30';
const SECRET = 'w'.repeat(40);
// Object.assign on the instance itself: the fixtures keep private fields, which a prototype wrapper would lose.
const http = <T extends object>(port: T) => Object.assign(port, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const SIGNED = { products: {}, view: {}, labels: {} };

type Step = { say: string; context?: unknown } | { rate: 'mal' | 'bien'; comment?: string };
interface Scenario { id: string; title: string; steps: Step[] }
const MAIL = { say: 'No tengo el número a mano. Mi correo es cliente.prueba@example.com' };
const SCENARIOS: Scenario[] = [
  { id: 'S1', title: 'armado de algo que compró (SAC: armado)', steps: [{ say: 'Hola, compré una máquina de poleas la semana pasada y me llegó en cajas. ¿Me la pueden armar?' }, MAIL] },
  { id: 'S2', title: 'cotizar un repuesto (SAC: mantencion)', steps: [{ say: 'Necesito cotizar un cable nuevo para mi máquina de poleas, se cortó el que tenía.' }, MAIL] },
  { id: 'S3', title: 'falla en garantía (Postventa: garantia)', steps: [{ say: 'Compré una trotadora hace un mes y dejó de encender. Está en garantía, ¿qué hago?' }, MAIL] },
  { id: 'S4', title: 'falla sin garantía (SAC: mantencion)', steps: [{ say: 'Tengo una bicicleta estática de hace como 4 años y ahora hace un ruido fuerte al pedalear. ¿La pueden reparar?' }, MAIL] },
  { id: 'S5', title: 'mantención (SAC: mantencion)', steps: [{ say: 'Quiero agendar una mantención para mi trotadora, ya tiene dos años de uso.' }, MAIL] },
  { id: 'S6', title: 'reclamo, sin cambio (Postventa: reclamo)', steps: [{ say: 'Mi pedido llegó con un disco quebrado y nadie me responde los correos.' }, MAIL] },
  { id: 'S7', title: 'pregunta de garantía antes de comprar (no es postventa)', steps: [{ say: '¿Qué garantía tienen las trotadoras que venden?' }] },
];

let db: TestDatabase;
let pool: Pool;
let gateway: GatewayPlatform;
let worker: WorkerPlatform;
let edge: Server;
const delivered: Array<{ conversationRef: string; text: string }> = [];
const desk: Array<Record<string, unknown>> = [];
const notices: Array<{ taskId: string; address: string }> = [];
const report: unknown[] = [];
let seq = 0;

const post = async (events: unknown[]) => {
  const body = JSON.stringify({ events });
  const ts = String(Date.now());
  const r = await gateway.app.inject({ method: 'POST', url: '/v1/channels/web/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-r4-web-timestamp': ts, 'x-r4-web-signature': signWebBody(SECRET, ts, body) } });
  expect(r.statusCode).toBe(200);
};
const drain = async () => {
  for (let i = 0; i < 60; i += 1) {
    const r = await worker.worker.runOnce();
    await gateway.delivery.tick();
    if (r.kind === 'idle') break;
  }
  await gateway.delivery.tick();
};

beforeAll(async () => {
  edge = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (req.url === '/r4/v1/working') return void res.writeHead(204).end();
      delivered.push({ conversationRef: String(body.conversationRef), text: String(body.text) });
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: `edge-${delivered.length}` }));
    });
  });
  await new Promise<void>((resolve) => edge.listen(0, '127.0.0.1', resolve));
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  const env = {
    R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: PROFILE, R4_PROD_ROLLOUT_PERCENT: '100', R4_PROD_IDENTITY_HASH_KEY: 'k'.repeat(40),
    R4_PROD_ALLOW_NETWORK: LIVE ? 'true' : 'false', R4_PROD_HOLD_RECHECK_MS: '10', R4_DATABASE_URL: db.url,
    R4_WEB_ACCOUNT_REF: 'shop-test', R4_WEB_SHARED_SECRET: SECRET, R4_WEB_EDGE_URL: `http://127.0.0.1:${(edge.address() as { port: number }).port}`,
  };
  const lines: string[] = [];
  expect(await runProductionBootstrap(env, { out: (l) => lines.push(l), err: (l) => lines.push(l) }), lines.join('\n')).toBe(0);
  const production = loadProductionConfig(env);
  gateway = await createGatewayPlatform(
    { databaseUrl: db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', dbPoolMax: 4, gatewayId: 'web-gateway-sac-live', dispatch: false, resumeAfterMs: 1000, workingSignal: false },
    composeSalesWebGateway({ pool, production, env }).bindings,
    { logger: createSilentLogger() },
  );
  await new PostgresProductionStore(pool).setControl({ scope: 'global', autonomyEnabled: true, reason: 'test', changedBy: 'test', correlationId: 'test' });
  const live = LIVE ? configuredModelProvider(process.env) : null;
  if (LIVE && !live) throw new Error('R4_LIVE_SAC=1 but no model configured (R4_MODEL_*)');
  const model = live?.provider ?? new FakeModelProvider(() => ({ type: 'structured', data: { type: 'respond', content: 'Hola, te ayudo.' } }));
  const composition = composeSalesProductionWorker({
    pool, store: new PostgresProductionStore(pool), production, modelProvider: model, logger: createSilentLogger(),
    catalog: http(new FixtureCatalog() as CatalogPort), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
    quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
    deskIngest: { url: 'http://127.0.0.1:9/desk', key: 'k'.repeat(40), fetch: (_u, init) => { desk.push(JSON.parse(init.body as string) as Record<string, unknown>); return Promise.resolve(new Response(JSON.stringify({ opportunityId: `opp_${desk.length}` }), { status: 200 })); } },
    taskObservations: new PostgresObservationStore(pool), storeKnowledge: () => Promise.resolve([]), storeGraph: { get: () => SIGNED },
    replyNotices: { setNoticeAddress: (taskId, address) => { notices.push({ taskId, address }); return Promise.resolve(true); } },
  });
  worker = await createWorkerPlatform(
    {
      databaseUrl: db.url, logLevel: 'silent', dbPoolMax: 3, workerId: 'web-worker-sac', leaseDurationMs: 120_000, heartbeatIntervalMs: 10_000, pollIntervalMs: 20, maxRunRecoveries: 3, maxRunFailureRecoveries: 1,
      execution: { maxIterations: 20, maxModelCalls: 20, maxReadCapabilityCalls: 20, maxRunDurationMs: 120_000, modelCallTimeoutMs: 60_000, maxWriteActions: 10 },
      context: { budget: { mode: 'unbounded' } },
    },
    composition.bindings,
    { logger: createSilentLogger() },
  );
}, 120_000);

afterAll(async () => {
  if (process.env.R4_LIVE_SAC_REPORT) writeFileSync(process.env.R4_LIVE_SAC_REPORT, JSON.stringify(report, null, 2));
  await worker?.close().catch(() => undefined);
  await gateway?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await db?.drop().catch(() => undefined);
  await new Promise((resolve) => edge?.close(resolve));
});

describe(`after-sales split ${PROFILE} (${LIVE ? 'REAL model' : 'fake model, wiring only'})`, () => {
  for (const s of SCENARIOS) for (let run = 1; run <= RUNS; run += 1) {
    it(`${s.id} #${run}: ${s.title}`, async () => {
      const ref = `s-${s.id.toLowerCase()}-${run}-${(seq += 1)}`;
      const transcript: unknown[] = [];
      for (const step of s.steps) {
        const [d0, k0, n0] = [delivered.length, desk.length, notices.length];
        if ('say' in step) await post([{ type: 'message', eventId: `evt-${ref}-${(seq += 1)}`, accountRef: 'shop-test', conversationRef: ref, occurredAt: new Date().toISOString(), text: step.say, ...(step.context ? { context: step.context } : {}) }]);
        else await post([{ type: 'feedback', eventId: `evt-${ref}-${(seq += 1)}`, accountRef: 'shop-test', conversationRef: ref, scope: 'conversation', value: step.rate, occurredAt: new Date().toISOString(), ...(step.comment ? { comment: step.comment } : {}) }]);
        await drain();
        transcript.push({ step, replies: delivered.slice(d0).filter((d) => d.conversationRef === ref).map((d) => d.text), desk: desk.slice(k0).map((b) => ({ trigger: b.trigger, classification: b.classification })), notices: notices.slice(n0).map((n) => n.address) });
      }
      report.push({ scenario: s.id, run, title: s.title, transcript });
    }, 600_000);
  }
});
