import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CapabilityRegistry } from '@r4/capability-runtime';
import { agentDefinitionSchema, inputSubmissionSchema, uuidv7, type JsonValue, type ReplyFirstPolicy, type RunStep } from '@r4/contracts';
import {
  AGENT_DECISION_JSON_SCHEMA,
  AgentKernel,
  KernelInterrupt,
  PROTOCOL_INSTRUCTIONS,
  RESPOND_ONLY_NOTICE,
  parseAgentDecision,
  protocolInstructionsFor,
  renderModelRequest,
  type CapabilityDescriptor,
  type DecisionValidationContext,
} from '@r4/agent-kernel';
import { DefaultModelGateway, FakeModelProvider, type FakeModelScript, type ModelResponse } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { contextOf, read, respond } from '../../support/decisions.js';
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

const CREATE: CapabilityDescriptor = { capabilityId: 'platform_test.create_thing', version: 1, description: 'Synthetic create', riskClass: 'REVERSIBLE_WRITE', inputSchema: { type: 'object' }, referenceableOutputFields: ['number', 'count'] };
const SEND: CapabilityDescriptor = { capabilityId: 'platform_test.send_thing', version: 1, description: 'Synthetic send', riskClass: 'EXTERNAL_COMMUNICATION', inputSchema: { type: 'object', properties: { number: { type: 'string' }, to: { type: 'string' } } } };
const SEQ_CAPS = [...CAPABILITIES, CREATE, SEND];
const SEQUENCES: ReplyFirstPolicy = { afterReply: [NOTE.capabilityId], replyOnSuccess: [SEND.capabilityId], actionSequences: true };
const seqSession = (options: MemorySessionOptions = {}) => sessionWith(SEQUENCES, { capabilities: SEQ_CAPS, ...options });
const created = (number: JsonValue = 'N-1') => (decision: { capabilityId: string }): { outcome: 'succeeded'; payload: JsonValue } =>
  decision.capabilityId === CREATE.capabilityId ? { outcome: 'succeeded' as const, payload: { result: { number, count: 2 } } } : { outcome: 'succeeded' as const, payload: { result: { sent: true } } };
const sequenceOf = (actions: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'structured' as const, data: { type: 'propose_action', actions, ...extra } });
const createThing = { capabilityId: CREATE.capabilityId, arguments: { name: 'x' } };
const sendThing = (number: unknown = { $from: 0, field: 'number' }) => ({ capabilityId: SEND.capabilityId, arguments: { number, to: 'someone' } });

describe('ADR-079 D3: propose_action.actions and $from (parser)', () => {
  const context: DecisionValidationContext = { capabilities: SEQ_CAPS, observationIds: new Set(), replyFirst: SEQUENCES };
  const parse = (data: unknown) => parseAgentDecision(response(data), context);

  it('accepts a sequence with a reference to a declared referenceable field, and a reply admitted by its last action', () => {
    expect(parse({ type: 'propose_action', actions: [createThing, sendThing()] })).toMatchObject({ ok: true });
    expect(parse({ type: 'propose_action', actions: [createThing, sendThing()], replyOnSuccess: 'Te la envié.', then: [note({})] })).toMatchObject({ ok: true });
    // The record listed last instead of in `then`: the reply is still about the send.
    expect(parse({ type: 'propose_action', actions: [createThing, sendThing(), note({})], replyOnSuccess: 'Te la envié.' })).toMatchObject({ ok: true });
  });

  it.each([
    ['both forms at once', { type: 'propose_action', capabilityId: CREATE.capabilityId, arguments: {}, actions: [createThing] }, 'invalid_decision_schema'],
    ['more than 3 actions', { type: 'propose_action', actions: [createThing, createThing, createThing, createThing] }, 'invalid_decision_schema'],
    ['an empty sequence', { type: 'propose_action', actions: [] }, 'invalid_decision_schema'],
    ['a forward reference', { type: 'propose_action', actions: [sendThing({ $from: 1, field: 'number' }), createThing] }, 'invalid_decision_schema'],
    ['a self reference', { type: 'propose_action', actions: [createThing, sendThing({ $from: 1, field: 'number' })] }, 'invalid_decision_schema'],
    ['a field not declared referenceable', { type: 'propose_action', actions: [createThing, sendThing({ $from: 0, field: 'secret' })] }, 'invalid_decision_schema'],
    ['a malformed reference', { type: 'propose_action', actions: [createThing, sendThing({ $from: 0, field: 'number', extra: 1 })] }, 'invalid_decision_schema'],
    ['a READ element', { type: 'propose_action', actions: [{ capabilityId: READ_FACT.capabilityId, arguments: {} }] }, 'capability_not_permitted'],
    ['an unknown element capability', { type: 'propose_action', actions: [{ capabilityId: 'platform_test.nope', arguments: {} }] }, 'unknown_capability'],
    ['a reply whose last action does not admit it', { type: 'propose_action', actions: [sendThing('N-1'), createThing], replyOnSuccess: 'listo' }, 'capability_not_permitted'],
    ['the same closed by a record', { type: 'propose_action', actions: [createThing, note({})], replyOnSuccess: 'listo' }, 'capability_not_permitted'],
    ['a reply to records only', { type: 'propose_action', actions: [note({})], replyOnSuccess: 'listo' }, 'capability_not_permitted'],
  ])('rejects %s (nothing is recorded)', (_name, data, code) => {
    expect(parse(data)).toMatchObject({ ok: false, error: { code } });
  });

  it('without actionSequences the field is unknown', () => {
    expect(parseAgentDecision(response({ type: 'propose_action', actions: [createThing] }), { ...context, replyFirst: REPLY })).toMatchObject({ ok: false, error: { code: 'invalid_decision_schema' } });
  });

  it('the protocol text lists the referenceable fields', () => {
    expect(protocolInstructionsFor(SEQUENCES, SEQ_CAPS)).toContain(`${CREATE.capabilityId}: number, count`);
  });
});

describe('ADR-079 D3: propose_action.actions (kernel)', () => {
  it('runs each action as its own platform proposal, in order, resolving $from from the receipt result; then the model is asked', async () => {
    const session = seqSession({ action: created('N-7') });
    const { provider } = await run([sequenceOf([createThing, sendThing()]), respond('listo')], session);
    expect(summary(session)).toEqual([
      ['propose_action', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'observed', 'platform', null],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(session.steps[0]!.proposalId).toBeNull();
    expect(session.actions).toEqual([
      { type: 'propose_action', capabilityId: CREATE.capabilityId, arguments: { name: 'x' } },
      { type: 'propose_action', capabilityId: SEND.capabilityId, arguments: { number: 'N-7', to: 'someone' } },
    ]);
    expect(provider.callCount).toBe(2);
  });

  it('with replyOnSuccess and every action receipt-backed: the reply is the response, one model call', async () => {
    const session = seqSession({ action: created() });
    const { provider } = await run([sequenceOf([createThing, sendThing()], { replyOnSuccess: 'Te la envié a tu correo.', then: [note({ k: 1 })] })], session);
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['propose_action', 'recorded', 'model'],
      ['propose_action', 'observed', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['respond', 'recorded', 'platform'],
      ['propose_action', 'observed', 'platform'],
      ['wait', 'recorded', 'platform'],
    ]);
    expect(said(session)).toEqual([['Te la envié a tu correo.', 'platform']]);
    expect(provider.callCount).toBe(1);
  });

  it('the first rejection stops the rest: recorded skipped, never executed; the reply is discarded and the model asked', async () => {
    const session = seqSession({ action: (d) => (d.capabilityId === CREATE.capabilityId ? { outcome: 'rejected', errorCode: 'policy_denied' } : { outcome: 'succeeded' }) });
    const { provider } = await run([sequenceOf([createThing, sendThing(), sendThing('N-2')], { replyOnSuccess: 'Te la envié.' }), respond('No pude.')], session);
    expect(summary(session)).toEqual([
      ['propose_action', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'refused', 'platform', 'sequence_skipped'],
      ['propose_action', 'refused', 'platform', 'sequence_skipped'],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(session.actions).toHaveLength(1);
    expect(said(session)).toEqual([['No pude.', 'model']]);
    expect(provider.callCount).toBe(2);
  });

  it.each([
    ['of another type', created(42)],
    ['absent from the result', () => ({ outcome: 'succeeded' as const, payload: { result: {} } })],
  ])('a $from value %s: the element is refused (reference_mismatch) before it executes', async (_name, action) => {
    const session = seqSession({ action });
    await run([sequenceOf([createThing, sendThing()]), respond('No pude.')], session);
    expect(summary(session).slice(0, 3)).toEqual([
      ['propose_action', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'refused', 'platform', 'reference_mismatch'],
    ]);
    expect(session.actions).toHaveLength(1);
  });

  it('an action that requires approval stops the sequence there (run suspended); nothing after it is recorded', async () => {
    const session = seqSession({ action: () => ({ suspend: { reason: 'approval_required', code: 'needs_human', message: 'approval', details: null } }) });
    const { outcome, provider } = await run([sequenceOf([createThing, sendThing()], { replyOnSuccess: 'Te la envié.' })], session);
    expect(outcome).toMatchObject({ termination: { reason: 'approval_required' } });
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['propose_action', 'recorded', 'model'],
      ['propose_action', 'pending', 'platform'],
    ]);
    expect(said(session)).toEqual([]);
    expect(provider.callCount).toBe(1);
  });

  it('each action is one write: past the budget an element is refused and the rest skipped', async () => {
    const session = seqSession({ action: created(), policy: { maxWriteActions: 1 } });
    await run([sequenceOf([createThing, sendThing(), sendThing('N-2')]), respond('No pude.')], session);
    expect(summary(session).slice(1, 4).map((s) => [s[1], s[3]])).toEqual([
      ['observed', null],
      ['refused', 'budget_exhausted'],
      ['refused', 'sequence_skipped'],
    ]);
    expect(session.actions).toHaveLength(1);
  });

  it('crash mid-sequence: the next worker resolves the pending element from its ledger and finishes; nothing runs twice', async () => {
    const session = seqSession({ action: created() });
    const original = session.executeAction.bind(session);
    let calls = 0;
    session.executeAction = (step, decision) => (++calls === 2 ? Promise.reject(new KernelInterrupt('unavailable')) : original(step, decision));
    const first = kernelWith([sequenceOf([createThing, sendThing()], { replyOnSuccess: 'Te la envié.' })]);
    expect(await first.kernel.run(session)).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    session.executeAction = original;
    const second = kernelWith([]);
    await second.kernel.run(session);
    expect(second.provider.callCount).toBe(0);
    expect(session.actions.map((a) => a.capabilityId)).toEqual([CREATE.capabilityId, SEND.capabilityId]);
    expect(said(session)).toEqual([['Te la envié.', 'platform']]);
  });
});

describe('ADR-079: what a capability declares about its output', () => {
  const write = (extra: Record<string, unknown>) => ({
    definition: {
      capabilityId: 'platform_test.declared', version: 1, description: 'd', owner: 'platform-test', riskClass: 'REVERSIBLE_WRITE' as const, requiredScopes: ['platform_test.write'],
      identityRequirement: 'none' as const, confirmationPolicy: 'none' as const, approvalPolicy: 'none' as const, idempotency: 'key_required' as const,
      retryPolicy: { maxAttempts: 1, initialBackoffMs: 0 }, timeoutMs: 1000, freshnessTtlMs: null, auditLevel: 'full' as const, ...extra,
    },
    recovery: 'idempotent_replay' as const,
    input: z.strictObject({ name: z.string() }),
    output: z.strictObject({ number: z.string(), total: z.number() }),
    execute: () => Promise.resolve({ status: 'applied' as const, result: { number: 'N', total: 1 } }),
  });

  it('referenceable fields must be properties of the output schema', () => {
    expect(new CapabilityRegistry().registerWrite(write({ referenceableOutputFields: ['number'] })).referenceableOutputFields).toEqual(['number']);
    expect(() => new CapabilityRegistry().registerWrite(write({ referenceableOutputFields: ['missing'] }))).toThrow(/not a property of the output schema/);
  });

  it('a capability that declares nothing keeps its definition unchanged (no new keys)', () => {
    expect(Object.keys(new CapabilityRegistry().registerWrite(write({})))).not.toContain('referenceableOutputFields');
  });
});

const OFFER: CapabilityDescriptor = { capabilityId: 'platform_test.get_offer', version: 1, description: 'Synthetic read with an owner message', riskClass: 'READ', inputSchema: { type: 'object' }, messageOutputFields: ['message'] };
const REPLY_WITH: ReplyFirstPolicy = { replyWith: true };
const offerSession = (read: MemorySessionOptions['read']) => sessionWith(REPLY_WITH, { capabilities: [...CAPABILITIES, OFFER], ...(read ? { read } : {}) });
const readWith = (replyWith = 'message') => ({ type: 'structured' as const, data: { type: 'read_capability', capabilityId: OFFER.capabilityId, arguments: { id: 1 }, replyWith } });

describe('ADR-079 D5: read_capability.replyWith', () => {
  const context: DecisionValidationContext = { capabilities: [...CAPABILITIES, OFFER], observationIds: new Set(), replyFirst: REPLY_WITH };

  it('parser: only a field the capability declares as a message', () => {
    expect(parseAgentDecision(response(readWith().data), context)).toMatchObject({ ok: true });
    expect(parseAgentDecision(response(readWith('total').data), context)).toMatchObject({ ok: false, error: { code: 'capability_not_permitted' } });
    expect(parseAgentDecision(response({ type: 'read_capability', capabilityId: READ_FACT.capabilityId, arguments: {}, replyWith: 'message' }), context)).toMatchObject({ ok: false, error: { code: 'capability_not_permitted' } });
    expect(protocolInstructionsFor(REPLY_WITH, [OFFER])).toContain(`${OFFER.capabilityId}: message`);
  });

  it('the read returns the field: it is the response, byte for byte (platform), and the turn closes; one model call', async () => {
    const message = 'Oferta: 1 × Artículo — $10.000\n¿La confirmo?  ';
    const trimmedOwner = message.trim();
    const session = offerSession(() => ({ outcome: 'succeeded', payload: { message: trimmedOwner, total: 10 } }));
    const { provider } = await run([readWith(), respond('never asked')], session);
    expect(summary(session)).toEqual([
      ['read_capability', 'observed', 'model', null],
      ['respond', 'recorded', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(said(session)).toEqual([[trimmedOwner, 'platform']]);
    expect(provider.callCount).toBe(1);
  });

  it.each([
    ['the field is absent (e.g. the offer is blocked)', () => ({ outcome: 'succeeded' as const, payload: { total: 10 } })],
    ['the read failed', () => ({ outcome: 'failed' as const, payload: null })],
    ['the field is not a string', () => ({ outcome: 'succeeded' as const, payload: { message: 42 } })],
    ['the field would be altered by recording (surrounding spaces)', () => ({ outcome: 'succeeded' as const, payload: { message: ' hola ' } })],
  ])('%s: nothing is sent; the model is asked with the observation', async (_name, read) => {
    const session = offerSession(read);
    const { provider } = await run([readWith(), respond('Te cuento otra cosa.')], session);
    expect(said(session)).toEqual([['Te cuento otra cosa.', 'model']]);
    expect(provider.callCount).toBe(2);
  });

  it('crash after the read is observed, before the reply: the next worker records it once, without the model', async () => {
    const session = offerSession(() => ({ outcome: 'succeeded', payload: { message: 'Oferta lista.' } }));
    const original = session.recordStep.bind(session);
    let recorded = 0;
    session.recordStep = (record) => (++recorded === 2 ? Promise.reject(new KernelInterrupt('unavailable')) : original(record));
    expect(await kernelWith([readWith()]).kernel.run(session)).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    session.recordStep = original;
    const second = kernelWith([]);
    await second.kernel.run(session);
    expect(second.provider.callCount).toBe(0);
    expect(said(session)).toEqual([['Oferta lista.', 'platform']]);
    expect(session.reads).toHaveLength(1);
  });

  it('capability contract: a message field must be a string output property', () => {
    const read = (messageOutputFields: string[]) => ({
      definition: {
        capabilityId: 'platform_test.offer', version: 1, description: 'd', owner: 'platform-test', riskClass: 'READ' as const, requiredScopes: ['platform_test.read'],
        identityRequirement: 'none' as const, confirmationPolicy: 'none' as const, approvalPolicy: 'none' as const, idempotency: 'inherent' as const,
        retryPolicy: { maxAttempts: 1, initialBackoffMs: 0 }, timeoutMs: 1000, freshnessTtlMs: null, auditLevel: 'minimal' as const, messageOutputFields,
      },
      input: z.strictObject({}),
      output: z.strictObject({ message: z.string().optional(), total: z.number() }),
      handler: () => Promise.resolve({ total: 1 }),
    });
    expect(new CapabilityRegistry().register(read(['message'])).messageOutputFields).toEqual(['message']);
    expect(() => new CapabilityRegistry().register(read(['total']))).toThrow(/not a string property/);
  });
});

const PREPARE: ReplyFirstPolicy = { prepare: { capabilityId: READ_FACT.capabilityId, arguments: { factKey: { $context: 'itemKey' }, detail: 'brief' } } };
const prepSession = (options: MemorySessionOptions = {}) => sessionWith(PREPARE, { inputContext: { page: 'item', itemKey: 'k-42' }, ...options });

describe('a read already answered in this run is not repeated (duplicate_read)', () => {
  const twice = [read(READ_FACT.capabilityId, { factKey: 'a', detail: 'x' }), read(READ_FACT.capabilityId, { detail: 'x', factKey: 'a' }), respond('hola')];

  it('the identical read (same arguments, any key order) is refused, nothing runs, and the turn goes on', async () => {
    const { session, provider } = await run(twice, sessionWith(AFTER_REPLY));
    expect(summary(session)).toEqual([
      ['read_capability', 'observed', 'model', null],
      ['read_capability', 'refused', 'model', 'duplicate_read'],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(session.reads).toHaveLength(1);
    expect(session.steps[1]!.error?.message).toContain(session.observations[0]!.observationId);
    expect(provider.callCount).toBe(3);
  });

  it('from the second refusal the model is shown only respond (2026-12-09 exam loop); after one it stays free', async () => {
    const same = read(READ_FACT.capabilityId, { factKey: 'a' });
    const { session, provider } = await run([same, same, same, respond('hola')], sessionWith(AFTER_REPLY));
    expect(summary(session).map((s) => s[1])).toEqual(['observed', 'refused', 'refused', 'recorded', 'recorded']);
    const types = (i: number) => JSON.stringify(provider.requests[i]!.outputContract);
    const notice = (i: number) => provider.requests[i]!.messages.some((m) => m.content === RESPOND_ONLY_NOTICE);
    // calls 1–3 (no refusal, then one): every decision type; call 4 (two refusals): respond only, with its "then".
    for (const i of [0, 1, 2]) expect([types(i).includes('"read_capability"'), notice(i)]).toEqual([true, false]);
    expect([types(3).includes('"read_capability"'), types(3).includes('"respond"'), types(3).includes('"then"'), notice(3)]).toEqual([false, true, true, true]);
  });

  it('runs again when the arguments differ, the answer expired or failed, or the agent has no replyFirst', async () => {
    const other = await run([read(READ_FACT.capabilityId, { factKey: 'a' }), read(READ_FACT.capabilityId, { factKey: 'b' }), respond('hola')], sessionWith(AFTER_REPLY));
    expect(other.session.reads).toHaveLength(2);
    const expired = await run(twice, sessionWith(AFTER_REPLY, { read: () => ({ outcome: 'succeeded', payload: {}, validUntil: '2025-12-31T23:59:00.000Z' }) }));
    expect(expired.session.reads).toHaveLength(2);
    const failed = await run(twice, sessionWith(AFTER_REPLY, { read: () => ({ outcome: 'failed', payload: null, errorCode: 'timeout' }) }));
    expect(failed.session.reads).toHaveLength(2);
    const plain = await run(twice, sessionWith(undefined));
    expect(plain.session.reads).toHaveLength(2);
  });
});

describe('ADR-079 D2: prepared read from the input context', () => {
  it('runs the declared READ (platform) before the first model call; the model sees its observation', async () => {
    const session = prepSession();
    const { provider } = await run([respond('hola')], session);
    expect(summary(session)).toEqual([
      ['read_capability', 'observed', 'platform', null],
      ['respond', 'recorded', 'model', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    expect(session.reads).toEqual([{ type: 'read_capability', capabilityId: READ_FACT.capabilityId, arguments: { factKey: 'k-42', detail: 'brief' } }]);
    expect(session.steps[0]!.contextSnapshotId).toBeNull();
    expect(session.steps[0]!.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(provider.callCount).toBe(1);
    expect(contextOf(provider.requests[0]!).observations.map((o) => o.capabilityId)).toEqual([READ_FACT.capabilityId]);
    // It counts against the read budget like a model read (its remaining reads are one less).
    expect(contextOf(provider.requests[0]!).budget.remaining.readCapabilityCalls).toBe(19);
  });

  it('runs once per run: later model reads are the model\'s own', async () => {
    const session = prepSession();
    await run([read(READ_FACT.capabilityId, { factKey: 'other' }), respond('hola')], session);
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['read_capability', 'observed', 'platform'],
      ['read_capability', 'observed', 'model'],
      ['respond', 'recorded', 'model'],
      ['wait', 'recorded', 'platform'],
    ]);
  });

  it.each([
    ['the input carries no context', { inputContext: null }],
    ['the referenced key is absent', { inputContext: { page: 'home' } }],
    ['the read budget is spent', { policy: { maxReadCapabilityCalls: 0 } }],
    ['the capability is not granted to the agent', { capabilities: [WRITE_THING, NOTE] }],
  ])('skipped when %s: the turn goes on as before', async (_name, options) => {
    const session = prepSession(options);
    const { provider } = await run([respond('hola')], session);
    expect(summary(session).map((s) => s[0])).toEqual(['respond', 'wait']);
    expect(provider.callCount).toBe(1);
  });

  it('a definition without prepare never reads, whatever the context', async () => {
    const session = sessionWith(AFTER_REPLY, { inputContext: { itemKey: 'k-42' } });
    await run([respond('hola')], session);
    expect(session.reads).toEqual([]);
  });

  it('skipped while a still-valid prepared observation with the same arguments exists; done again once it expired', async () => {
    const future = new Date(Date.parse('2026-01-01T00:00:00.000Z') + 60_000).toISOString();
    const first = prepSession({ read: () => ({ outcome: 'succeeded', payload: { fact: 1 }, validUntil: future }) });
    await run([respond('hola')], first);
    const earlier = first.observations[0]!;

    const valid = prepSession();
    valid.observations.push(earlier);
    await run([respond('otra vez')], valid);
    expect(valid.reads).toEqual([]);

    const expired = prepSession();
    expired.observations.push({ ...earlier, validUntil: '2025-12-31T23:59:00.000Z' });
    await run([respond('otra vez')], expired);
    expect(expired.reads).toHaveLength(1);

    const otherItem = prepSession({ inputContext: { itemKey: 'k-43' } });
    otherItem.observations.push(earlier);
    await run([respond('otra')], otherItem);
    expect(otherItem.reads).toHaveLength(1);
  });

  it('a failed read leaves its observation and the turn goes on (no termination)', async () => {
    const session = prepSession({ read: () => ({ outcome: 'failed', payload: null, errorCode: 'timeout' }) });
    const { provider, outcome } = await run([respond('hola')], session);
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([
      ['read_capability', 'observed', 'platform'],
      ['respond', 'recorded', 'model'],
      ['wait', 'recorded', 'platform'],
    ]);
    expect(provider.callCount).toBe(1);
    expect(outcome).toMatchObject({ termination: { reason: 'waiting' } });
  });

  it('crash after the read was recorded: the next worker executes it with its invocation id, then asks the model', async () => {
    const session = prepSession();
    session.failNext.executeRead = new KernelInterrupt('unavailable');
    expect(await kernelWith([respond('never')]).kernel.run(session)).toEqual({ kind: 'interrupted', cause: 'unavailable' });
    expect(summary(session).map((s) => s.slice(0, 3))).toEqual([['read_capability', 'pending', 'platform']]);
    const second = kernelWith([respond('hola')]);
    await second.kernel.run(session);
    expect(session.reads).toHaveLength(1);
    expect(second.provider.callCount).toBe(1);
  });

  it('contracts: the declaration needs a context argument; an input context is flat, scalar and bounded', () => {
    const base = agentFixture();
    expect(() => agentDefinitionSchema.parse({ ...base, replyFirst: { prepare: { capabilityId: READ_FACT.capabilityId, arguments: { factKey: 'fixed' } } } })).toThrow();
    expect(() => agentDefinitionSchema.parse({ ...base, replyFirst: { prepare: { capabilityId: READ_FACT.capabilityId, arguments: { factKey: { $context: 'k', extra: 1 } } } } })).toThrow();
    expect(agentDefinitionSchema.parse({ ...base, replyFirst: PREPARE }).replyFirst).toEqual(PREPARE);
    const input = { externalKey: 'e', content: 'hola', sourceRef: 's', occurredAt: '2026-01-01T00:00:00.000Z' };
    expect(inputSubmissionSchema.parse(input)).toEqual(input);
    expect(inputSubmissionSchema.parse({ ...input, context: { page: 'item', itemKey: 42, visible: true } }).context).toEqual({ page: 'item', itemKey: 42, visible: true });
    expect(() => inputSubmissionSchema.parse({ ...input, context: { nested: { a: 1 } } })).toThrow();
    expect(() => inputSubmissionSchema.parse({ ...input, context: {} })).toThrow();
    expect(() => inputSubmissionSchema.parse({ ...input, context: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i])) })).toThrow();
    expect(() => inputSubmissionSchema.parse({ ...input, context: { text: 'x'.repeat(257) } })).toThrow();
  });
});
