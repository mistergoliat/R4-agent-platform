import {
  canonicalJson,
  fingerprint,
  isOutputReferenceLike,
  isSingleActionDecision,
  outputReferenceSchema,
  respondDecisionSchema,
  schemaPropertyOf,
  type InputContext,
  type JsonValue,
  type ProposeActionSequenceDecision,
  type ActionElement,
  type AgentDefinition,
  type AgentRun,
  type AgentTask,
  type Goal,
  type Observation,
  type ProposeActionDecision,
  type ReadCapabilityDecision,
  type RiskClass,
  type RunStep,
} from '@r4/contracts';
import { checkBeforeRead, checkBeforeWrite, resolveExecutionLimits, type ExecutionLimits, type ExecutionPolicy, type ExecutionUsage } from './budget.js';

/** What the kernel knows about a capability. Execution stays behind the session port. */
export interface CapabilityDescriptor {
  readonly capabilityId: string;
  readonly version: number;
  readonly description: string;
  readonly riskClass: RiskClass;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** (ADR-079 D3) Output fields a later action of a sequence may reference (`$from`), as the owner declared them. */
  readonly referenceableOutputFields?: readonly string[];
  /** (ADR-079 D5) String output fields the owner declares as a message for the requester (`replyWith`). */
  readonly messageOutputFields?: readonly string[];
}

/**
 * ExecutionContext: the platform facts of one kernel iteration. It holds
 * exactly
 *
 *   agent definition · task · current goal · the task's observations ·
 *   this run's own responses · budget · capabilities granted by scope
 *
 * and is rebuilt from durable state on every iteration. The kernel uses it to
 * enforce budgets and validate decisions (what is executable, what evidence
 * exists). Since R4-C2 it is NOT what the model sees: the session compiles the
 * model's context from these facts plus memory (Context Compiler) and hands
 * the kernel a CompiledContext through `prepareContext`.
 */
export interface ExecutionContext {
  readonly agent: AgentDefinition;
  readonly task: AgentTask;
  readonly run: AgentRun;
  readonly goal: Goal;
  /** The iteration about to execute (1-based). */
  readonly iteration: number;
  readonly observations: readonly Observation[];
  /** `respond` outputs already recorded by this run, so the agent knows what it said. */
  readonly responses: readonly { readonly iteration: number; readonly content: string }[];
  /**
   * (2026-12-09) Reads this run already observed successfully and whose answer is still valid, by
   * `readKey` → observation id. The kernel refuses an identical read (`duplicate_read`) for agents
   * with `replyFirst`, so the model uses the answer it has instead of paying for it again.
   */
  readonly validReads: ReadonlyMap<string, string>;
  /** (2026-12-09) Reads this run refused as `duplicate_read`. From `RESPOND_ONLY_AFTER_REFUSALS` the model may only respond. */
  readonly readRefusals: number;
  /**
   * Capabilities the agent's scopes grant, with their risk class. READ ones
   * are invoked (`read_capability`); since R4-D, write classes may only be
   * proposed (`propose_action`) and are offered when the run may write at all.
   */
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly budget: { readonly limits: ExecutionLimits; readonly usage: ExecutionUsage };
}

export interface ExecutionState {
  readonly context: ExecutionContext;
  /**
   * A READ decided in an earlier iteration (possibly by a worker that died)
   * that has no observation yet. It must be executed with its recorded
   * invocation id before anything else — never re-decided.
   */
  readonly pendingRead: { readonly step: RunStep; readonly decision: ReadCapabilityDecision } | null;
  /**
   * (R4-D) An action proposed in an earlier iteration whose outcome is not
   * observed yet (the worker may have died before policy, before the call,
   * or after the effect but before its receipt). The platform resolves it
   * from its durable ledger before the model is asked anything.
   */
  readonly pendingAction: { readonly step: RunStep; readonly decision: ProposeActionDecision } | null;
  /**
   * (R4-J1E-R2.2) The turn's response is recorded and nothing the platform
   * owes for it is left: the turn is over. The platform closes it
   * (WAIT_FOR_INPUT) before anything else — also after a crash between the
   * response and its wait. Never a model call. (ADR-079) The response may be
   * followed by the actions of its `then`, and may be a platform step that
   * records a reply the model wrote in advance (`replyOnSuccess`) or the
   * owner's message a read returned (`replyWith`).
   */
  readonly turnResponse: { readonly step: RunStep } | null;
  /**
   * (ADR-079) The next step the platform performs for a recorded decision,
   * without a model call: an action of a `then` or an `actions` sequence, or
   * a reply. Derived from the step log only, so a worker that resumes the run
   * after a crash performs exactly the steps still missing (each has its
   * place in the log: anchor step + position), never one twice.
   */
  readonly platformStep: PlatformStep | null;
}

/** Why the platform records an action it runs for a recorded decision as rejected, without executing it. */
export interface PlatformRejection {
  /** budget_exhausted: no write left · sequence_skipped: an earlier action of the sequence did not succeed · reference_mismatch: a `$from` value is absent or does not fit. */
  readonly code: 'budget_exhausted' | 'sequence_skipped' | 'reference_mismatch';
  readonly message: string;
}

export type PlatformStep =
  /** One element, as its own governed proposal (origin `platform`); `rejection` set = recorded and rejected, never executed. */
  | { readonly kind: 'action'; readonly source: RunStep; readonly decision: ProposeActionDecision; readonly rejection: PlatformRejection | null }
  /** The turn's response, recorded verbatim (origin `platform`). */
  | { readonly kind: 'respond'; readonly source: RunStep; readonly content: string }
  /** (D2) The agent's prepared read, before the model's first call of the turn (origin `platform`, no snapshot). */
  | { readonly kind: 'read'; readonly decision: ReadCapabilityDecision };

export interface ExecutionStateInput {
  readonly agent: AgentDefinition;
  readonly task: AgentTask;
  readonly run: AgentRun;
  readonly goal: Goal;
  readonly steps: readonly RunStep[];
  readonly observations: readonly Observation[];
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly policy: ExecutionPolicy;
  readonly now: Date;
  /** (R4-D) Write commands already created for the task (action ledger). */
  readonly writeActions?: number;
  /**
   * (R4-E) A proposal of an earlier run of this task that the platform must
   * resolve before the model is asked anything (a human approved, rejected,
   * let expire or withdrew its approval request). Loaded, never executed, here.
   */
  readonly carriedAction?: { readonly step: RunStep; readonly decision: ProposeActionDecision } | null;
  /** (ADR-079 D2) The context the task's latest input carried; loaded only for an agent that declares a prepared read. */
  readonly inputContext?: InputContext | null;
}

/** Pure: the same durable state always yields the same context. */
export function buildExecutionState(input: ExecutionStateInput): ExecutionState {
  const { steps } = input;
  // Platform steps (the turn-closing wait; R4-J1E-R2 history; ADR-079 actions and replies) call no model.
  const modelSteps = steps.filter((s) => s.origin !== 'platform');
  const usage: ExecutionUsage = {
    iterations: modelSteps.length,
    // Every model step records exactly one model call.
    modelCalls: modelSteps.length,
    readCapabilityCalls: steps.filter((s) => s.decision?.type === 'read_capability' && (s.outcome === 'pending' || s.outcome === 'observed')).length,
    tokens: steps.reduce((sum, s) => sum + s.usage.inputTokens + s.usage.outputTokens, 0),
    elapsedMs: Math.max(0, input.now.getTime() - Date.parse(input.run.startedAt)),
    writeActions: input.writeActions ?? 0,
  };
  const limits = resolveExecutionLimits(input.policy, input.task.budget);
  const responses = steps.flatMap((s) => (s.decision?.type === 'respond' && s.outcome === 'recorded' ? [{ iteration: s.iteration, content: s.decision.content }] : []));
  const last = steps.at(-1);
  const pendingRead =
    last && last.outcome === 'pending' && last.decision?.type === 'read_capability' ? { step: last, decision: last.decision } : null;
  const pendingAction =
    last && last.outcome === 'pending' && isSingleActionDecision(last.decision) ? { step: last, decision: last.decision } : (input.carriedAction ?? null);
  const owed = last && last.outcome !== 'pending' ? platformContinuation(steps, input.observations, input.capabilities, { limits, usage }) : NOTHING_OWED;

  return {
    context: {
      agent: input.agent,
      task: input.task,
      run: input.run,
      goal: input.goal,
      iteration: steps.length + 1,
      observations: input.observations,
      responses,
      validReads: validReadsOf(steps, input.observations, input.now),
      readRefusals: steps.filter((s) => s.outcome === 'refused' && s.error?.code === 'duplicate_read').length,
      capabilities: input.capabilities,
      budget: { limits, usage },
    },
    pendingRead,
    pendingAction,
    turnResponse: owed.turnResponse,
    platformStep: owed.platformStep ?? preparedReadOf(input, usage, limits),
  };
}

/** Identity of a read: capability and canonical arguments (keys sorted, undefined dropped). */
export function readKey(decision: Pick<ReadCapabilityDecision, 'capabilityId' | 'arguments'>): string {
  return `${decision.capabilityId}|${canonicalJson(decision.arguments)}`;
}

function validReadsOf(steps: readonly RunStep[], observations: readonly Observation[], now: Date): Map<string, string> {
  const byId = new Map(observations.map((o) => [o.observationId, o]));
  const valid = new Map<string, string>();
  for (const s of steps) {
    if (s.decision?.type !== 'read_capability' || s.outcome !== 'observed' || !s.observationId) continue;
    const o = byId.get(s.observationId);
    if (o?.outcome === 'succeeded' && (o.validUntil === null || Date.parse(o.validUntil) > now.getTime())) valid.set(readKey(s.decision), o.observationId);
  }
  return valid;
}

interface Owed {
  readonly turnResponse: { readonly step: RunStep } | null;
  readonly platformStep: PlatformStep | null;
}
const NOTHING_OWED: Owed = { turnResponse: null, platformStep: null };

/** What the platform still owes for the run's last model decision (its anchor), in order. */
type PlanItem = { readonly kind: 'action'; readonly element: ActionElement } | { readonly kind: 'respond'; readonly content: string };

/**
 * (ADR-079) Walks the platform steps recorded after the run's last model
 * step against what that decision asks the platform to do, and returns the
 * first one missing — or, when nothing is missing and the turn has its
 * response, the response that closes it. Every platform step has a fixed
 * place (anchor + position), so the walk is the idempotency rule.
 */
function platformContinuation(steps: readonly RunStep[], observations: readonly Observation[], capabilities: readonly CapabilityDescriptor[], budget: { limits: ExecutionLimits; usage: ExecutionUsage }): Owed {
  const last = steps.at(-1)!;
  // Without an ADR-079 decision this is exactly R4-J1E-R2.2: a recorded respond as the last step closes the turn.
  const plain: Owed = last.outcome === 'recorded' && last.decision?.type === 'respond' ? { turnResponse: { step: last }, platformStep: null } : NOTHING_OWED;
  let anchorIndex = steps.length - 1;
  while (anchorIndex >= 0 && steps[anchorIndex]!.origin === 'platform') anchorIndex -= 1;
  if (anchorIndex < 0) return plain;
  const anchor = steps[anchorIndex]!;
  const tail = steps.slice(anchorIndex + 1);
  const decision = anchor.decision;

  // D1: a respond carrying `then` — the response is the anchor; its actions follow it.
  if (decision?.type === 'respond' && anchor.outcome === 'recorded' && decision.then) {
    return walk(anchor, tail, decision.then.map((element) => ({ kind: 'action', element }) as const), anchor, budget);
  }
  // D4: a single proposal carrying `replyOnSuccess` — the reply is recorded only if its action succeeded with a receipt;
  // otherwise nothing is owed and the model is asked, as for any proposal. `then` follows the reply.
  if (isSingleActionDecision(decision) && decision.replyOnSuccess !== undefined && anchor.outcome === 'observed') {
    if (!succeeded(anchor, observations)) return NOTHING_OWED;
    return walk(anchor, tail, [{ kind: 'respond', content: decision.replyOnSuccess }, ...(decision.then ?? []).map((element) => ({ kind: 'action', element }) as const)], null, budget);
  }
  // D3: a recorded sequence — each element its own proposal at its place, in order.
  if (decision?.type === 'propose_action' && 'actions' in decision && anchor.outcome === 'recorded') {
    return sequenceContinuation(anchor, decision, tail, observations, capabilities, budget);
  }
  // D5: a read carrying `replyWith` — the owner's message, byte for byte, when the read succeeded and returned it.
  if (decision?.type === 'read_capability' && decision.replyWith !== undefined && anchor.outcome === 'observed') {
    const message = ownerMessageOf(observations.find((o) => o.observationId === anchor.observationId), decision.replyWith);
    return message === null ? NOTHING_OWED : walk(anchor, tail, [{ kind: 'respond', content: message }], null, budget);
  }
  // D4 (handoff, consultation): the Temporal Runtime records the reply atomically with the request; it closes as a respond.
  return plain;
}

function walk(anchor: RunStep, tail: readonly RunStep[], items: readonly PlanItem[], response: RunStep | null, budget: { limits: ExecutionLimits; usage: ExecutionUsage }): Owed {
  let responseStep = response;
  for (const [position, item] of items.entries()) {
    const done = tail[position];
    if (!done) {
      if (item.kind === 'respond') return { turnResponse: null, platformStep: { kind: 'respond', source: anchor, content: item.content } };
      const exhausted = checkBeforeWrite(budget.limits, budget.usage);
      const rejection: PlatformRejection | null = exhausted ? { code: 'budget_exhausted', message: `${exhausted.dimension} reached (${exhausted.used}/${exhausted.limit}); the action was not executed` } : null;
      return { turnResponse: null, platformStep: { kind: 'action', source: anchor, decision: proposalOf(item.element), rejection } };
    }
    if (item.kind === 'respond') responseStep = done;
  }
  return { turnResponse: responseStep ? { step: responseStep } : null, platformStep: null };
}

function proposalOf(element: ActionElement): ProposeActionDecision {
  return { type: 'propose_action', capabilityId: element.capabilityId, arguments: element.arguments, ...(element.evidenceRefs ? { evidenceRefs: element.evidenceRefs } : {}) };
}

export function readableCapabilities(context: ExecutionContext): CapabilityDescriptor[] {
  return context.capabilities.filter((c) => c.riskClass === 'READ');
}

/**
 * (R4-D) What the model is offered: READ capabilities, plus write classes
 * while the task may still perform a write (R4-J4-R7-1, KC-0: the remaining
 * writes, not the limit — an exhausted write budget hides them instead of
 * inviting a proposal that can only end the run). Visible ≠ executable: a
 * proposed write still goes through policy, and its outcome only through a
 * receipt.
 */
export function visibleCapabilities(context: ExecutionContext): CapabilityDescriptor[] {
  const { limits, usage } = context.budget;
  return limits.maxWriteActions - usage.writeActions > 0 ? [...context.capabilities] : readableCapabilities(context);
}

/** An action step whose outcome is a receipt-backed success (the only "it was done"). */
function succeeded(step: RunStep, observations: readonly Observation[]): boolean {
  const observation = step.outcome === 'observed' ? observations.find((o) => o.observationId === step.observationId) : undefined;
  return observation?.outcome === 'succeeded' && observation.source.kind === 'action' && observation.source.receiptId !== null;
}

/**
 * (ADR-079 D3) The element owed next, or what follows the sequence. The first
 * element that does not succeed (rejected, failed, refused) stops the rest:
 * each is still recorded, refused `sequence_skipped`, never executed. `$from`
 * arguments are resolved from the validated output (receipt result) of the
 * element they name; an absent field or a value whose JSON type the target's
 * input schema does not admit refuses the element before it executes. When
 * every action succeeded, the sequence's reply (and its `then`) follows.
 */
function sequenceContinuation(
  anchor: RunStep,
  decision: ProposeActionSequenceDecision,
  tail: readonly RunStep[],
  observations: readonly Observation[],
  capabilities: readonly CapabilityDescriptor[],
  budget: { limits: ExecutionLimits; usage: ExecutionUsage },
): Owed {
  let stopped: number | null = null;
  for (const [index, element] of decision.actions.entries()) {
    const done = tail[index];
    if (done) {
      if (stopped === null && !succeeded(done, observations)) stopped = index;
      continue;
    }
    const owed = (rejection: PlatformRejection | null, proposal = proposalOf(element)): Owed => ({ turnResponse: null, platformStep: { kind: 'action', source: anchor, decision: proposal, rejection } });
    if (stopped !== null) return owed({ code: 'sequence_skipped', message: `actions[${stopped}] did not succeed; actions[${index}] was not executed` });
    const exhausted = checkBeforeWrite(budget.limits, budget.usage);
    if (exhausted) return owed({ code: 'budget_exhausted', message: `${exhausted.dimension} reached (${exhausted.used}/${exhausted.limit}); the action was not executed` });
    const resolved = resolveReferences(element, index, tail, observations, capabilities);
    return 'rejection' in resolved ? owed(resolved.rejection) : owed(null, resolved.proposal);
  }
  if (stopped !== null || decision.replyOnSuccess === undefined) return NOTHING_OWED;
  const items: PlanItem[] = [{ kind: 'respond', content: decision.replyOnSuccess }, ...(decision.then ?? []).map((element) => ({ kind: 'action', element }) as const)];
  return walk(anchor, tail.slice(decision.actions.length), items, null, budget);
}

function resolveReferences(
  element: ActionElement,
  index: number,
  tail: readonly RunStep[],
  observations: readonly Observation[],
  capabilities: readonly CapabilityDescriptor[],
): { readonly proposal: ProposeActionDecision } | { readonly rejection: PlatformRejection } {
  const target = capabilities.find((c) => c.capabilityId === element.capabilityId);
  const resolved: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(element.arguments)) {
    if (!isOutputReferenceLike(value)) {
      resolved[name] = value;
      continue;
    }
    const reference = outputReferenceSchema.safeParse(value);
    const source = reference.success && reference.data.$from < index ? tail[reference.data.$from] : undefined;
    const observation = source ? observations.find((o) => o.observationId === source.observationId) : undefined;
    const field = reference.success ? resultFieldOf(observation, reference.data.field) : undefined;
    if (field === undefined) return { rejection: { code: 'reference_mismatch', message: `actions[${index}].arguments.${name}: the referenced output field is absent` } };
    const expected = target ? schemaPropertyOf(target.inputSchema, name)?.type : undefined;
    if (!jsonTypeAdmits(expected, field)) return { rejection: { code: 'reference_mismatch', message: `actions[${index}].arguments.${name}: the referenced value is not of the type the capability expects` } };
    resolved[name] = field;
  }
  return { proposal: proposalOf({ ...element, arguments: resolved }) };
}

/** A top-level field of an action's validated output (its receipt result), as recorded in the observation. */
function resultFieldOf(observation: Observation | undefined, field: string): JsonValue | undefined {
  const payload = observation?.payload;
  if (payload === null || payload === undefined || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const result = payload.result;
  if (result === null || result === undefined || typeof result !== 'object' || Array.isArray(result) || !Object.hasOwn(result, field)) return undefined;
  return result[field];
}

/** Whether a JSON value is of a JSON Schema `type` (string or list); no declared type admits anything. */
function jsonTypeAdmits(type: unknown, value: JsonValue): boolean {
  if (type === undefined) return true;
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) =>
    t === 'string' ? typeof value === 'string'
      : t === 'number' ? typeof value === 'number'
        : t === 'integer' ? Number.isInteger(value)
          : t === 'boolean' ? typeof value === 'boolean'
            : t === 'null' ? value === null
              : t === 'array' ? Array.isArray(value)
                : t === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
                  : false,
  );
}

/**
 * (ADR-079 D5) The message field of a successful read, only if it can be the
 * response exactly as the owner wrote it (a valid response that recording
 * would not alter); anything else — failed read, absent or empty field — is
 * no message, and the model is asked as for any read.
 */
function ownerMessageOf(observation: Observation | undefined, field: string): string | null {
  const payload = observation?.outcome === 'succeeded' ? observation.payload : null;
  if (payload === null || payload === undefined || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const message = payload[field];
  if (typeof message !== 'string') return null;
  const asResponse = respondDecisionSchema.safeParse({ type: 'respond', content: message });
  return asResponse.success && asResponse.data.content === message ? message : null;
}

/**
 * (ADR-079 D2) The read the agent definition prepares, owed before the
 * model's first call of a run (a turn): only while the run has made no model
 * call and holds no platform read yet, when every `$context` key it needs is
 * in the latest input's context, its capability is a granted READ and the
 * read budget allows it — and not when a still-valid observation of an
 * earlier prepared read with the same arguments exists. It only leaves
 * evidence: it never answers, writes or decides anything.
 */
function preparedReadOf(input: ExecutionStateInput, usage: ExecutionUsage, limits: ExecutionLimits): PlatformStep | null {
  const prepare = input.agent.replyFirst?.prepare;
  const context = input.inputContext;
  if (!prepare || !context) return null;
  if (input.steps.some((s) => s.origin !== 'platform' || s.decision?.type === 'read_capability')) return null;
  const args: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(prepare.arguments)) {
    if (typeof value !== 'object') {
      args[name] = value;
      continue;
    }
    if (!Object.hasOwn(context, value.$context)) return null;
    args[name] = context[value.$context]!;
  }
  const capability = input.capabilities.find((c) => c.capabilityId === prepare.capabilityId);
  if (capability?.riskClass !== 'READ' || checkBeforeRead(limits, usage)) return null;
  const argumentsFingerprint = preparedArgumentsFingerprint(prepare.capabilityId, args);
  const now = input.now.getTime();
  const valid = input.observations.some((o) => {
    const prepared = o.provenance.prepared;
    return o.outcome === 'succeeded' && o.validUntil !== null && Date.parse(o.validUntil) > now
      && prepared !== null && typeof prepared === 'object' && !Array.isArray(prepared) && prepared.argumentsFingerprint === argumentsFingerprint;
  });
  return valid ? null : { kind: 'read', decision: { type: 'read_capability', capabilityId: prepare.capabilityId, arguments: args } };
}

/** (ADR-079 D2) What identifies a prepared read for the skip rule: capability and arguments (recorded in its provenance). */
export function preparedArgumentsFingerprint(capabilityId: string, args: Readonly<Record<string, unknown>>): string {
  return fingerprint({ capabilityId, arguments: args });
}
