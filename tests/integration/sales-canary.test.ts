import { chmodSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping } from '@r4-adapters/domains';
import { FakeModelProvider, type FakeModelScript, type FakeModelStep, type ModelRequest } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresExecutionStore, PostgresProductionStore, migrate, type Pool } from '@r4/persistence-postgres';
import { ExecutionRuntime, TemporalRuntime } from '@r4/task-runtime';
import { systemClock, uuidV7Generator, type TrustedHumanContext } from '@r4/contracts';
import { CAPABILITY_IDS, ContextView, add, read, respond, update, type ScriptedStep } from '@r4-sales/agent';
import { runProductionControl } from '@r4-sales/agent/production';
import {
  CanaryAdmission,
  SYNTHETIC_CHANNEL,
  assertIsolatedCanaryDatabase,
  canaryStatus,
  initCanary,
  loadCanaryEnvironment,
  openCanaryApprovals,
  readCanaryDatabase,
  sendSynthetic,
  startCanaryRuntime,
  syntheticConversationKey,
  type CanaryEnvironment,
  type CanaryRuntime,
} from '@r4-sales/agent/canary';
import { runCanary } from '../../agents/sales/src/cli/canary/command.js';
import { createPlatform } from '@r4/api';
import { createOidcHumanContext, NonceLedger, OidcVerifier, OperatorRegistry, loadOperatorAuthConfig } from '../../agents/sales/src/operator-auth/index.js';
import { createTestDatabase, openPool, type TestDatabase } from '../support/database.js';
import { FakeOidcProvider, freePort } from '../support/oidc-provider.js';
import { LiveOpsTestbed, say } from '../support/live-ops.js';

/**
 * R4-J3D-R: the isolated Sales canary and the read-only approval inspection.
 *
 * "production" here is a LiveOpsTestbed database (gateway + worker of a
 * production composition, a WhatsApp conversation with a runnable task);
 * the canary runs sales-production@4 on its own marked database with a
 * scripted stand-in model and fixture owners bound as HTTP-kind ports.
 * Every scenario asserts the production database is untouched.
 *
 * The approval decision itself is made ONLY by a test-only operator
 * context, through `TemporalRuntime.respondHuman` (as every other
 * integration test of approvals does) — never by the canary or control
 * CLIs, which refuse it.
 */
const logger = createSilentLogger();
const IDENTITY_KEY = 'r4-test-canary-identity-key-0123456789abcdef';
const TEST_ONLY_OPERATOR: TrustedHumanContext = { humanRef: 'test-only-operator', scopes: ['approval.decide'], correlationId: 'sales-canary-test' };

let production: LiveOpsTestbed;
let canaryDb: TestDatabase;
let captureDir: string;

/** A fixture owner presented as the HTTP-kind binding @4 requires (methods stay bound to the fixture: private state intact). */
const http = <T extends object>(port: T): T & { bindingKind: string } =>
  new Proxy(port, { get: (target, key) => (key === 'bindingKind' ? 'http' : typeof Reflect.get(target, key) === 'function' ? (Reflect.get(target, key) as (...a: unknown[]) => unknown).bind(target) : Reflect.get(target, key)) }) as T & { bindingKind: string };

function canaryEnv(db: TestDatabase, allowlist: readonly string[] = [], extra: Record<string, string> = {}): Record<string, string> {
  const base = {
    R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: 'sales-production@4', R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: IDENTITY_KEY,
    R4_PROD_ALLOW_NETWORK: 'false', R4_PROD_HOLD_RECHECK_MS: '10', R4_CANARY_DATABASE_URL: db.url, R4_LOG_LEVEL: 'silent',
  };
  const keys = allowlist.map((c) => syntheticConversationKey(loadCanaryEnvironment(base), c));
  return { ...base, R4_PROD_ROLLOUT_ALLOWLIST: keys.join(','), ...extra };
}

/** Durable state of a database that the canary must never change (counts + migration ledger + marker). */
async function fingerprintOf(pool: Pool): Promise<unknown> {
  const q = async (sql: string): Promise<unknown[]> => (await pool.query(sql)).rows as unknown[];
  return {
    marker: (await readCanaryDatabase(pool)).canaryId,
    migrations: await q('select id, checksum from r4_schema_migrations order by id'),
    tasks: await q('select task_id, status, updated_at from agent_tasks order by task_id'),
    runs: await q('select run_id, status from agent_runs order by run_id'),
    bindings: await q('select binding_id, channel, status from channel_conversation_bindings order by binding_id'),
    inbound: await q('select inbound_id, status from inbound_events order by inbound_id'),
    outbound: await q('select outbound_id, status from outbound_messages order by outbound_id'),
    controls: await q('select scope, autonomy_enabled, version from autonomy_controls order by scope'),
  };
}

function owners() {
  const catalog = new FixtureCatalog();
  const shipping = new FixtureShipping();
  const quotes = new FixtureQuoteV2Service();
  return { catalog, shipping, quotes, bindings: { catalog: http(catalog), shipping: http(shipping), quotes: http(quotes) } };
}

/**
 * The scripted stand-in model, routed per task: the canary database is shared by the scenarios, so a
 * runtime may claim tasks of earlier scenarios first. Unrouted tasks just wait for the customer.
 */
type RawStep = (request: ModelRequest) => FakeModelStep;
const RAW = new WeakSet<object>();
const raw = (fn: RawStep): RawStep => {
  RAW.add(fn);
  return fn;
};
type Step = ScriptedStep | RawStep;
class Router {
  readonly #routes = new Map<string, { steps: readonly Step[]; next: number }>();
  readonly script: FakeModelScript = (request) => {
    const taskId = (request.context!.sections.task.find((i) => i.kind === 'task')!.content as { taskId: string }).taskId;
    const route = this.#routes.get(taskId);
    if (!route) return { type: 'structured', data: { type: 'wait', condition: { kind: 'WAIT_FOR_INPUT' }, reason: 'not part of this scenario' } };
    const step = route.steps[route.next++];
    if (!step) return { type: 'provider_error', message: `no scripted step ${route.next} for this task` };
    return RAW.has(step) ? (step as RawStep)(request) : { type: 'structured', data: (step as ScriptedStep)(new ContextView(request)) };
  };

  route(taskId: string, steps: readonly Step[]): string {
    this.#routes.set(taskId, { steps, next: 0 });
    return taskId;
  }
}

const workerConfig = (db: TestDatabase, workerId: string) => ({
  databaseUrl: db.url, logLevel: 'silent' as const, dbPoolMax: 3, workerId, leaseDurationMs: 60_000, heartbeatIntervalMs: 10_000, pollIntervalMs: 20, maxRunRecoveries: 3, maxRunFailureRecoveries: 1,
  execution: { maxIterations: 20, maxModelCalls: 20, maxReadCapabilityCalls: 20, maxRunDurationMs: 60_000, modelCallTimeoutMs: 10_000, maxWriteActions: 50 },
  context: { budget: { mode: 'unbounded' as const } },
});

async function canaryRuntime(canary: CanaryEnvironment, db: TestDatabase, router: Router, owned = owners(), workerId = 'sales-canary:test:1'): Promise<{ runtime: CanaryRuntime; owned: ReturnType<typeof owners> }> {
  const runtime = await startCanaryRuntime(canary, {
    modelProvider: new FakeModelProvider(router.script), ...owned.bindings, worker: workerConfig(db, workerId), scheduler: null, captureFile: join(captureDir, `${workerId.replace(/[^a-z0-9]/gi, '_')}.jsonl`), logger, isolationCheckMs: 50,
  });
  return { runtime, owned };
}

async function drain(runtime: CanaryRuntime, maxCycles = 20): Promise<string[]> {
  const cycles: string[] = [];
  for (let i = 0; i < maxCycles; i += 1) {
    const cycle = await runtime.worker.worker.runOnce();
    if (cycle.kind === 'idle') break;
    cycles.push(cycle.kind);
  }
  await runtime.delivery.tick();
  return cycles;
}

/** A test-only Temporal Runtime over the canary database (for the test-only operator decision). */
function temporalOver(pool: Pool): TemporalRuntime {
  const ids = uuidV7Generator(systemClock);
  const store = new PostgresExecutionStore(pool);
  return new TemporalRuntime({ store, execution: new ExecutionRuntime({ store, ids, clock: systemClock, logger, maxRunRecoveries: 0 }), ids, logger });
}

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};

// The governed quote path of sales-production@4: catalog evidence → selection → quote.create@2 proposal (REQUIRE_APPROVAL).
const BAR = { itemKey: 'BAR-OLY20', quantity: 1, unitPrice: { amount: 129_990, taxBasis: 'included', taxRate: '0.19' } };
const proposeQuoteV2: ScriptedStep = (v: ContextView) => ({
  type: 'propose_action',
  capabilityId: CAPABILITY_IDS.quoteCreate,
  arguments: { workspaceVersion: v.workspace.workspaceVersion, customer: { kind: 'guest' }, lines: [BAR], shipping: null, expectedTotals: { net: 109_235, tax: 20_755, gross: 129_990 }, currency: 'CLP' },
  evidenceRefs: v.quoteEvidence(),
});
const toApproval: ScriptedStep[] = [read(CAPABILITY_IDS.productContext, { productKey: 'BAR-OLY20' }), update([add('BAR-OLY20')]), proposeQuoteV2];

beforeAll(async () => {
  captureDir = mkdtempSync(join(tmpdir(), 'r4-canary-'));
  production = await LiveOpsTestbed.start({ allowlist: ['56911111111'], autonomy: true });
  // A real production conversation with a runnable task the canary must never see.
  expect((await production.customer('56911111111', 'wamid.prod-1', 'Hola')).status).toBe(200);
  canaryDb = await createTestDatabase('r4_it_canary');
});

afterAll(async () => {
  await production?.close();
  await canaryDb?.drop();
});

describe('canary environment and database guards (nothing is changed on a refused database)', () => {
  it('runs sales-production@4 to @7 only, needs its own database URL, and never the production one', () => {
    expect(() => loadCanaryEnvironment({ ...canaryEnv(canaryDb), R4_PROD_POLICY_PROFILE: 'sales-production@3' })).toThrow(/runs sales-production@4 or sales-production@5 or sales-production@6 or sales-production@7 or sales-production@8 or sales-production@12 or sales-production@14 or sales-production@16 or sales-production@17 or sales-production@18 or sales-production@19 or sales-production@20 or sales-production@21 or sales-production@22 or sales-production@23 or sales-production@24 or sales-production@25 or sales-production@26 or sales-production@27 or sales-production@28 or sales-production@29 or sales-production@30 or sales-production@31 only/); // R4-J4-R5 preparation: @8 joins the canary profiles; R4-J5 F1: the canary-only @12; WhatsApp Quote V2 canary: the lane @14
    expect(() => loadCanaryEnvironment({ ...canaryEnv(canaryDb), R4_CANARY_DATABASE_URL: '' })).toThrow(/R4_CANARY_DATABASE_URL/);
    expect(() => loadCanaryEnvironment({ ...canaryEnv(canaryDb), R4_DATABASE_URL: canaryDb.url })).toThrow(expect.objectContaining({ code: 'canary_shares_production_database' }));
    expect(() => loadCanaryEnvironment({ ...canaryEnv(canaryDb), R4_EXECUTION_MODE: '' })).toThrow(expect.objectContaining({ code: 'production_mode_not_declared' }));
  });

  it('refuses the production database (name, then marker) and a non-empty unmarked canary-named database, leaving both untouched', async () => {
    const before = await fingerprintOf(production.pool);
    const prod = loadCanaryEnvironment({ ...canaryEnv(canaryDb), R4_CANARY_DATABASE_URL: production.db.url });
    await expect(initCanary(prod, logger)).rejects.toMatchObject({ code: 'canary_database_name' });
    await expect(sendSynthetic(prod, { conversation: 'c0', text: 'hola' }, logger)).rejects.toMatchObject({ code: 'canary_database_name' });
    expect(await runCanary(['status'], { ...canaryEnv(canaryDb), R4_CANARY_DATABASE_URL: production.db.url }, io().io)).toBe(0);
    expect(await fingerprintOf(production.pool)).toEqual(before);

    // A database whose name says canary but that already holds an R4 schema without the marker.
    const lookalike = await createTestDatabase('r4_it_canary_lookalike');
    const pool = openPool(lookalike.url);
    try {
      await migrate(pool);
      const env = loadCanaryEnvironment(canaryEnv(lookalike));
      await expect(initCanary(env, logger)).rejects.toMatchObject({ code: 'not_a_canary_database' });
      await expect(sendSynthetic(env, { conversation: 'c0', text: 'hola' }, logger)).rejects.toMatchObject({ code: 'canary_marker_missing' });
      expect((await readCanaryDatabase(pool)).canaryId).toBeNull();
    } finally {
      await pool.end();
      await lookalike.drop();
    }
  });
});

describe('canary init and synthetic ingress', () => {
  it('marks, migrates, registers Sales and enables autonomy only in the canary database; re-init is a no-op', async () => {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb));
    const first = await initCanary(canary, logger);
    expect(first).toMatchObject({ markerCreated: true, autonomy: 'enabled', migrations: { sales: ['0006_sales_reference_application', '0007_sales_quote_v2_issuance', '0008_sales_autonomous_quote_decisions', '0009_sales_quote_intent_evidence', '0010_sales_checkout_requests', '0011_sales_quote_send_validation', '0012_sales_purchase_act_evidence', '0013_sales_conversation_retention', '0014_sales_quote_send_failures'] } });
    expect(first.definitions.registered.length).toBeGreaterThan(0);
    expect(first.migrations.core.length).toBeGreaterThan(0);
    const again = await initCanary(canary, logger);
    expect(again).toMatchObject({ canaryId: first.canaryId, markerCreated: false, migrations: { core: [], sales: [] }, definitions: { registered: [] }, autonomy: 'already_enabled' });
    const pool = openPool(canaryDb.url);
    try {
      expect((await pool.query("select changed_by, reason from autonomy_control_events order by occurred_at desc limit 1")).rows[0]).toEqual({ changed_by: 'platform:sales-canary', reason: 'isolated Sales canary database (synthetic traffic only)' });
    } finally {
      await pool.end();
    }
  });

  it('a synthetic conversation outside the canary rollout is refused; inside it opens a provisional Sales@4 task through the real ingress', async () => {
    await expect(sendSynthetic(loadCanaryEnvironment(canaryEnv(canaryDb)), { conversation: 'c1', text: 'Hola' }, logger)).rejects.toMatchObject({ code: 'synthetic_conversation_not_eligible' });
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, ['c1']));
    const outcome = await sendSynthetic(canary, { conversation: 'c1', text: 'Quiero una barra olímpica' }, logger);
    expect(outcome).toMatchObject({ kind: 'ingested', taskCreated: true, disposition: 'autonomous' });
    const pool = openPool(canaryDb.url);
    try {
      const store = new PostgresProductionStore(pool);
      const binding = (await store.bindingByTask((outcome as { taskId: string }).taskId))!;
      expect(binding).toMatchObject({ channel: SYNTHETIC_CHANNEL, accountRef: 'sales-canary', recipientRef: 'synthetic:c1', autonomy: 'autonomous', profile: 'sales-production@4' });
      const task = (await pool.query('select agent_version, requested_by_kind, requested_by_ref from agent_tasks where task_id = $1', [binding.taskId])).rows[0];
      expect(task).toEqual({ agent_version: 4, requested_by_kind: 'service', requested_by_ref: 'sales-channel-ingress' });
      // Replaying the same synthetic event identity is a duplicate, never a second input.
      const replay = await sendSynthetic(canary, { conversation: 'c1', text: 'otra', eventId: 'fixed-1' }, logger);
      expect((await sendSynthetic(canary, { conversation: 'c1', text: 'otra', eventId: 'fixed-1' }, logger)).kind).toBe('duplicate');
      expect(replay.kind).toBe('ingested');
    } finally {
      await pool.end();
    }
  });
});

describe('governed sales-production@4 path in the canary, up to and through the approval', () => {
  it('reaches REQUIRE_APPROVAL; the inspection shows the exact arguments; both CLIs refuse to decide; nothing executes', async () => {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, ['q1']));
    const prodBefore = await fingerprintOf(production.pool);
    const router = new Router();
    const { runtime, owned } = await canaryRuntime(canary, canaryDb, router);
    try {
      const sent = await sendSynthetic(canary, { conversation: 'q1', text: 'Cotízame una barra olímpica' }, logger);
      const taskId = router.route((sent as { taskId: string }).taskId, toApproval);
      await drain(runtime);
      const { inspection, close } = await openCanaryApprovals(canary, logger);
      let requestId: string;
      try {
        const approvals = (await inspection.list()).filter((a) => a.task.taskId === taskId);
        expect(approvals).toHaveLength(1);
        const approval = approvals[0]!;
        requestId = approval.requestId;
        expect(approval).toMatchObject({
          status: 'requested', task: { status: 'requires_approval' }, conversation: { channel: SYNTHETIC_CHANNEL, profile: 'sales-production@4' },
          action: { capabilityId: 'quote.create', capabilityVersion: 2 },
          arguments: { hashVerified: true, validated: { customer: { kind: 'guest' }, lines: [BAR], shipping: null, expectedTotals: { net: 109_235, tax: 20_755, gross: 129_990 } } },
        });
        expect(await inspection.show(requestId)).toEqual(approval);
      } finally {
        await close();
      }
      // Read-only output through the canary CLI (exact arguments and the decision blocker).
      const shown = io();
      expect(await runCanary(['approvals', 'show', '--request', requestId], canaryEnv(canaryDb, ['q1']), shown.io)).toBe(0);
      expect(JSON.parse(shown.out.join('\n'))).toMatchObject({ approval: { requestId, arguments: { hashVerified: true } }, decision: expect.stringMatching(/never decides for a human/) });
      // Host administration never decides (D-5); the canary needs an OIDC operator configuration to decide.
      for (const verb of ['approve', 'reject']) {
        const c = io();
        expect(await runCanary(['approvals', verb, '--request', requestId, '--arguments-hash', 'h', '--reason', 'test'], canaryEnv(canaryDb, ['q1']), c.io)).toBe(1);
        expect(c.err.join('\n')).toMatch(/^error: operator_auth_config_incomplete:/);
        const p = io();
        expect(await runProductionControl(['approvals', verb, '--request', requestId, '--reason', 'test'], {}, p.io)).toBe(1);
        expect(p.err.join('\n')).toMatch(/^error: trusted_human_required:/);
        expect(p.out).toEqual([]);
      }
      const pool = openPool(canaryDb.url);
      try {
        expect((await pool.query('select status from human_requests where request_id = $1', [requestId])).rows[0]).toEqual({ status: 'requested' });
        expect((await pool.query("select count(*)::int as n from temporal_events where entity_id = $1 and event_type in ('approval.approved', 'approval.rejected', 'approval.cancelled')", [requestId])).rows[0]).toEqual({ n: 0 });
      } finally {
        await pool.end();
      }
      expect(owned.quotes.createCalls).toBe(0);
      expect(await fingerprintOf(production.pool)).toEqual(prodBefore);
    } finally {
      await runtime.close();
    }
  });

  it('with a TEST-ONLY operator: approve → Policy Engine re-evaluation → ActionExecutor → Quote V2 issued → reply captured locally', async () => {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, ['q2']));
    const prodBefore = await fingerprintOf(production.pool);
    const quoted = (v: ContextView) => (v.observations(CAPABILITY_IDS.quoteCreate).filter((o) => o.outcome === 'succeeded').at(-1)!.payload as { result: { quoteNumber: string } }).result.quoteNumber;
    const router = new Router();
    const { runtime, owned } = await canaryRuntime(canary, canaryDb, router, owners(), 'sales-canary:test:approve');
    const pool = openPool(canaryDb.url);
    try {
      const taskId = router.route(((await sendSynthetic(canary, { conversation: 'q2', text: 'Cotízame una barra olímpica' }, logger)) as { taskId: string }).taskId, [...toApproval, respond((v) => `Cotización ${quoted(v)} emitida.`)]);
      await drain(runtime);
      const request = (await temporalOver(pool).attention()).requests.find((r) => r.taskId === taskId && r.kind === 'approval')!;
      await temporalOver(pool).respondHuman(request.requestId, { responseKey: 'test-approve-1', outcome: 'approve', content: 'test-only approval' }, TEST_ONLY_OPERATOR);
      await drain(runtime);
      expect(owned.quotes.quotes).toHaveLength(1);
      expect((await pool.query("select status from action_receipts where task_id = $1 and capability_id = 'quote.create'", [taskId])).rows).toEqual([{ status: 'succeeded' }]);
      const captured = readFileSync(runtime.capture.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { recipientRef: string; text: string });
      expect(captured).toEqual([expect.objectContaining({ recipientRef: 'synthetic:q2', text: 'Cotización PC-000001 emitida.' })]);
      expect((await pool.query('select status, provider_message_id from outbound_messages where task_id = $1', [taskId])).rows).toEqual([{ status: 'accepted', provider_message_id: expect.stringMatching(/^capture:/) }]);
      expect(await fingerprintOf(production.pool)).toEqual(prodBefore);
    } finally {
      await pool.end();
      await runtime.close();
    }
  });

  it('with a TEST-ONLY operator: reject → the agent observes approval_rejected; nothing is issued', async () => {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, ['q3']));
    const router = new Router();
    const { runtime, owned } = await canaryRuntime(canary, canaryDb, router, owners(), 'sales-canary:test:reject');
    const pool = openPool(canaryDb.url);
    try {
      const taskId = router.route(((await sendSynthetic(canary, { conversation: 'q3', text: 'Cotízame una barra olímpica' }, logger)) as { taskId: string }).taskId, [...toApproval, respond('No pude emitir la cotización.')]);
      await drain(runtime);
      const request = (await temporalOver(pool).attention()).requests.find((r) => r.taskId === taskId && r.kind === 'approval')!;
      await temporalOver(pool).respondHuman(request.requestId, { responseKey: 'test-reject-1', outcome: 'reject', content: 'test-only rejection' }, TEST_ONLY_OPERATOR);
      await drain(runtime);
      expect(owned.quotes.createCalls).toBe(0);
      const observed = (await pool.query("select error_code from observations where task_id = $1 and capability_id = 'quote.create' order by created_at desc limit 1", [taskId])).rows[0];
      expect(observed).toEqual({ error_code: 'approval_rejected' });
      expect(readFileSync(runtime.capture.file, 'utf8')).toMatch(/No pude emitir la cotización/);
    } finally {
      await pool.end();
      await runtime.close();
    }
  });
});

describe('isolation under errors, restarts and recovery', () => {
  it('a model failure is recovered by a new run inside the canary database; production is never claimed', async () => {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, ['e1']));
    const prodBefore = await fingerprintOf(production.pool);
    const router = new Router();
    const { runtime } = await canaryRuntime(canary, canaryDb, router, owners(), 'sales-canary:test:error');
    try {
      const taskId = router.route(((await sendSynthetic(canary, { conversation: 'e1', text: 'Hola' }, logger)) as { taskId: string }).taskId, [raw(() => ({ type: 'provider_error', message: 'transient outage', retryable: true })), respond('Recuperado.')]);
      await drain(runtime);
      const pool = openPool(canaryDb.url);
      try {
        expect((await pool.query('select status from agent_runs where task_id = $1 order by sequence', [taskId])).rows.map((r: { status: string }) => r.status)).toEqual(['failed', expect.not.stringMatching(/failed/)]);
      } finally {
        await pool.end();
      }
      expect(readFileSync(runtime.capture.file, 'utf8')).toMatch(/Recuperado\./);
      // The canary worker never ran anything in production; production's runnable task is still there.
      expect(await fingerprintOf(production.pool)).toEqual(prodBefore);
    } finally {
      await runtime.close();
    }
  });

  it('inbound that arrives while the canary is down is served after a restart; production and canary workers never see each other\'s tasks', async () => {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, ['r1']));
    const router = new Router();
    const first = await canaryRuntime(canary, canaryDb, router, owners(), 'sales-canary:test:restart-a');
    await first.runtime.close();
    const taskId = router.route(((await sendSynthetic(canary, { conversation: 'r1', text: 'Hola' }, logger)) as { taskId: string }).taskId, [respond('Después del reinicio.')]);
    const second = await canaryRuntime(canary, canaryDb, router, owners(), 'sales-canary:test:restart-b');
    try {
      await drain(second.runtime);
      expect(readFileSync(second.runtime.capture.file, 'utf8')).toMatch(/Después del reinicio\./);
      const canaryPool = openPool(canaryDb.url);
      try {
        expect((await canaryPool.query('select count(*)::int as n from agent_runs where task_id = $1', [taskId])).rows[0]).toEqual({ n: 1 });
        const canaryBefore = await fingerprintOf(canaryPool);
        // The production worker serves production's own conversation and nothing of the canary.
        production.next(say('Hola desde producción'));
        await production.runAgent();
        expect((await production.rows<{ status: string }>("select t.status from agent_tasks t join channel_conversation_bindings b on b.task_id = t.task_id where b.channel = 'whatsapp'")).map((r) => r.status)).not.toContain('pending');
        expect((await production.rows('select count(*)::int as n from channel_conversation_bindings where channel = $1', [SYNTHETIC_CHANNEL]))[0]).toEqual({ n: 0 });
        expect(await fingerprintOf(canaryPool)).toEqual(canaryBefore);
      } finally {
        await canaryPool.end();
      }
    } finally {
      await second.runtime.close();
    }
  });

  it('foreign channel traffic in the canary database stops admission, refuses every command and stops a running canary', async () => {
    const db = await createTestDatabase('r4_it_canary_foreign');
    const canary = loadCanaryEnvironment(canaryEnv(db, ['f1']));
    try {
      await initCanary(canary, logger);
      const router = new Router();
      const { runtime } = await canaryRuntime(canary, db, router, owners(), 'sales-canary:test:foreign');
      const pool = openPool(db.url);
      try {
        const taskId = router.route(((await sendSynthetic(canary, { conversation: 'f1', text: 'Hola' }, logger)) as { taskId: string }).taskId, [respond('no debería correr')]);
        // Real-channel traffic appears in the canary database (e.g. a production gateway pointed at it by mistake).
        const store = new PostgresProductionStore(pool);
        await store.openBinding({ bindingId: '00000000-0000-7000-8000-00000000f001', channel: 'whatsapp', conversationKey: 'a'.repeat(64), accountRef: 'x', recipientRef: 'y', autonomy: 'autonomous', eligibilityReason: 'allowlisted', rolloutFingerprint: 'r', profile: 'sales-production@4', profileFingerprint: 'p' });
        await expect(assertIsolatedCanaryDatabase(pool)).rejects.toMatchObject({ code: 'canary_isolation_violated' });
        expect(await new CanaryAdmission(pool, { admit: () => Promise.resolve({ admitted: true, reason: 'autonomy_enabled' }) }).admit()).toEqual({ admitted: false, reason: 'canary_isolation_violated' });
        expect((await runtime.worker.worker.runOnce()).kind).toBe('idle');
        expect((await pool.query('select count(*)::int as n from agent_runs where task_id = $1', [taskId])).rows[0]).toEqual({ n: 0 });
        await expect(sendSynthetic(canary, { conversation: 'f1', text: 'otra' }, logger)).rejects.toMatchObject({ code: 'canary_isolation_violated' });
        await expect(openCanaryApprovals(canary, logger)).rejects.toMatchObject({ code: 'canary_isolation_violated' });
        expect(await canaryStatus(canary, logger)).toMatchObject({ isolation: 'canary_isolation_violated', foreignTraffic: { bindings: 1 } });
        runtime.start();
        await expect(runtime.violation).resolves.toBe('canary_isolation_violated');
        expect(existsSync(runtime.capture.file)).toBe(false);
      } finally {
        await pool.end();
        await runtime.close();
      }
    } finally {
      await db.drop();
    }
  });
});

/**
 * R4-J3D-S Phase C: OIDC-authenticated operator decisions on the isolated canary, through the real decision flow
 * (sales:canary approvals approve|reject → sign-in → verification → registry RBAC → POST /v1/human-requests/:id/respond
 * with the OIDC humanContext adapter → Temporal Runtime → Policy Engine re-evaluation → ActionExecutor).
 */
describe('R4-J3D-S: trusted human approval on the canary (local OIDC issuer)', () => {
  let idp: FakeOidcProvider;
  let operatorEnv: Record<string, string>;
  const ISSUER_DOMAIN = 'pesaschile.test';

  beforeAll(async () => {
    idp = new FakeOidcProvider();
    await idp.start();
    const dir = mkdtempSync(join(tmpdir(), 'r4-operators-'));
    const registryFile = join(dir, 'operators.json');
    writeFileSync(registryFile, JSON.stringify({
      version: 1,
      operators: [
        { operatorRef: 'ops.approver', issuer: idp.issuer, subject: 'sub-approver', roles: ['approver'], displayName: 'Approver' },
        { operatorRef: 'ops.viewer', issuer: idp.issuer, subject: 'sub-viewer', roles: [] },
      ],
    }));
    if (process.platform !== 'win32') chmodSync(registryFile, 0o600);
    operatorEnv = {
      R4_OPERATOR_OIDC_ISSUER: idp.issuer, R4_OPERATOR_OIDC_CLIENT_ID: idp.clientId, R4_OPERATOR_REGISTRY_FILE: registryFile,
      R4_OPERATOR_OIDC_HOSTED_DOMAIN: ISSUER_DOMAIN, R4_OPERATOR_OIDC_REDIRECT_PORT: String(await freePort()),
    };
  });

  afterAll(async () => {
    await idp?.stop();
  });

  const signInAs = (sub: string, extra: Partial<{ hd: string }> = {}) => {
    idp.login = { sub, email: `${sub}@${ISSUER_DOMAIN}`, hd: extra.hd ?? ISSUER_DOMAIN };
    idp.tokenClaims = {};
    idp.tokenForge = undefined;
  };

  /** A quote.create@2 approval request on a fresh synthetic conversation, with its runtime. */
  async function pendingApproval(conversation: string, tail: Step[]) {
    const canary = loadCanaryEnvironment(canaryEnv(canaryDb, [conversation]));
    const router = new Router();
    const owned = owners();
    const { runtime } = await canaryRuntime(canary, canaryDb, router, owned, `sales-canary:test:${conversation}`);
    const taskId = router.route(((await sendSynthetic(canary, { conversation, text: 'Cotízame una barra olímpica' }, logger)) as { taskId: string }).taskId, [...toApproval, ...tail]);
    await drain(runtime);
    const { inspection, close } = await openCanaryApprovals(canary, logger);
    try {
      const approval = (await inspection.list()).find((a) => a.task.taskId === taskId)!;
      return { runtime, owned, taskId, requestId: approval.requestId, hash: approval.arguments.hash, env: { ...canaryEnv(canaryDb, [conversation]), ...operatorEnv } };
    } finally {
      await close();
    }
  }

  const decide = async (env: Record<string, string>, verb: 'approve' | 'reject', requestId: string, hash: string, reason = 'revisado: argumentos exactos') => {
    const c = io();
    const code = await runCanary(['approvals', verb, '--request', requestId, '--arguments-hash', hash, '--reason', reason], env, c.io, { openUrl: idp.browser });
    return { code, out: c.out.join('\n'), err: c.err.join('\n') };
  };

  async function requestState(requestId: string) {
    const pool = openPool(canaryDb.url);
    try {
      return {
        status: ((await pool.query('select status from human_requests where request_id = $1', [requestId])).rows[0] as { status: string }).status,
        decisions: (await pool.query("select actor_ref, event_type, response_key, data->>'content' as content from temporal_events where entity_id = $1 and event_type in ('approval.approved', 'approval.rejected', 'approval.cancelled')", [requestId])).rows,
      };
    } finally {
      await pool.end();
    }
  }

  it('an authenticated approver approves the exact arguments: the action executes once, the reply is captured, no WhatsApp message', async () => {
    const quoted = (v: ContextView) => (v.observations(CAPABILITY_IDS.quoteCreate).filter((o) => o.outcome === 'succeeded').at(-1)!.payload as { result: { quoteNumber: string } }).result.quoteNumber;
    const { runtime, owned, taskId, requestId, hash, env } = await pendingApproval('oidc-ok', [respond((v) => `Cotización ${quoted(v)} emitida.`)]);
    const whatsappBefore = production.provider.sends.length;
    try {
      signInAs('sub-approver');
      const result = await decide(env, 'approve', requestId, hash);
      expect(result.err).not.toMatch(/^error:/m);
      expect(result.code).toBe(0);
      const decided = (JSON.parse(result.out) as { decided: Record<string, unknown> }).decided;
      expect(decided).toMatchObject({ requestId, taskId, decision: 'approve', status: 'approved', capability: 'quote.create@2', argumentsHash: hash, audit: { actorRef: 'oidc:ops.approver', event: 'approval.approved', content: 'revisado: argumentos exactos' } });
      expect(await requestState(requestId)).toMatchObject({ status: 'approved', decisions: [{ actor_ref: 'oidc:ops.approver', event_type: 'approval.approved' }] });
      await drain(runtime);
      expect(owned.quotes.quotes).toHaveLength(1);
      const pool = openPool(canaryDb.url);
      try {
        expect((await pool.query("select status from action_receipts where task_id = $1 and capability_id = 'quote.create'", [taskId])).rows).toEqual([{ status: 'succeeded' }]);
        expect((await pool.query("select count(*)::int as n from outbound_messages where channel <> 'r4-synthetic'")).rows[0]).toEqual({ n: 0 });
      } finally {
        await pool.end();
      }
      expect(readFileSync(runtime.capture.file, 'utf8')).toMatch(/Cotización PC-000001 emitida\./);
      // No duplicate issuance: a second decision is refused, and further worker cycles issue nothing.
      const again = await decide(env, 'approve', requestId, hash);
      expect(again.code).toBe(1);
      expect(again.err).toMatch(/approval_not_open/);
      await drain(runtime);
      expect(owned.quotes.quotes).toHaveLength(1);
      expect(owned.quotes.createCalls).toBe(1);
      expect(production.provider.sends.length).toBe(whatsappBefore);
    } finally {
      await runtime.close();
    }
  });

  it('a rejection by an authenticated approver keeps approval_rejected semantics; nothing is issued', async () => {
    const { runtime, owned, taskId, requestId, hash, env } = await pendingApproval('oidc-reject', [respond('No pude emitir la cotización.')]);
    try {
      signInAs('sub-approver');
      const result = await decide(env, 'reject', requestId, hash, 'precio no autorizado');
      expect(result.code).toBe(0);
      expect(await requestState(requestId)).toMatchObject({ status: 'rejected', decisions: [{ actor_ref: 'oidc:ops.approver', event_type: 'approval.rejected', content: 'precio no autorizado' }] });
      await drain(runtime);
      expect(owned.quotes.createCalls).toBe(0);
      const pool = openPool(canaryDb.url);
      try {
        expect((await pool.query("select error_code from observations where task_id = $1 and capability_id = 'quote.create' order by created_at desc limit 1", [taskId])).rows[0]).toEqual({ error_code: 'approval_rejected' });
      } finally {
        await pool.end();
      }
    } finally {
      await runtime.close();
    }
  });

  it('refuses: an operator without the approver role, an unregistered identity, an invented identity, a stale or expired session, another domain', async () => {
    const { runtime, owned, requestId, hash, env } = await pendingApproval('oidc-refusals', []);
    try {
      const cases: [() => void, string][] = [
        [() => signInAs('sub-viewer'), 'operator_not_authorized'],
        [() => signInAs('sub-stranger'), 'operator_not_registered'],
        [() => { signInAs('sub-approver'); idp.tokenForge = 'attacker-key'; }, 'oidc_signature_invalid'],
        [() => { signInAs('sub-approver'); idp.tokenForge = 'hs256'; }, 'oidc_algorithm_rejected'],
        [() => { signInAs('sub-approver'); idp.tokenClaims = { iat: Math.floor(Date.now() / 1000) - 3600 }; }, 'oidc_authentication_stale'],
        [() => { signInAs('sub-approver'); idp.tokenClaims = { iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }; }, 'oidc_token_expired'],
        [() => { signInAs('sub-approver'); idp.tokenClaims = { aud: 'another-client' }; }, 'oidc_audience_mismatch'],
        [() => signInAs('sub-approver', { hd: 'gmail.com' }), 'oidc_domain_mismatch'],
      ];
      for (const [arrange, code] of cases) {
        arrange();
        const result = await decide(env, 'approve', requestId, hash);
        expect({ code: result.code, err: result.err.split('\n').find((l) => l.startsWith('error:')) }).toEqual({ code: 1, err: expect.stringMatching(new RegExp(`^error: ${code}:`)) });
      }
      expect(await requestState(requestId)).toEqual({ status: 'requested', decisions: [] });
      expect(owned.quotes.createCalls).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it('refuses an altered argument hash before any sign-in; stored arguments cannot be altered at all', async () => {
    const { runtime, owned, requestId, hash, env } = await pendingApproval('oidc-hash', []);
    try {
      signInAs('sub-approver');
      const signIns = idp.authorizeRequests;
      const wrong = await decide(env, 'approve', requestId, `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}`);
      expect(wrong.code).toBe(1);
      expect(wrong.err).toMatch(/^error: arguments_hash_mismatch:/m);
      // The stored arguments cannot be altered after the Policy Engine bound them: the database itself refuses it.
      const pool = openPool(canaryDb.url);
      try {
        await expect(pool.query("update human_requests set payload = jsonb_set(payload, '{validatedArguments,expectedTotals,gross}', '1'::jsonb) where request_id = $1", [requestId])).rejects.toThrow(/invalid human lifecycle transition/);
      } finally {
        await pool.end();
      }
      expect(idp.authorizeRequests).toBe(signIns);
      expect(await requestState(requestId)).toEqual({ status: 'requested', decisions: [] });
      expect(owned.quotes.createCalls).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it('the runtime gate itself: forged, replayed and unauthorized tokens are refused by the approval route', async () => {
    const { runtime, requestId } = await pendingApproval('oidc-route', []);
    const verifier = await OidcVerifier.discover(loadOperatorAuthConfig(operatorEnv));
    const registry = new OperatorRegistry(JSON.parse(readFileSync(operatorEnv.R4_OPERATOR_REGISTRY_FILE!, 'utf8')));
    const nonces = new NonceLedger();
    const adapter = createOidcHumanContext({ verifier, registry, nonces });
    const definitions = mkdtempSync(join(tmpdir(), 'r4-defs-'));
    const platform = await createPlatform({ databaseUrl: canaryDb.url, host: '127.0.0.1', port: 0, logLevel: 'silent', agentDefinitionsDir: definitions, dbPoolMax: 2 }, { logger, humanContext: adapter.resolve });
    const respondWith = async (token: string | null, responseKey: string) => {
      const response = await platform.app.inject({ method: 'POST', url: `/v1/human-requests/${requestId}/respond`, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-operator': 'ops.approver' }, payload: { responseKey, outcome: 'approve', content: 'x' } });
      return { status: response.statusCode, code: response.json<{ error?: { code: string } }>().error?.code ?? null };
    };
    const claims = (nonce: string, sub = 'sub-approver') => ({ sub, nonce, email_verified: true, hd: ISSUER_DOMAIN });
    try {
      // No credential (an operator name header is not an identity).
      expect(await respondWith(null, 'k1')).toEqual({ status: 422, code: 'trusted_human_required' });
      // Invented identity: correct claims, wrong signing key.
      expect(await respondWith(idp.mint({ claims: claims(nonces.issue()), forge: 'attacker-key' }), 'k2')).toEqual({ status: 422, code: 'trusted_human_required' });
      // A token from another login (its nonce is not outstanding here): replay of a captured token.
      expect(await respondWith(idp.mint({ claims: claims('r'.repeat(32)) }), 'k3')).toEqual({ status: 422, code: 'trusted_human_required' });
      // Registered but without the approver role: authenticated, then refused by the Temporal Runtime's scope check.
      expect(await respondWith(idp.mint({ claims: claims(nonces.issue(), 'sub-viewer') }), 'k4')).toEqual({ status: 422, code: 'human_scope_denied' });
      expect(await requestState(requestId)).toEqual({ status: 'requested', decisions: [] });
      // A valid token decides once; the same token cannot be used again (nonce consumed).
      const token = idp.mint({ claims: claims(nonces.issue()) });
      expect((await respondWith(token, 'k5')).status).toBe(200);
      expect(await respondWith(token, 'k6')).toEqual({ status: 422, code: 'trusted_human_required' });
      expect(await requestState(requestId)).toMatchObject({ status: 'approved', decisions: [{ actor_ref: 'oidc:ops.approver', response_key: 'k5' }] });
    } finally {
      await platform.close();
      await runtime.close();
    }
  });
});
