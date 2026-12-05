import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentDefinitionSchema, uuidv7, type ReplyFirstPolicy, type RunStep } from '@r4/contracts';
import {
  AGENT_DECISION_JSON_SCHEMA,
  AgentKernel,
  KernelInterrupt,
  PROTOCOL_INSTRUCTIONS,
  parseAgentDecision,
  protocolInstructionsFor,
  renderModelRequest,
  type CapabilityDescriptor,
  type DecisionValidationContext,
} from '@r4/agent-kernel';
import { DefaultModelGateway, FakeModelProvider, type FakeModelScript, type ModelResponse } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { respond } from '../../support/decisions.js';
import { MemorySession, READ_FACT, WRITE_THING, agentFixture, type MemorySessionOptions } from '../../support/kernel-fixtures.js';

/**
 * ADR-079 F1 — reply first. Every extension is off unless the agent
 * definition declares it (`replyFirst`), and an agent that declares nothing
 * renders and behaves exactly as before.
 */

const NOTE: CapabilityDescriptor = { capabilityId: 'platform_test.note', version: 1, description: 'Synthetic internal record', riskClass: 'REVERSIBLE_WRITE', inputSchema: { type: 'object' } };
const CAPABILITIES = [READ_FACT, WRITE_THING, NOTE];

function kernelWith(script: FakeModelScript) {
  const logger = createSilentLogger();
  const provider = new FakeModelProvider(script);
  return { provider, kernel: new AgentKernel({ gateway: new DefaultModelGateway({ provider, logger }), logger }) };
}

function sessionWith(replyFirst: ReplyFirstPolicy | undefined, options: MemorySessionOptions = {}) {
  return new MemorySession({ capabilities: CAPABILITIES, policy: { maxWriteActions: 5 }, ...options, agent: agentFixture(replyFirst ? { replyFirst } : {}) });
}

async function run(script: FakeModelScript, session: MemorySession) {
  const { kernel, provider } = kernelWith(script);
  const outcome = await kernel.run(session);
  return { outcome, session, provider };
}

function response(structuredData: unknown): ModelResponse {
  return { content: null, toolCalls: [], structuredData, usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop', latencyMs: 1, provider: { providerId: 'fake', modelId: 'fake', requestId: null } };
}

const summary = (session: MemorySession) => session.steps.map((s) => [s.decision?.type ?? null, s.outcome, s.origin, s.error?.code ?? null]);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const AFTER_REPLY: ReplyFirstPolicy = { afterReply: [NOTE.capabilityId] };
const respondThen = (content: string, then: unknown[]) => ({ type: 'structured' as const, data: { type: 'respond', content, then } });
const note = (args: Record<string, unknown>) => ({ capabilityId: NOTE.capabilityId, arguments: args });

describe('ADR-079: an agent that declares nothing is unchanged, byte for byte', () => {
  // Hashes of the protocol text and JSON Schema as they were before ADR-079 (main d740cb7).
  it('the base protocol text and schema are the pre-ADR-079 ones', () => {
    expect(sha(PROTOCOL_INSTRUCTIONS)).toBe('7e2907566e95064c564005ef7831d6e811bd093ab28c0785e442658d551bbca3');
    expect(sha(JSON.stringify(AGENT_DECISION_JSON_SCHEMA))).toBe('90e40b8add2efd505cb747f20828b260e3172c834a59e214143cac049384f54c');
    expect(protocolInstructionsFor(undefined)).toBe(PROTOCOL_INSTRUCTIONS);
  });

  it('a definition without replyFirst parses without the key (same content hash) and renders the base request', async () => {
    const agent = agentFixture();
    expect('replyFirst' in agent).toBe(false);
    const session = sessionWith(undefined);
    const { context } = await session.load();
    const prepared = await session.prepareContext(context);
    if (prepared.kind !== 'ready') throw new Error('context not ready');
    const request = renderModelRequest(context, prepared.context, 1000);
    expect(request.messages).toEqual([{ role: 'system', content: PROTOCOL_INSTRUCTIONS }]);
    expect(request.outputContract).toEqual({ kind: 'json', name: 'agent_decision', schema: AGENT_DECISION_JSON_SCHEMA });
    expect((request.outputContract as { schema: unknown }).schema).toBe(AGENT_DECISION_JSON_SCHEMA);
  });

  it.each([
    ['respond.then', { type: 'respond', content: 'ok', then: [note({})] }],
    ['propose_action.replyOnSuccess', { type: 'propose_action', capabilityId: WRITE_THING.capabilityId, arguments: {}, replyOnSuccess: 'done' }],
    ['propose_action.actions', { type: 'propose_action', actions: [note({})] }],
    ['read_capability.replyWith', { type: 'read_capability', capabilityId: READ_FACT.capabilityId, arguments: {}, replyWith: 'message' }],
    ['request_handoff.replyOnSuccess', { type: 'request_handoff', summary: 's', contextRefs: [], replyOnSuccess: 'te paso' }],
  ])('%s is an unknown key (invalid_decision_schema) without the definition declaring it', (_name, data) => {
    const context: DecisionValidationContext = { capabilities: CAPABILITIES, observationIds: new Set() };
    expect(parseAgentDecision(response(data), context)).toMatchObject({ ok: false, error: { code: 'invalid_decision_schema' } });
  });

  it('a respond without then behaves as before: one model call, the platform wait', async () => {
    const { session, provider } = await run([respond('hola'), respond('never asked')], sessionWith(undefined));
    expect(summary(session)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(provider.callCount).toBe(1);
  });
});

describe('ADR-079 D1: respond.then (parser)', () => {
  const observationId = uuidv7();
  const context: DecisionValidationContext = { capabilities: CAPABILITIES, observationIds: new Set([observationId]), replyFirst: AFTER_REPLY };
  const parse = (data: unknown) => parseAgentDecision(response(data), context);

  it('accepts declared after-reply writes with known evidence', () => {
    expect(parse({ type: 'respond', content: 'listo', then: [{ ...note({ k: 1 }), evidenceRefs: [observationId] }, note({ k: 2 })] })).toMatchObject({ ok: true });
    expect(parse({ type: 'respond', content: 'listo' })).toMatchObject({ ok: true });
    expect(parse({ type: 'respond', content: 'listo', then: [] })).toMatchObject({ ok: false, error: { code: 'invalid_decision_schema' } });
  });

  it.each([
    ['a capability not declared in afterReply', [{ capabilityId: WRITE_THING.capabilityId, arguments: {} }], 'capability_not_permitted'],
    ['a READ capability', [{ capabilityId: READ_FACT.capabilityId, arguments: {} }], 'capability_not_permitted'],
    ['an unknown capability', [{ capabilityId: 'platform_test.nope', arguments: {} }], 'unknown_capability'],
    ['invented evidence', [{ ...note({}), evidenceRefs: [uuidv7()] }], 'unknown_evidence'],
    ['more than 3 elements', [note({}), note({}), note({}), note({})], 'invalid_decision_schema'],
    ['an element with type', [{ type: 'propose_action', ...note({}) }], 'invalid_decision_schema'],
    ['an element with a trusted field', [{ ...note({}), executionKey: 'mine' }], 'invalid_decision_schema'],
    ['a $from reference (only within actions)', [note({ n: { $from: 0, field: 'x' } })], 'invalid_decision_schema'],
  ])('one invalid element invalidates the whole decision: %s', (_name, then, code) => {
    expect(parse({ type: 'respond', content: 'listo', then: [note({ ok: true }), ...then] })).toMatchObject({ ok: false, error: { code } });
  });

  it('the protocol text names the declared capabilities, and the schema admits then', () => {
    const text = protocolInstructionsFor(AFTER_REPLY);
    expect(text.startsWith(PROTOCOL_INSTRUCTIONS)).toBe(true);
    expect(text).toContain('"then"');
    expect(text).toContain(NOTE.capabilityId);
  });

  it('a definition declaring afterReply validates its list', () => {
    const base = agentFixture();
    expect(() => agentDefinitionSchema.parse({ ...base, replyFirst: { afterReply: [] } })).toThrow();
    expect(() => agentDefinitionSchema.parse({ ...base, replyFirst: { afterReply: ['Not An Id'] } })).toThrow();
    expect(() => agentDefinitionSchema.parse({ ...base, replyFirst: { unknown: true } })).toThrow();
    expect(agentDefinitionSchema.parse({ ...base, replyFirst: AFTER_REPLY }).replyFirst).toEqual(AFTER_REPLY);
  });
});

describe('ADR-079 D1: respond.then (kernel)', () => {
  it('records the response, runs each element as a governed platform proposal, then closes the turn — one model call', async () => {
    const { session, provider, outcome } = await run([respondThen('listo', [note({ k: 1 }), note({ k: 2 })]), respond('never asked')], sessionWith(AFTER_REPLY));
    expect(summary(session)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'observed', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(provider.callCount).toBe(1);
    expect(session.actions).toEqual([
      { type: 'propose_action', capabilityId: NOTE.capabilityId, arguments: { k: 1 } },
      { type: 'propose_action', capabilityId: NOTE.capabilityId, arguments: { k: 2 } },
    ]);
    // Each element is its own proposal, drafted by the response's model call, token-free.
    const [response, first, second] = session.steps;
    expect(first!.proposalId).not.toBe(second!.proposalId);
    expect([first!.contextSnapshotId, second!.contextSnapshotId]).toEqual([response!.contextSnapshotId, response!.contextSnapshotId]);
    expect(first!.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    // The turn closes against the snapshot that drafted the response.
    expect(session.waitHorizons).toEqual([response!.contextSnapshotId]);
    expect(outcome).toMatchObject({ kind: 'terminated', termination: { reason: 'waiting' } });
  });

  it('a rejected or failed element leaves its observation; no retry, no model call, no second reply', async () => {
    let calls = 0;
    const session = sessionWith(AFTER_REPLY, { action: () => (++calls === 1 ? { outcome: 'rejected', errorCode: 'policy_denied' } : { outcome: 'failed', errorCode: 'write_execution_failure' }) });
    const { provider } = await run([respondThen('listo', [note({ k: 1 }), note({ k: 2 })]), respond('never asked')], session);
    expect(summary(session).map((s) => s[1])).toEqual(['recorded', 'observed', 'observed', 'recorded']);
    expect(session.observations.map((o) => o.outcome)).toEqual(['rejected', 'failed']);
    expect(provider.callCount).toBe(1);
    expect(session.steps.filter((s) => s.decision?.type === 'respond')).toHaveLength(1);
  });

  it('write budget: an element past it is recorded refused (budget_exhausted), nothing executes; the response already went out', async () => {
    const session = sessionWith(AFTER_REPLY, { policy: { maxWriteActions: 1 } });
    const { provider } = await run([respondThen('listo', [note({ k: 1 }), note({ k: 2 })])], session);
    expect(summary(session)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'refused', 'platform', 'budget_exhausted'],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(session.steps[2]!.proposalId).toBeNull();
    expect(session.actions).toHaveLength(1);
    expect(provider.callCount).toBe(1);
  });

  it('an element that requires approval suspends the run there (governed like any proposal); nothing else runs', async () => {
    const session = sessionWith(AFTER_REPLY, { action: () => ({ suspend: { reason: 'approval_required', code: 'needs_human', message: 'approval', details: null } }) });
    const { outcome, provider } = await run([respondThen('listo', [note({ k: 1 }), note({ k: 2 })])], session);
    expect(outcome).toMatchObject({ kind: 'terminated', termination: { reason: 'approval_required' } });
    expect(session.actions).toHaveLength(1);
    expect(provider.callCount).toBe(1);
  });
});

describe('ADR-079 D1: recovery between the response and the turn close', () => {
  it('a worker that dies after recording the response: the next one runs the elements once and closes, without the model', async () => {
    const session = sessionWith(AFTER_REPLY);
    // Worker A records the response, then dies before the first element exists.
    const first = kernelWith([respondThen('listo', [note({ k: 1 }), note({ k: 2 })])]);
    const original = session.recordStep.bind(session);
    let recorded = 0;
    session.recordStep = (record) => (++recorded === 2 ? Promise.reject(new KernelInterrupt('unavailable')) : original(record));
    expect(await first.kernel.run(session)).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    expect(summary(session)).toEqual([['respond', 'recorded', 'model', null]]);
    session.recordStep = original;

    const second = kernelWith([respond('a second reply must never be asked for')]);
    await second.kernel.run(session);
    expect(second.provider.callCount).toBe(0);
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['respond', 'recorded', 'model'],
      ['propose_action', 'observed', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['wait', 'recorded', 'platform'],
    ]);
    expect(session.actions).toHaveLength(2);
  });

  it('a worker that dies mid-element: the pending proposal is resolved from its ledger, never executed twice', async () => {
    const session = sessionWith(AFTER_REPLY);
    session.failNext.executeAction = new KernelInterrupt('unavailable');
    const first = kernelWith([respondThen('listo', [note({ k: 1 }), note({ k: 2 })])]);
    expect(await first.kernel.run(session)).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['respond', 'recorded', 'model'],
      ['propose_action', 'pending', 'platform'],
    ]);

    const second = kernelWith([]);
    await second.kernel.run(session);
    expect(second.provider.callCount).toBe(0);
    expect(session.actions.map((a) => a.arguments)).toEqual([{ k: 1 }, { k: 2 }]);
    expect(session.steps.map((s) => s.iteration)).toEqual([1, 2, 3, 4]);
    expect(session.steps.at(-1)!.decision?.type).toBe('wait');
  });

  it('the state of a run whose response and elements are all recorded is a turn to close (nothing owed)', async () => {
    const session = sessionWith(AFTER_REPLY);
    await run([respondThen('listo', [note({ k: 1 })])], session);
    const steps: RunStep[] = session.steps.slice(0, 2);
    const resumed = sessionWith(AFTER_REPLY);
    resumed.steps.push(...steps);
    const { turnResponse, platformStep } = await resumed.load();
    expect(platformStep).toBeNull();
    expect(turnResponse?.step.stepId).toBe(steps[0]!.stepId);
  });
});

const REPLY: ReplyFirstPolicy = { afterReply: [NOTE.capabilityId], replyOnSuccess: [WRITE_THING.capabilityId] };
const proposeReply = (args: Record<string, unknown>, replyOnSuccess: string, then?: unknown[]) => ({ type: 'structured' as const, data: { type: 'propose_action', capabilityId: WRITE_THING.capabilityId, arguments: args, replyOnSuccess, ...(then ? { then } : {}) } });
const said = (session: MemorySession) => session.steps.filter((s) => s.decision?.type === 'respond' && s.outcome === 'recorded').map((s) => [(s.decision as { content: string }).content, s.origin]);

describe('ADR-079 D4: replyOnSuccess (parser)', () => {
  const context: DecisionValidationContext = { capabilities: CAPABILITIES, observationIds: new Set(), replyFirst: REPLY };
  const parse = (data: unknown, replyFirst: ReplyFirstPolicy = REPLY) => parseAgentDecision(response(data), { ...context, replyFirst });
  const single = { type: 'propose_action', capabilityId: WRITE_THING.capabilityId, arguments: {} };

  it('admits a declared capability, with or without then', () => {
    expect(parse({ ...single, replyOnSuccess: 'te la envié' })).toMatchObject({ ok: true });
    expect(parse({ ...single, replyOnSuccess: 'te la envié', then: [note({})] })).toMatchObject({ ok: true });
  });

  it('handoff and consultation always admit it once replyOnSuccess is declared (even empty)', () => {
    expect(parse({ type: 'request_handoff', summary: 's', contextRefs: [], replyOnSuccess: 'te paso' }, { replyOnSuccess: [] })).toMatchObject({ ok: true });
    expect(parse({ type: 'request_consultation', question: 'q', contextRefs: [], replyOnSuccess: 'lo consulto' }, { replyOnSuccess: [] })).toMatchObject({ ok: true });
    expect(parse({ type: 'request_handoff', summary: 's', contextRefs: [], replyOnSuccess: 'te paso' }, AFTER_REPLY)).toMatchObject({ ok: false, error: { code: 'invalid_decision_schema' } });
  });

  it.each([
    ['a capability not declared for it', { type: 'propose_action', capabilityId: NOTE.capabilityId, arguments: {}, replyOnSuccess: 'listo' }, 'capability_not_permitted'],
    ['then without replyOnSuccess on a proposal', { ...single, then: [note({})] }, 'invalid_decision_schema'],
    ['an empty text', { ...single, replyOnSuccess: '  ' }, 'invalid_decision_schema'],
    ['then on a handoff', { type: 'request_handoff', summary: 's', contextRefs: [], replyOnSuccess: 'te paso', then: [note({})] }, 'invalid_decision_schema'],
    ['a then element not declared', { ...single, replyOnSuccess: 'listo', then: [{ capabilityId: WRITE_THING.capabilityId, arguments: {} }] }, 'capability_not_permitted'],
  ])('rejects %s', (_name, data, code) => {
    expect(parse(data)).toMatchObject({ ok: false, error: { code } });
  });

  it('then is not admitted on a proposal when only replyOnSuccess is declared', () => {
    expect(parse({ ...single, replyOnSuccess: 'listo', then: [note({})] }, { replyOnSuccess: [WRITE_THING.capabilityId] })).toMatchObject({ ok: false, error: { code: 'invalid_decision_schema' } });
  });

  it('the protocol text documents it with the admitted capabilities', () => {
    const text = protocolInstructionsFor(REPLY);
    expect(text).toContain('"replyOnSuccess"');
    expect(text).toContain(`Proposals admit it only for: ${WRITE_THING.capabilityId}.`);
  });
});

describe('ADR-079 D4: replyOnSuccess (kernel)', () => {
  it('the action succeeds with a receipt: the text is recorded verbatim as the response (platform), the turn closes; one model call', async () => {
    const { session, provider } = await run([proposeReply({ v: 1 }, 'Te la envié a tu correo.'), respond('never asked')], sessionWith(REPLY));
    expect(summary(session)).toEqual([
      ['propose_action', 'observed', 'model', null],
      ['respond', 'recorded', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(said(session)).toEqual([['Te la envié a tu correo.', 'platform']]);
    expect(session.steps[1]!.contextSnapshotId).toBe(session.steps[0]!.contextSnapshotId);
    expect(session.waitHorizons).toEqual([session.steps[0]!.contextSnapshotId]);
    expect(provider.callCount).toBe(1);
  });

  it('then follows the reply', async () => {
    const { session, provider } = await run([proposeReply({ v: 1 }, 'Listo.', [note({ k: 1 })])], sessionWith(REPLY));
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['propose_action', 'observed', 'model'],
      ['respond', 'recorded', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['wait', 'recorded', 'platform'],
    ]);
    expect(session.actions.map((a) => a.capabilityId)).toEqual([WRITE_THING.capabilityId, NOTE.capabilityId]);
    expect(provider.callCount).toBe(1);
  });

  it.each([
    ['denied', { outcome: 'rejected' as const, errorCode: 'policy_denied' }],
    ['rejected by the domain', { outcome: 'rejected' as const, errorCode: 'action_rejected' }],
    ['failed', { outcome: 'failed' as const, errorCode: 'write_execution_failure' }],
  ])('the action is %s: the text is discarded unsent, then elements too, and the model is asked with the observation', async (_name, produced) => {
    const session = sessionWith(REPLY, { action: () => produced });
    const { provider } = await run([proposeReply({ v: 1 }, 'Te la envié.', [note({ k: 1 })]), respond('No pude enviarla.')], session);
    expect(said(session)).toEqual([['No pude enviarla.', 'model']]);
    expect(session.actions).toHaveLength(1);
    expect(provider.callCount).toBe(2);
  });

  it('the action awaits approval: the run is suspended, nothing is sent', async () => {
    const session = sessionWith(REPLY, { action: () => ({ suspend: { reason: 'approval_required', code: 'needs_human', message: 'approval', details: null } }) });
    const { outcome, provider } = await run([proposeReply({ v: 1 }, 'Te la envié.')], session);
    expect(outcome).toMatchObject({ termination: { reason: 'approval_required' } });
    expect(said(session)).toEqual([]);
    expect(provider.callCount).toBe(1);
  });

  it('a handoff carries its reply: recorded with the request (platform step); one model call', async () => {
    const handoff = { type: 'structured' as const, data: { type: 'request_handoff', summary: 'needs a person', contextRefs: [], replyOnSuccess: 'Te paso con una persona del equipo.' } };
    const { session, provider } = await run([handoff, respond('never asked')], sessionWith(REPLY));
    expect(summary(session)).toEqual([
      ['request_handoff', 'recorded', 'model', null],
      ['respond', 'recorded', 'platform', null],
    ]);
    expect(provider.callCount).toBe(1);
  });

  it('a consultation that does not pause: its reply ends the turn like a response', async () => {
    const consult = { type: 'structured' as const, data: { type: 'request_consultation', question: 'q?', contextRefs: [], replyOnSuccess: 'Lo consulto y te aviso.' } };
    const { session, provider } = await run([consult, respond('never asked')], sessionWith(REPLY, { consultationsWithoutPause: true }));
    expect(summary(session)).toEqual([
      ['request_consultation', 'recorded', 'model', null],
      ['respond', 'recorded', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(provider.callCount).toBe(1);
  });

  it('crash after the action is observed, before its reply: the next worker records the reply once, without the model', async () => {
    const session = sessionWith(REPLY);
    const original = session.recordStep.bind(session);
    let recorded = 0;
    session.recordStep = (record) => (++recorded === 2 ? Promise.reject(new KernelInterrupt('unavailable')) : original(record));
    const first = kernelWith([proposeReply({ v: 1 }, 'Te la envié.')]);
    expect(await first.kernel.run(session)).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    session.recordStep = original;
    const second = kernelWith([]);
    await second.kernel.run(session);
    expect(second.provider.callCount).toBe(0);
    expect(said(session)).toEqual([['Te la envié.', 'platform']]);
    expect(session.actions).toHaveLength(1);
  });
});
