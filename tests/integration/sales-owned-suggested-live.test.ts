import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { PostgresObservationStore } from '@r4/persistence-postgres';
import { loadProductionConfig } from '@r4/live-ops';
import { createWorkerPlatform, type WorkerPlatform } from '@r4/worker';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import { HttpCatalogAdapter, loadCatalogHttpConfig, type CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { CustomerHistoryHttpClient, loadCustomerHistoryConfig } from '@r4-adapters/customer-history-http';
import { OWNED_AND_SUGGESTED_CAPABILITY_ID, configuredModelProvider, ownedAndSuggestedOutput } from '@r4-sales/agent';
import { SALES_F1_CANARY_LIMITS, composeSalesProductionWorker } from '@r4-sales/agent/production';
import { LiveOpsTestbed } from '../support/live-ops.js';
import { FAKE_BUYER, FAKE_STRANGER, OWNED_SUGGESTED_SCENARIOS, conversationOf, fakeHistoryServices } from '../support/owned-suggested-eval.js';

/**
 * (ADR-083) customer.owned_and_suggested@1 on sales-production@33, end to end on the WhatsApp lane: signed webhook →
 * gateway → the lane worker (production composition, definition v33) → outbound, over a disposable database. The
 * `owned-and-suggested-l3` gate of @33.
 *
 *   R4_LIVE_OWNED=1   the REAL model against the REAL Customer Profile, opportunity engine and Catalog V2 (reads only:
 *                     Shipping, Quote and the desk stay local stand-ins, WhatsApp is the local fake provider).
 *   (absent)          a scripted model, a fake Customer Profile and a fake opportunity engine: the wiring and the checks.
 *
 * Live configuration (environment only; nothing of it is written in this file):
 *   R4_LIVE_OWNED_PHONE                 the WhatsApp number of a customer with purchases, +56 and 9 digits
 *   R4_LIVE_OWNED_NO_HISTORY_PHONE      optional: a number without purchases (default: an invented one)
 *   R4_LIVE_OWNED_REPORT                optional: a file for the checks and Pesín's replies (keep it out of the repository)
 *   R4_MODEL_*                          the model, as the lane worker has it
 *   R4_CUSTOMER_PROFILE_BASE_URL, R4_CUSTOMER_PROFILE_BEARER_TOKEN, R4_OPPORTUNITY_ENGINE_BASE_URL,
 *   R4_OPPORTUNITY_ENGINE_BEARER_TOKEN  both services (optional: R4_CUSTOMER_OWNED_TIMEOUT_MS, R4_OPPORTUNITY_ENGINE_TIMEOUT_MS)
 *   R4_CATALOG_V2_BASE_URL, R4_CATALOG_V2_API_KEY, R4_CATALOG_V2_TIMEOUT_MS, R4_CATALOG_V2_DISCOVER_API_KEY
 *   R4_TEST_DATABASE_URL                the admin URL of a disposable PostgreSQL (default: the local test database)
 *
 *   R4_LIVE_OWNED=1 R4_LIVE_OWNED_PHONE=+569XXXXXXXX npx vitest run --project integration tests/integration/sales-owned-suggested-live.test.ts
 *
 * One test per scenario (tests/support/owned-suggested-eval.ts): it passes only when every deterministic check of the
 * scenario passes, and prints them as PASS or FAIL. The checks do not judge tone, so a person still reads the replies.
 */
const LIVE = process.env.R4_LIVE_OWNED === '1';
const PROFILE = 'sales-production@33';

function waId(value: string | undefined, name: string): string {
  const digits = (value ?? '').replace(/[\s+]/g, '');
  if (!/^56\d{9}$/.test(digits)) throw new Error(`R4_LIVE_OWNED=1 needs ${name} as +56 and 9 digits`);
  return digits;
}
const NUMBERS = {
  buyer: LIVE ? waId(process.env.R4_LIVE_OWNED_PHONE, 'R4_LIVE_OWNED_PHONE') : FAKE_BUYER,
  stranger: LIVE && process.env.R4_LIVE_OWNED_NO_HISTORY_PHONE ? waId(process.env.R4_LIVE_OWNED_NO_HISTORY_PHONE, 'R4_LIVE_OWNED_NO_HISTORY_PHONE') : FAKE_STRANGER,
};

// Object.assign on the instance itself: the fixtures keep private fields, which a prototype wrapper would lose.
const http = <T extends object>(port: T) => Object.assign(port, { bindingKind: 'http' });
const noDiscover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };

function customerHistory(): CustomerHistoryHttpClient {
  if (!LIVE) {
    const local = { R4_CUSTOMER_PROFILE_BASE_URL: 'http://127.0.0.1:9', R4_CUSTOMER_PROFILE_BEARER_TOKEN: 't'.repeat(40), R4_OPPORTUNITY_ENGINE_BASE_URL: 'http://127.0.0.1:9', R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: 't'.repeat(40) };
    return new CustomerHistoryHttpClient({ config: loadCustomerHistoryConfig(local, { allowNetwork: false }), fetch: fakeHistoryServices });
  }
  const config = loadCustomerHistoryConfig(process.env, { allowNetwork: true });
  if (!config.profile || !config.opportunities) throw new Error('R4_LIVE_OWNED=1 needs R4_CUSTOMER_PROFILE_BASE_URL/_BEARER_TOKEN and R4_OPPORTUNITY_ENGINE_BASE_URL/_BEARER_TOKEN');
  return new CustomerHistoryHttpClient({ config, fetch: (url, init) => fetch(url, init) });
}

/** The lane worker of @33 as a deployment composes it, with the owners of this evaluation. */
async function laneWorker(b: LiveOpsTestbed): Promise<WorkerPlatform> {
  const live = LIVE ? configuredModelProvider(process.env) : null;
  if (LIVE && !live) throw new Error('R4_LIVE_OWNED=1 but no model configured (R4_MODEL_*)');
  const realCatalog = LIVE
    ? new HttpCatalogAdapter({ config: loadCatalogHttpConfig(process.env, { allowNetwork: true, source: 'v2' }), fetch: async (url, init) => { const r = await fetch(url, init); return { status: r.status, text: () => r.text() }; } })
    : null;
  const composition = composeSalesProductionWorker({
    pool: b.pool, store: b.store, production: loadProductionConfig({ ...b.env, R4_PROD_POLICY_PROFILE: PROFILE }), modelProvider: live?.provider ?? b.model, logger: createSilentLogger(),
    ...(realCatalog ? { catalog: realCatalog, catalogDiscover: realCatalog } : { catalog: http(new FixtureCatalog() as CatalogPort), catalogDiscover: noDiscover }),
    shipping: http(new FixtureShipping() as ShippingService), quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
    deskIngest: { url: 'http://127.0.0.1:9/desk', key: 'k'.repeat(40), fetch: () => Promise.resolve(new Response(JSON.stringify({ opportunityId: 'opp_1' }), { status: 200 })) },
    taskObservations: new PostgresObservationStore(b.pool), storeKnowledge: () => Promise.resolve([]), storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
    customerHistory: customerHistory(),
  });
  return createWorkerPlatform(
    {
      databaseUrl: b.db.url, logLevel: 'silent', dbPoolMax: 3, workerId: 'owned-lane-worker', leaseDurationMs: 120_000, heartbeatIntervalMs: 10_000, pollIntervalMs: 20, maxRunRecoveries: 3, maxRunFailureRecoveries: 1,
      execution: { maxIterations: 20, maxModelCalls: 20, maxReadCapabilityCalls: 20, maxRunDurationMs: 120_000, modelCallTimeoutMs: 60_000, maxWriteActions: 10 },
      context: { budget: { mode: 'unbounded' } },
    },
    composition.bindings,
    { logger: createSilentLogger() },
  );
}

let bed: LiveOpsTestbed | null = null;
let worker: WorkerPlatform | null = null;
const report: unknown[] = [];

afterEach(async () => {
  await worker?.close().catch(() => undefined);
  worker = null;
  await bed?.close();
  bed = null;
});
afterAll(() => {
  if (process.env.R4_LIVE_OWNED_REPORT) writeFileSync(process.env.R4_LIVE_OWNED_REPORT, JSON.stringify(report, null, 2));
});

describe(`customer.owned_and_suggested on ${PROFILE} (${LIVE ? 'REAL model and services' : 'scripted model, fake services: wiring only'})`, () => {
  it.each(OWNED_SUGGESTED_SCENARIOS)('$id: $title', async (s) => {
    const from = NUMBERS[s.from];
    const b = (bed = await LiveOpsTestbed.start({ allowlist: [from], lane: [from], laneProfile: PROFILE, autonomy: true }));
    const w = (worker = await laneWorker(b));
    for (const [i, turn] of s.turns.entries()) {
      if (!LIVE) b.next(...turn.script.map((data) => ({ type: 'structured' as const, data })));
      expect((await b.customer(from, `wamid.${s.id}.${i}`, turn.say)).status).toBe(200);
      await b.runWorker(w, 60);
      await b.deliver();
      await b.deliver();
    }
    const taskId = await b.taskOf(from);
    expect(await b.rows('select agent_version from agent_tasks where task_id = $1', [taskId])).toEqual([{ agent_version: 33 }]);
    const reads = (await new PostgresObservationStore(b.pool).listByTask(taskId)).filter((o) => o.source.kind === 'capability').map((o) => ({ capabilityId: o.source.capabilityId, payload: o.payload }));
    // What the model was given never carries more than the contract's allowlist (whatever the services answered).
    for (const r of reads.filter((x) => x.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID)) expect(ownedAndSuggestedOutput.safeParse(r.payload).success).toBe(true);
    const conversation = conversationOf(from, b.provider.sends.filter((m) => m.to === from).map((m) => m.text), reads);
    const checks = s.checks(conversation);
    const failed = checks.filter((c) => !c.pass);
    const result = failed.length === 0 ? 'PASS' : 'FAIL';
    process.stdout.write(`\n${result} ${s.id} ${s.title}\n${checks.map((c) => `  ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('\n')}\n`);
    report.push({ scenario: s.id, title: s.title, result, checks, replies: conversation.replies, history: conversation.history?.history ?? 'not read', reads: reads.map((r) => r.capabilityId) });
    expect(failed.map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`)).toEqual([]);
  }, LIVE ? 600_000 : 120_000);
});
