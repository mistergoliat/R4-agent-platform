import { z } from 'zod';
import { jsonObjectSchema, uniqueArray, uuidSchema } from './primitives.js';
import { waitDecisionSchema, consultationDecisionSchema, handoffDecisionSchema, manageGoalDecisionSchema } from './temporal.js';

/**
 * AgentDecision: the ONLY thing a model may produce inside the execution loop.
 * Deliberately small (R4-C1). It is a proposal: the platform parses, validates
 * and then decides whether and how anything happens.
 *
 * - read_capability: ask for one registered READ capability. Only the id and
 *   the arguments; identity, scopes, invocation id and execution belong to
 *   the platform.
 * - respond: the text sent to the requester; it ENDS the current turn
 *   (R4-J1E-R2.2, protocol v5). It is recorded exactly as decided — no
 *   validator, correction or degradation stands between it and outbound — and
 *   the platform then closes the turn with its own WAIT_FOR_INPUT: no further
 *   decision (no model call, read, action or second reply) follows it until
 *   new input arrives, so any read, state update or proposed action belongs
 *   before it. Recorded means sent for delivery, not received: (R4-I) outside
 *   Core one delivery owner turns it into a durable outbound message whose
 *   delivery state is separate; the decision itself carries no channel,
 *   recipient or delivery state. (ADR-079) The one exception is the decision's
 *   own `then`, when its agent enables it: internal records the platform
 *   performs, governed, between the response and the turn's close.
 * - complete: declare the task finished with a structured result. It cannot
 *   cause side effects: the result is stored as data and nothing else.
 *
 * - propose_action (R4-D): ask the platform to produce an effect through one
 *   registered write capability. It is intent only: the platform persists the
 *   proposal, decides by deterministic policy whether it may execute, runs it
 *   with a platform execution key and reports the outcome as an observation
 *   backed by a receipt. The model supplies only the capability id, the
 *   arguments and (optionally) the observations it relies on — never keys,
 *   decisions, risk, permissions, identity, receipts or execution status.
 *
 * Every object is strict: unknown keys are a protocol violation, never
 * silently dropped. This also keeps free-form reasoning out of stored decisions.
 * The remaining PRD §7 decisions (Delegate, Wait, ...) arrive with the phases
 * that implement them.
 */
export const AGENT_DECISION_TYPES = ['read_capability', 'respond', 'complete', 'propose_action', 'wait', 'request_consultation', 'request_handoff', 'manage_goal'] as const;
export const agentDecisionTypeSchema = z.enum(AGENT_DECISION_TYPES);
export type AgentDecisionType = z.infer<typeof agentDecisionTypeSchema>;

export const readCapabilityDecisionSchema = z.strictObject({
  type: z.literal('read_capability'),
  /** As requested; existence and permission are checked by the platform. */
  capabilityId: z.string().min(1).max(256),
  arguments: jsonObjectSchema,
});
export type ReadCapabilityDecision = z.infer<typeof readCapabilityDecisionSchema>;

export const respondDecisionSchema = z.strictObject({
  type: z.literal('respond'),
  content: z.string().trim().min(1).max(8000),
});
export type RespondDecision = z.infer<typeof respondDecisionSchema>;

export const completionResultSchema = z.strictObject({
  summary: z.string().trim().min(1).max(4000),
  /** Observation ids the result relies on; each must exist for the task. */
  evidence: uniqueArray(uuidSchema).max(100),
  data: jsonObjectSchema.optional(),
});
export type CompletionResult = z.infer<typeof completionResultSchema>;

export const completeDecisionSchema = z.strictObject({
  type: z.literal('complete'),
  result: completionResultSchema,
});
export type CompleteDecision = z.infer<typeof completeDecisionSchema>;

export const proposeActionDecisionSchema = z.strictObject({
  type: z.literal('propose_action'),
  /** As requested; existence, class and permission are checked by the platform. */
  capabilityId: z.string().min(1).max(256),
  arguments: jsonObjectSchema,
  /** Observation ids the proposal relies on; each must exist for the task. */
  evidenceRefs: uniqueArray(uuidSchema).max(100).optional(),
});
export type ProposeActionDecision = z.infer<typeof proposeActionDecisionSchema>;

/**
 * The decision protocol of an agent whose definition declares none of the
 * ADR-079 extensions: byte-for-byte the protocol before them (what the model
 * is shown and what the parser accepts).
 */
export const baseAgentDecisionSchema = z.discriminatedUnion('type', [
  readCapabilityDecisionSchema,
  respondDecisionSchema,
  completeDecisionSchema,
  proposeActionDecisionSchema,
  waitDecisionSchema,
  consultationDecisionSchema,
  handoffDecisionSchema,
  manageGoalDecisionSchema,
]);

// ---------------------------------------------------------------------------
// ADR-079 (reply first): extensions an agent definition may enable
// (`replyFirst`). Each is off unless the definition declares it; off, its
// field is an unknown key (a protocol violation), exactly as before.
//
// - respond.then (D1): at most 3 actions the platform runs through the
//   governed path AFTER recording the response; then it closes the turn.
// - replyOnSuccess (D4): on propose_action, request_handoff and
//   request_consultation; recorded verbatim as the turn's response only when
//   everything succeeded (receipts / request registered), discarded otherwise.
// - propose_action.actions (D3): at most 3 actions in order, each its own
//   governed proposal; an argument may be `{"$from": i, "field": "…"}`, a
//   referenceable output field of element i.
// - read_capability.replyWith (D5): an output field the capability declares
//   as a message for the requester, recorded verbatim as the response.
// ---------------------------------------------------------------------------

export const MAX_DECISION_ACTIONS = 3;

/** A top-level output field name of a capability. */
export const outputFieldNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

/** An action as `propose_action` carries it, without `type`: an element of `then` and `actions`. */
export const actionElementSchema = z.strictObject({
  capabilityId: z.string().min(1).max(256),
  arguments: jsonObjectSchema,
  evidenceRefs: uniqueArray(uuidSchema).max(100).optional(),
});
export type ActionElement = z.infer<typeof actionElementSchema>;

/** (D3) An argument value the platform resolves from the validated output of an earlier element. */
export const outputReferenceSchema = z.strictObject({
  $from: z.int().min(0).max(MAX_DECISION_ACTIONS - 1),
  field: outputFieldNameSchema,
});
export type OutputReference = z.infer<typeof outputReferenceSchema>;

/** Whether an argument value is shaped as an output reference (an object carrying `$from`). */
export function isOutputReferenceLike(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && '$from' in value;
}

const replyTextSchema = z.string().trim().min(1).max(8000);
const elementsSchema = z.array(actionElementSchema).min(1).max(MAX_DECISION_ACTIONS);
const replyOnSuccessShape = { replyOnSuccess: replyTextSchema.optional() };
const thenShape = { then: elementsSchema.optional() };

const readWithReplySchema = readCapabilityDecisionSchema.extend({ replyWith: outputFieldNameSchema.optional() });
export const proposeActionSequenceDecisionSchema = z.strictObject({
  type: z.literal('propose_action'),
  actions: elementsSchema,
  ...replyOnSuccessShape,
  ...thenShape,
});
export type ProposeActionSequenceDecision = z.infer<typeof proposeActionSequenceDecisionSchema>;

/**
 * Every decision the platform may hold: the base protocol plus every ADR-079
 * extension. Recorded decisions (run steps) are validated against it; what a
 * given agent may emit is `agentDecisionSchemaFor` its definition.
 */
export const agentDecisionSchema = z.union([
  readWithReplySchema,
  respondDecisionSchema.extend(thenShape),
  completeDecisionSchema,
  proposeActionDecisionSchema.extend({ ...replyOnSuccessShape, ...thenShape }),
  proposeActionSequenceDecisionSchema,
  waitDecisionSchema,
  consultationDecisionSchema.extend(replyOnSuccessShape),
  handoffDecisionSchema.extend(replyOnSuccessShape),
  manageGoalDecisionSchema,
]);
export type AgentDecision = z.infer<typeof agentDecisionSchema>;

/** Which ADR-079 extensions an agent's protocol includes (derived from its definition). */
export interface DecisionProtocolFeatures {
  readonly then: boolean;
  readonly replyOnSuccess: boolean;
  readonly actions: boolean;
  readonly replyWith: boolean;
}
export const NO_DECISION_FEATURES: DecisionProtocolFeatures = Object.freeze({ then: false, replyOnSuccess: false, actions: false, replyWith: false });

export function hasDecisionFeatures(f: DecisionProtocolFeatures): boolean {
  return f.then || f.replyOnSuccess || f.actions || f.replyWith;
}

/** The strict member schemas of one feature set, by decision type (propose_action may have two forms). */
type DecisionMembers = { readonly [K in AgentDecisionType]: readonly z.ZodType<AgentDecision>[] };

const membersCache = new Map<string, DecisionMembers>();

function membersFor(f: DecisionProtocolFeatures): DecisionMembers {
  const key = `${+f.then}${+f.replyOnSuccess}${+f.actions}${+f.replyWith}`;
  const cached = membersCache.get(key);
  if (cached) return cached;
  const reply = f.replyOnSuccess ? replyOnSuccessShape : {};
  // `then` rides on a `respond`, or on a proposal that carries `replyOnSuccess`.
  const then = f.then ? thenShape : {};
  const proposalThen = f.replyOnSuccess ? then : {};
  const members: DecisionMembers = {
    read_capability: [f.replyWith ? readWithReplySchema : readCapabilityDecisionSchema],
    respond: [respondDecisionSchema.extend(then)],
    complete: [completeDecisionSchema],
    propose_action: [
      proposeActionDecisionSchema.extend({ ...reply, ...proposalThen }),
      ...(f.actions ? [z.strictObject({ type: z.literal('propose_action'), actions: elementsSchema, ...reply, ...proposalThen })] : []),
    ],
    wait: [waitDecisionSchema],
    request_consultation: [consultationDecisionSchema.extend(reply)],
    request_handoff: [handoffDecisionSchema.extend(reply)],
    manage_goal: [manageGoalDecisionSchema],
  };
  membersCache.set(key, members);
  return members;
}

/**
 * The strict schema of what an agent with these features may emit (the
 * document the model is shown). Without any feature it IS
 * `baseAgentDecisionSchema` (same object).
 */
export function agentDecisionSchemaFor(f: DecisionProtocolFeatures): z.ZodType<AgentDecision> {
  if (!hasDecisionFeatures(f)) return baseAgentDecisionSchema;
  const all = Object.values(membersFor(f)).flat();
  return z.union(all as [z.ZodType<AgentDecision>, ...z.ZodType<AgentDecision>[]]);
}

/**
 * The one strict schema a document of `type` must satisfy under these
 * features. A propose_action that carries `actions` is checked as a sequence
 * (when enabled), any other as a single action.
 */
export function decisionMemberSchema(f: DecisionProtocolFeatures, type: AgentDecisionType, document: object): z.ZodType<AgentDecision> {
  if (!hasDecisionFeatures(f)) return baseAgentDecisionSchema;
  const candidates = membersFor(f)[type];
  return type === 'propose_action' && 'actions' in document && candidates.length > 1 ? candidates[1]! : candidates[0]!;
}

/** A `propose_action` in its single-action form: the only form that is itself a proposal. */
export function isSingleActionDecision(decision: AgentDecision | null | undefined): decision is Extract<AgentDecision, { type: 'propose_action'; capabilityId: string }> {
  return decision?.type === 'propose_action' && 'capabilityId' in decision;
}

/** Classified reasons a model output is not an acceptable decision. */
export const DECISION_ERROR_CODES = [
  /** No JSON document could be obtained from the model result. */
  'invalid_structured_output',
  /** JSON, but `type` is missing or not one of AGENT_DECISION_TYPES. */
  'unknown_decision_type',
  /** Known type, but the document violates its schema (incl. unknown keys). */
  'invalid_decision_schema',
  /** The capability is not among those offered to this run. */
  'unknown_capability',
  /**
   * The capability exists for the agent but not for this decision type: a
   * non-READ asked for with `read_capability`, or a READ with `propose_action`.
   */
  'capability_not_permitted',
  /** `complete` or `propose_action` cites evidence that is not an observation of this task. */
  'unknown_evidence',
] as const;
export const decisionErrorCodeSchema = z.enum(DECISION_ERROR_CODES);
export type DecisionErrorCode = z.infer<typeof decisionErrorCodeSchema>;
