import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PlatformError, systemClock, uuidV7Generator, type ActionAttemptReport, type JsonObject, type LeaseToken } from '@r4/contracts';
import { AgentKernel, KernelInterrupt, type KernelOutcome, type KernelSession } from '@r4/agent-kernel';
import { AgentRegistry } from '@r4/agent-registry';
import type { CapabilityRegistry } from '@r4/capability-runtime';
import { DefaultModelGateway, FakeModelProvider, type FakeModelScript, type FakeModelStep } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresAgentDefinitionStore, PostgresExecutionStore, PostgresObservationStore, type Pool } from '@r4/persistence-postgres';
import { ActionPolicyEngine, DEFAULT_ACTION_POLICY } from '@r4/policy-engine';
import { ActionRuntime, ExecutionRuntime, TemporalRuntime, type ActionProgress } from '@r4/task-runtime';
import { DurableKernelSession } from '@r4/worker';
import type { Platform } from '@r4/api';
import { SET_TEST_RECORD_ID, ensureTestLedger, handlerCalls, testRecord } from '../fixtures/capabilities/test-ledger.js';
import { WRITES, actionCapabilities, ledgerOf } from '../support/actions.js';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';
import { contextOf, respond, sequence } from '../support/decisions.js';
import { startTestPlatform } from '../support/platform.js';
import { TEST_POLICY, expireLease, startTestWorker, stepsOf, waitFor, type TestWorker } from '../support/worker.js';

/**
 * ADR-079 F1 against real PostgreSQL: the platform steps a recorded decision
 * owes (actions of `then`, …) are durable, governed, token-free and
 * recovered by whichever worker owns the run next — never executed twice,
 * never followed by a model call.
 */

const AGENTS_DIR = fileURLToPath(new URL('../fixtures/reply-first-agents', import.meta.url));
const AGENT = 'reply-first-probe';

let db: TestDatabase;
let platform: Platform;
const cleanups: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  platform = await startTestPlatform(db.url, { agentDefinitionsDir: AGENTS_DIR });
  await ensureTestLedger(platform.pool);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await platform?.close();
  await db?.drop();
});

async function createTask(correlationId: string, budget?: Record<string, number>): Promise<string> {
  const { view } = await platform.tasks.createTask({
    request: { taskType: 'probe.record_update', agentId: AGENT, goal: { description: 'Answer, then record what was agreed' }, input: { recordKey: 'alpha', value: 'one' }, ...(budget ? { budget } : {}) },
    requestedBy: { kind: 'service', ref: 'reply-first-it' },
    correlationId,
  });
  return view.task.taskId;
}

async function worker(options: { script: FakeModelScript; workerId?: string; capabilities?: CapabilityRegistry }): Promise<TestWorker> {
  const started = await startTestWorker(db.url, { workerId: options.workerId ?? 'worker-b', policy: WRITES, capabilities: options.capabilities ?? actionCapabilities(platform.pool), script: options.script });
  cleanups.push(() => started.platform.close());
  return started;
}

async function runToEnd(w: TestWorker) {
  return waitFor(async () => {
    const cycle = await w.platform.worker.runOnce();
    return cycle.kind === 'executed' ? cycle : null;
  });
}

const set = (recordKey: string, value: string) => ({ capabilityId: SET_TEST_RECORD_ID, arguments: { recordKey, value } as JsonObject });
const respondThen = (content: string, then: unknown[]): FakeModelStep => ({ type: 'structured', data: { type: 'respond', content, then } });

async function stepSummary(taskId: string) {
  const [run] = (await platform.tasks.getTask(taskId)).runs;
  return (await stepsOf(platform.pool, run!.runId)).map((s) => [s.decision?.type ?? null, s.outcome, s.origin, s.error?.code ?? null]);
}

/** The action runtime of a worker that loses its lease when an attempt's answer comes back (the effect happened). */
class AnswerLostActions extends ActionRuntime {
  #armed = true;
  override recordAttempt(token: LeaseToken, proposalId: string, attemptId: string, report: ActionAttemptReport): Promise<ActionProgress> {
    if (this.#armed) {
      this.#armed = false;
      return Promise.reject(new PlatformError('conflict', 'lease_lost', `injected death of ${token.owner}`));
    }
    return super.recordAttempt(token, proposalId, attemptId, report);
  }
}

/** Worker A: real runtimes; it may die at an injected point (a session call or an attempt's answer). */
async function dyingWorker(options: { script: FakeModelScript; wrap?: (session: KernelSession) => KernelSession; loseAnswer?: boolean; capabilities?: CapabilityRegistry }) {
  const pool: Pool = openPool(db.url);
  const logger = createSilentLogger();
  const ids = uuidV7Generator();
  const store = new PostgresExecutionStore(pool);
  const execution = new ExecutionRuntime({ store, ids, clock: systemClock, logger, maxRunRecoveries: 3 });
  const temporal = new TemporalRuntime({ store, execution, ids, logger });
  const actionOptions = { store, authorizer: new ActionPolicyEngine(DEFAULT_ACTION_POLICY), ids, clock: systemClock, logger, temporal };
  const actions = options.loseAnswer ? new AnswerLostActions(actionOptions) : new ActionRuntime(actionOptions);
  const claim = await execution.claimNext({ workerId: 'worker-a', leaseDurationMs: 60_000 });
  if (!claim || claim.kind === 'abandoned') throw new Error('worker A could not claim');
  const provider = new FakeModelProvider(options.script);
  const kernel = new AgentKernel({ gateway: new DefaultModelGateway({ provider, logger }), logger });
  const durable = new DurableKernelSession({
    lease: claim.lease, execution, temporal, actions,
    agents: new AgentRegistry({ store: new PostgresAgentDefinitionStore(pool), clock: systemClock, logger }),
    capabilities: options.capabilities ?? actionCapabilities(pool), observations: new PostgresObservationStore(pool), policy: { ...TEST_POLICY, ...WRITES }, ids, clock: systemClock, logger,
  });
  const outcome: KernelOutcome = await kernel.run(options.wrap ? options.wrap(durable) : durable, { workerId: 'worker-a' });
  await pool.end();
  return { outcome, provider };
}

/** A session whose N-th recordStep never reaches the database (the process died just before it). */
function dieAtRecord(n: number): (session: KernelSession) => KernelSession {
  return (durable) => {
    let calls = 0;
    return {
      load: () => durable.load(),
      prepareContext: (c) => durable.prepareContext(c),
      recordStep: (s) => (++calls === n ? Promise.reject(new KernelInterrupt('unavailable')) : durable.recordStep(s)),
      executeRead: (s, d) => durable.executeRead(s, d),
      executeAction: (s, d) => durable.executeAction(s, d),
      executeTemporal: (s, d) => durable.executeTemporal(s, d),
      finish: (e) => durable.finish(e),
    };
  };
}

describe('ADR-079 D1: respond.then against PostgreSQL', () => {
  it('response → each element governed (proposal, policy, receipt, observation) → turn closed; one model call', async () => {
    const calls = handlerCalls();
    const taskId = await createTask('d1-happy');
    const w = await worker({ script: [respondThen('listo, quedó anotado', [set('d1-a', 'x'), set('d1-b', 'y')]), respond('never asked')], capabilities: actionCapabilities(platform.pool, { calls }) });
    const cycle = await runToEnd(w);
    expect(cycle.outcome).toMatchObject({ kind: 'terminated', termination: { reason: 'waiting' } });
    expect(w.provider.callCount).toBe(1);
    expect(await stepSummary(taskId)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'observed', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    const ledger = await ledgerOf(platform.pool, taskId);
    expect(ledger.proposals.map((p) => p.capabilityId)).toEqual([SET_TEST_RECORD_ID, SET_TEST_RECORD_ID]);
    expect(ledger.receipts).toHaveLength(2);
    expect(calls.execute).toBe(2);
    expect(await testRecord(platform.pool, 'd1-a')).toMatchObject({ value: 'x', writeCount: 1 });
    expect(await testRecord(platform.pool, 'd1-b')).toMatchObject({ value: 'y', writeCount: 1 });
    // The element steps carry the snapshot of the call that drafted them.
    const [run] = (await platform.tasks.getTask(taskId)).runs;
    const steps = await stepsOf(platform.pool, run!.runId);
    expect(steps[1]!.contextSnapshotId).toBe(steps[0]!.contextSnapshotId);
    expect((await platform.tasks.getTask(taskId)).task.status).toBe('waiting');
  });

  it('no write budget left: the element is recorded refused (budget_exhausted); the turn still closes', async () => {
    const taskId = await createTask('d1-budget', { maxWrites: 1 });
    const w = await worker({ script: [respondThen('listo', [set('d1-c', 'x'), set('d1-d', 'y')])] });
    await runToEnd(w);
    expect(await stepSummary(taskId)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'refused', 'platform', 'budget_exhausted'],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(await testRecord(platform.pool, 'd1-d')).toBeNull();
    expect((await ledgerOf(platform.pool, taskId)).proposals).toHaveLength(1);
  });

  it('crash between the response and its elements: the next owner runs them once and closes, without the model', async () => {
    const taskId = await createTask('d1-crash-response');
    const a = await dyingWorker({ script: [respondThen('listo', [set('d1-e', 'x'), set('d1-f', 'y')])], wrap: dieAtRecord(2) });
    expect(a.outcome).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    expect(await stepSummary(taskId)).toEqual([['respond', 'recorded', 'model', null]]);

    await expireLease(platform.pool, taskId);
    const b = await worker({ script: [respond('a second reply must never be asked for')] });
    await runToEnd(b);
    expect(b.provider.callCount).toBe(0);
    expect(await stepSummary(taskId)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'observed', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(await testRecord(platform.pool, 'd1-e')).toMatchObject({ writeCount: 1 });
    expect(await testRecord(platform.pool, 'd1-f')).toMatchObject({ writeCount: 1 });
  });

  it('crash after an element took effect but before its answer: recovered from the ledger, never applied twice', async () => {
    const taskId = await createTask('d1-crash-element');
    const a = await dyingWorker({ script: [respondThen('listo', [set('d1-g', 'x'), set('d1-h', 'y')])], loseAnswer: true });
    expect(a.outcome).toEqual({ kind: 'interrupted', cause: 'lease_lost' });
    expect(await testRecord(platform.pool, 'd1-g')).toMatchObject({ writeCount: 1 });

    await expireLease(platform.pool, taskId);
    const b = await worker({ script: [] });
    await runToEnd(b);
    expect(b.provider.callCount).toBe(0);
    expect((await stepSummary(taskId)).map((s) => s.slice(0, 3))).toEqual([
      ['respond', 'recorded', 'model'],
      ['propose_action', 'observed', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['wait', 'recorded', 'platform'],
    ]);
    expect(await testRecord(platform.pool, 'd1-g')).toMatchObject({ value: 'x', writeCount: 1 });
    expect(await testRecord(platform.pool, 'd1-h')).toMatchObject({ value: 'y', writeCount: 1 });
    expect((await ledgerOf(platform.pool, taskId)).receipts).toHaveLength(2);
  });

  it('the definition keeps its replyFirst through registration (durable column)', async () => {
    const stored = await new PostgresAgentDefinitionStore(platform.pool).get(AGENT, 1);
    expect(stored?.replyFirst).toMatchObject({ afterReply: [SET_TEST_RECORD_ID] });
  });
});

describe('ADR-079 D4: replyOnSuccess against PostgreSQL', () => {
  const proposeReply = (recordKey: string, value: string, replyOnSuccess: string, extra: JsonObject = {}): FakeModelStep => ({ type: 'structured', data: { type: 'propose_action', capabilityId: SET_TEST_RECORD_ID, arguments: { recordKey, value, ...extra }, replyOnSuccess } });

  it('receipt-backed success: the text is the turn response (platform step, drafted by the proposal call), the turn closes', async () => {
    const taskId = await createTask('d4-success');
    const w = await worker({ script: [proposeReply('d4-a', 'x', 'Listo, quedó guardado.'), respond('never asked')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(1);
    expect(await stepSummary(taskId)).toEqual([
      ['propose_action', 'observed', 'model', null],
      ['respond', 'recorded', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    const [run] = (await platform.tasks.getTask(taskId)).runs;
    const steps = await stepsOf(platform.pool, run!.runId);
    expect(steps[1]!.decision).toEqual({ type: 'respond', content: 'Listo, quedó guardado.' });
    expect(steps[1]!.contextSnapshotId).toBe(steps[0]!.contextSnapshotId);
  });

  it('a domain rejection (receipt-backed, no effect): the text is discarded and the model decides with the observation', async () => {
    const taskId = await createTask('d4-rejected');
    await platform.pool.query(`insert into platform_test.records (record_key, value, version) values ('d4-b', 'old', 3) on conflict do nothing`);
    const w = await worker({ script: [proposeReply('d4-b', 'x', 'Listo, quedó guardado.', { expectedVersion: 99 }), respond('No se pudo guardar.')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(2);
    const [run] = (await platform.tasks.getTask(taskId)).runs;
    const responses = (await stepsOf(platform.pool, run!.runId)).filter((s) => s.decision?.type === 'respond').map((s) => [s.decision?.type === 'respond' ? s.decision.content : null, s.origin]);
    expect(responses).toEqual([['No se pudo guardar.', 'model']]);
  });

  it('a handoff with its reply: the reply is recorded in the transaction that registers the request; the task is with humans', async () => {
    const taskId = await createTask('d4-handoff');
    const handoff: FakeModelStep = { type: 'structured', data: { type: 'request_handoff', summary: 'needs a person', contextRefs: [], replyOnSuccess: 'Te paso con una persona del equipo.' } };
    const w = await worker({ script: [handoff, respond('never asked')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(1);
    expect(await stepSummary(taskId)).toEqual([
      ['request_handoff', 'recorded', 'model', null],
      ['respond', 'recorded', 'platform', null],
    ]);
    const view = await platform.tasks.getTask(taskId);
    expect(view.task.status).toBe('blocked');
    const humans = await platform.pool.query<{ kind: string; status: string }>('select kind, status from human_requests where task_id = $1', [taskId]);
    expect(humans.rows).toEqual([{ kind: 'handoff', status: 'requested' }]);
  });

  it('a consultation the platform refuses (expiry in the past): no request, no reply; the model decides again', async () => {
    const taskId = await createTask('d4-consult-refused');
    const consult: FakeModelStep = { type: 'structured', data: { type: 'request_consultation', question: 'q?', contextRefs: [], expiresAt: '2020-01-01T00:00:00.000Z', replyOnSuccess: 'Lo consulto y te aviso.' } };
    const w = await worker({ script: [consult, respond('Déjame revisarlo de otra forma.')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(2);
    expect(await stepSummary(taskId)).toEqual([
      ['request_consultation', 'refused', 'model', 'expiry_in_past'],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect((await platform.pool.query('select 1 from human_requests where task_id = $1', [taskId])).rowCount).toBe(0);
  });
});

describe('ADR-079 D3: propose_action.actions against PostgreSQL', () => {
  const referenceable = (pool: Pool) => actionCapabilities(pool, { referenceableOutputFields: ['value', 'version'] });
  const sequence = (actions: unknown[], extra: JsonObject = {}): FakeModelStep => ({ type: 'structured', data: { type: 'propose_action', actions, ...extra } });

  it('each action its own governed proposal, in order; $from filled from the first receipt; then the model', async () => {
    const taskId = await createTask('d3-happy');
    const w = await worker({ capabilities: referenceable(platform.pool), script: [sequence([set('d3-a', 'v-1'), { capabilityId: SET_TEST_RECORD_ID, arguments: { recordKey: 'd3-b', value: { $from: 0, field: 'value' } } }]), respond('listo')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(2);
    expect(await stepSummary(taskId)).toEqual([
      ['propose_action', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'observed', 'platform', null],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(await testRecord(platform.pool, 'd3-b')).toMatchObject({ value: 'v-1', writeCount: 1 });
    const ledger = await ledgerOf(platform.pool, taskId);
    expect(ledger.proposals.map((p) => p.arguments)).toEqual([{ recordKey: 'd3-a', value: 'v-1' }, { recordKey: 'd3-b', value: 'v-1' }]);
  });

  it('with a reply: every action receipt-backed → the reply is the response; one model call', async () => {
    const taskId = await createTask('d3-reply');
    const w = await worker({ capabilities: referenceable(platform.pool), script: [sequence([set('d3-c', 'x'), set('d3-d', 'y')], { replyOnSuccess: 'Quedaron los dos.' }), respond('never asked')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(1);
    expect((await stepSummary(taskId)).map((s) => s.slice(0, 3))).toEqual([
      ['propose_action', 'recorded', 'model'],
      ['propose_action', 'observed', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['respond', 'recorded', 'platform'],
      ['wait', 'recorded', 'platform'],
    ]);
  });

  it('a type mismatch refuses the element before it executes; a rejection stops the rest (skipped)', async () => {
    const taskId = await createTask('d3-stop');
    const w = await worker({
      capabilities: referenceable(platform.pool),
      script: [sequence([set('d3-e', 'x'), { capabilityId: SET_TEST_RECORD_ID, arguments: { recordKey: 'd3-f', value: { $from: 0, field: 'version' } } }, set('d3-g', 'z')], { replyOnSuccess: 'Listo.' }), respond('No se pudo.')],
    });
    await runToEnd(w);
    expect(await stepSummary(taskId)).toEqual([
      ['propose_action', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'refused', 'platform', 'reference_mismatch'],
      ['propose_action', 'refused', 'platform', 'sequence_skipped'],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(await testRecord(platform.pool, 'd3-f')).toBeNull();
    expect(await testRecord(platform.pool, 'd3-g')).toBeNull();
    expect((await ledgerOf(platform.pool, taskId)).proposals).toHaveLength(1);
  });

  it('crash after the first action took effect: the next owner recovers it from the ledger (once) and finishes the sequence', async () => {
    const taskId = await createTask('d3-crash');
    const a = await dyingWorker({
      loseAnswer: true,
      capabilities: referenceable(openPoolFor()),
      script: [sequence([set('d3-h', 'v-9'), { capabilityId: SET_TEST_RECORD_ID, arguments: { recordKey: 'd3-i', value: { $from: 0, field: 'value' } } }], { replyOnSuccess: 'Quedaron.' })],
    });
    expect(a.outcome).toEqual({ kind: 'interrupted', cause: 'lease_lost' });
    await expireLease(platform.pool, taskId);
    const b = await worker({ capabilities: referenceable(platform.pool), script: [] });
    await runToEnd(b);
    expect(b.provider.callCount).toBe(0);
    expect(await testRecord(platform.pool, 'd3-h')).toMatchObject({ value: 'v-9', writeCount: 1 });
    expect(await testRecord(platform.pool, 'd3-i')).toMatchObject({ value: 'v-9', writeCount: 1 });
    expect((await stepSummary(taskId)).map((s) => s.slice(0, 3))).toEqual([
      ['propose_action', 'recorded', 'model'],
      ['propose_action', 'observed', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['respond', 'recorded', 'platform'],
      ['wait', 'recorded', 'platform'],
    ]);
  });
});

/** A pool for capability handlers of a dying worker (closed with the test). */
function openPoolFor(): Pool {
  const pool = openPool(db.url);
  cleanups.push(() => pool.end());
  return pool;
}

describe('ADR-079 D5: read_capability.replyWith against PostgreSQL', () => {
  const MESSAGE_ID = 'platform_test.get_test_message';
  /** A READ whose owner writes the requester-facing message (or withholds it). */
  function withMessage(pool: Pool, message: string | null): CapabilityRegistry {
    const registry = actionCapabilities(pool);
    registry.register({
      definition: {
        capabilityId: MESSAGE_ID, version: 1, description: 'Returns an owner-written message for a synthetic offer. Test-only.', owner: 'platform-test', riskClass: 'READ',
        requiredScopes: ['platform_test.read'], identityRequirement: 'none', confirmationPolicy: 'none', approvalPolicy: 'none', idempotency: 'inherent',
        retryPolicy: { maxAttempts: 1, initialBackoffMs: 0 }, timeoutMs: 1000, freshnessTtlMs: 60_000, auditLevel: 'minimal', messageOutputFields: ['message'],
      },
      input: z.strictObject({ offerKey: z.string() }),
      output: z.strictObject({ offerKey: z.string(), message: z.string().optional() }),
      handler: (input) => Promise.resolve({ offerKey: input.offerKey, ...(message === null ? {} : { message }) }),
    });
    return registry;
  }
  const readWith: FakeModelStep = { type: 'structured', data: { type: 'read_capability', capabilityId: MESSAGE_ID, arguments: { offerKey: 'o-1' }, replyWith: 'message' } };

  it('the owner message is the response, unchanged; one model call; the turn closes', async () => {
    const message = 'Oferta o-1: 2 × Artículo — total $20.000.\n¿Te la confirmo?';
    const taskId = await createTask('d5-message');
    const w = await worker({ capabilities: withMessage(platform.pool, message), script: [readWith, respond('never asked')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(1);
    expect(await stepSummary(taskId)).toEqual([
      ['read_capability', 'observed', 'model', null],
      ['respond', 'recorded', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    const [run] = (await platform.tasks.getTask(taskId)).runs;
    const reply = (await stepsOf(platform.pool, run!.runId))[1]!;
    expect(reply.decision).toEqual({ type: 'respond', content: message });
  });

  it('the same read again while its answer is valid: refused (duplicate_read), nothing runs, the model is told, the turn closes', async () => {
    const plain: FakeModelStep = { type: 'structured', data: { type: 'read_capability', capabilityId: MESSAGE_ID, arguments: { offerKey: 'o-1' } } };
    const taskId = await createTask('dup-read');
    const w = await worker({ capabilities: withMessage(platform.pool, 'm'), script: [plain, plain, respond('Listo.')] });
    await runToEnd(w);
    expect(await stepSummary(taskId)).toEqual([
      ['read_capability', 'observed', 'model', null],
      ['read_capability', 'refused', 'model', 'duplicate_read'],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(w.provider.callCount).toBe(3);
    expect(JSON.stringify(w.provider.requests[2])).toContain('read.not_repeated');
    expect(JSON.stringify(w.provider.requests[1])).not.toContain('read.not_repeated');
  });

  it('the owner withholds the message: nothing is sent; the model decides with the observation', async () => {
    const taskId = await createTask('d5-withheld');
    const w = await worker({ capabilities: withMessage(platform.pool, null), script: [readWith, respond('La oferta no está disponible.')] });
    await runToEnd(w);
    expect(w.provider.callCount).toBe(2);
    expect((await stepSummary(taskId)).map((s) => s.slice(0, 3))).toEqual([
      ['read_capability', 'observed', 'model'],
      ['respond', 'recorded', 'model'],
      ['wait', 'recorded', 'platform'],
    ]);
  });
});

describe('ADR-079 D2: prepared read from the input context against PostgreSQL', () => {
  const PARTICIPANT = { kind: 'user' as const, ref: 'participant-one' };
  const say = (taskId: string, key: string, context?: JsonObject) =>
    platform.temporal.submitInput(taskId, { externalKey: key, content: 'una pregunta', sourceRef: 'test-channel', occurredAt: new Date().toISOString(), ...(context ? { context: context as never } : {}) }, PARTICIPANT, 'd2-it');
  const runsOf = async (taskId: string) => {
    const { runs } = await platform.tasks.getTask(taskId);
    return Promise.all(runs.map(async (r) => (await stepsOf(platform.pool, r.runId)).map((s) => [s.decision?.type ?? null, s.outcome, s.origin])));
  };

  it('the context is durable with its input; the declared READ runs (platform) before the first model call and the model sees it', async () => {
    const taskId = await createTask('d2-read');
    await say(taskId, 'm-1', { page: 'item', factKey: 'platform.name' });
    const stored = await platform.pool.query<{ context: unknown }>('select context from task_inputs where task_id = $1', [taskId]);
    expect(stored.rows).toEqual([{ context: { page: 'item', factKey: 'platform.name' } }]);

    let seen: string[] = [];
    const w = await worker({
      capabilities: actionCapabilities(platform.pool),
      script: sequence([(request) => {
        seen = contextOf(request).observations.map((o) => o.capabilityId);
        return respond('R4');
      }]),
    });
    await runToEnd(w);
    expect(seen).toEqual(['platform_test.get_test_fact']);
    expect(await runsOf(taskId)).toEqual([[
      ['read_capability', 'observed', 'platform'],
      ['respond', 'recorded', 'model'],
      ['wait', 'recorded', 'platform'],
    ]]);
    const observation = await platform.pool.query<{ provenance: { prepared?: unknown }; valid_until: Date | null }>("select provenance, valid_until from observations where task_id = $1 and source_kind = 'capability'", [taskId]);
    expect(observation.rows[0]!.provenance.prepared).toEqual({ argumentsFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(observation.rows[0]!.valid_until).not.toBeNull();
  });

  it('the next turn with the same context reuses the still-valid observation; a turn without context reads nothing', async () => {
    const taskId = await createTask('d2-skip');
    await say(taskId, 'm-1', { factKey: 'platform.name' });
    const w = await worker({ capabilities: actionCapabilities(platform.pool), script: [respond('uno'), respond('dos'), respond('tres')] });
    await runToEnd(w);
    await say(taskId, 'm-2', { factKey: 'platform.name' });
    await runToEnd(w);
    await say(taskId, 'm-3');
    await runToEnd(w);
    expect(await runsOf(taskId)).toEqual([
      [['read_capability', 'observed', 'platform'], ['respond', 'recorded', 'model'], ['wait', 'recorded', 'platform']],
      [['respond', 'recorded', 'model'], ['wait', 'recorded', 'platform']],
      [['respond', 'recorded', 'model'], ['wait', 'recorded', 'platform']],
    ]);
    expect(w.provider.callCount).toBe(3);
  });

  it('an input context the contract refuses (nested value) is rejected at submission', async () => {
    const taskId = await createTask('d2-invalid');
    await expect(say(taskId, 'm-1', { nested: { a: 1 } })).rejects.toThrow();
    // Leave nothing runnable behind for the next test's worker.
    await runToEnd(await worker({ script: [respond('x')] }));
  });
});

describe('ADR-079: a refused action reaches the agent in its next turn', () => {
  it('a then element refused for budget is an episode of the next compiled context (capability, code, reason; no arguments)', async () => {
    const taskId = await createTask('refused-visible', { maxWrites: 1 });
    let episodes: unknown[] = [];
    const w = await worker({
      script: sequence([
        respondThen('listo', [set('rv-a', 'x'), set('rv-b', 'secret-value')]),
        (request) => {
          episodes = Object.values(request.context?.sections ?? {}).flat().map((i) => i.content);
          return respond('ok');
        },
      ]),
    });
    await runToEnd(w);
    await platform.temporal.submitInput(taskId, { externalKey: 'rv-2', content: '¿quedó?', sourceRef: 'test-channel', occurredAt: new Date().toISOString() }, { kind: 'user', ref: 'participant-one' }, 'rv-it');
    await runToEnd(w);
    expect(w.provider.callCount).toBe(2);
    expect(episodes).toContainEqual({ event: 'action.not_executed', capabilityId: SET_TEST_RECORD_ID, code: 'budget_exhausted', text: expect.stringContaining('not executed') });
    expect(JSON.stringify(episodes)).not.toContain('secret-value');
  });
});
