import { z } from 'zod';
import { budgetSchema } from './budget.js';
import { NO_DECISION_FEATURES, type DecisionProtocolFeatures } from './decision.js';
import { inputContextKeySchema } from './temporal.js';
import {
  agentIdSchema,
  capabilityIdSchema,
  positiveIntSchema,
  scopeSchema,
  slugSchema,
  taskTypeSchema,
  timestampSchema,
  uniqueArray,
} from './primitives.js';

const level = z.enum(['low', 'medium', 'high']);

/**
 * What an agent needs from a model, expressed provider-neutrally. Deliberately
 * contains no provider or model names: selecting a concrete model is the Model
 * Gateway's concern (routing is deferred), never the agent definition's.
 */
/**
 * Most characters an agent's instructions may have. (Owner decision 2026-12-21) raised from 50,000 to 52,000 while
 * agent knowledge moves out of the instructions into skills (ADR-085): one agent reached 49,932.
 */
export const AGENT_INSTRUCTIONS_MAX_CHARS = 52_000;

export const modelRequirementsSchema = z.strictObject({
  reasoningLevel: level,
  latencySensitivity: level,
  costSensitivity: level,
  structuredOutput: z.boolean(),
  toolUse: z.boolean(),
  minContextTokens: positiveIntSchema.optional(),
});
export type ModelRequirements = z.infer<typeof modelRequirementsSchema>;

/**
 * The agent's own context ceiling (R4-C2): it can only tighten the operator's
 * context compilation policy, never widen it. Stored as JSON because it will grow.
 */
export const contextPolicySchema = z.strictObject({
  maxContextTokens: positiveIntSchema.optional(),
});
export type ContextPolicy = z.infer<typeof contextPolicySchema>;

export const delegationPolicySchema = z
  .strictObject({
    mode: z.enum(['none', 'allow_listed']),
    allowedAgentIds: uniqueArray(agentIdSchema).default([]),
  })
  .refine((policy) => policy.mode === 'allow_listed' || policy.allowedAgentIds.length === 0, {
    message: 'allowedAgentIds must be empty when mode is "none"',
    path: ['allowedAgentIds'],
  });
export type DelegationPolicy = z.infer<typeof delegationPolicySchema>;

export const evaluationProfileSchema = z.strictObject({
  profileId: slugSchema,
});

/** (ADR-079 D2) An argument of a prepared read: a value of the input context, by key. */
export const contextReferenceSchema = z.strictObject({ $context: inputContextKeySchema });

/** (ADR-079 D2) The READ the platform prepares from an input's context, and how its arguments are built. */
export const preparedReadSchema = z.strictObject({
  capabilityId: capabilityIdSchema,
  arguments: z
    .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.union([contextReferenceSchema, z.string().max(256), z.number(), z.boolean()]))
    .refine((args) => Object.values(args).some((value) => typeof value === 'object'), { message: 'at least one argument comes from the input context' }),
});
export type PreparedRead = z.infer<typeof preparedReadSchema>;

/**
 * (ADR-079, «reply first») Decision-protocol extensions this agent uses. Absent
 * (the default), the agent's protocol, rendering and behaviour are exactly the
 * base protocol's. Each member enables one extension and bounds it:
 *
 * - afterReply (D1): the write capabilities a `respond` may carry in `then`
 *   — internal records whose result the reply never tells. Each runs through
 *   the governed path after the response is recorded, before the turn closes.
 * - replyOnSuccess (D4): the write capabilities whose proposal may carry
 *   `replyOnSuccess` (a single action, or the last one of a sequence, not
 *   counting the `afterReply` records that close it): the
 *   result is only «it was done», so the text needs nothing the result
 *   brings. Declaring it (even empty) also lets `request_handoff` and
 *   `request_consultation` carry one. A proposal with a reply may carry
 *   `then` too (with `afterReply`).
 * - actionSequences (D3): `propose_action` may carry `actions` (at most 3, in
 *   order, each its own governed proposal and one write); an argument may be
 *   `{"$from": i, "field": "…"}`, an output field capability i declares
 *   referenceable. The first rejection or failure stops the rest (recorded
 *   skipped); an approval stops the sequence there.
 * - replyWith (D5): `read_capability` may carry `replyWith`, an output field
 *   its capability declares as a message for the requester; if the read
 *   succeeds with that field, its value is recorded verbatim as the turn's
 *   response and the turn closes; otherwise nothing is sent.
 * - prepare (D2): at most one READ the platform runs (origin `platform`)
 *   before the model's first call of a turn, with arguments built from the
 *   latest input's context (`{"$context": "<key>"}`) and literals; skipped when
 *   a referenced key is absent, the read budget is spent or a still-valid
 *   observation of an earlier prepared read with the same arguments exists.
 *   Same runtime as a model read; a failure just leaves its observation.
 */
export const replyFirstPolicySchema = z.strictObject({
  afterReply: uniqueArray(capabilityIdSchema).min(1).max(32).optional(),
  replyOnSuccess: uniqueArray(capabilityIdSchema).max(32).optional(),
  actionSequences: z.literal(true).optional(),
  replyWith: z.literal(true).optional(),
  prepare: preparedReadSchema.optional(),
});
export type ReplyFirstPolicy = z.infer<typeof replyFirstPolicySchema>;

/** The decision-protocol features a definition's `replyFirst` enables (none without it). */
export function decisionFeaturesOf(policy: ReplyFirstPolicy | undefined): DecisionProtocolFeatures {
  if (!policy) return NO_DECISION_FEATURES;
  return { then: policy.afterReply !== undefined, replyOnSuccess: policy.replyOnSuccess !== undefined, actions: policy.actionSequences === true, replyWith: policy.replyWith === true };
}

/**
 * Configuration of an agent — never an execution. A given (agentId, version)
 * is immutable once registered; changing behavior means publishing a new
 * version. Tasks pin the exact version they were assigned.
 */
export const agentDefinitionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  agentId: agentIdSchema,
  version: positiveIntSchema,
  displayName: z.string().min(1).max(120),
  description: z.string().min(1).max(2000),
  instructions: z.string().min(1).max(AGENT_INSTRUCTIONS_MAX_CHARS),
  /** Task types this agent accepts. The platform refuses other assignments. */
  taskTypes: uniqueArray(taskTypeSchema).min(1),
  /** Scopes granted to this agent; capabilities are discoverable only within them. */
  capabilityScopes: uniqueArray(scopeSchema),
  skills: uniqueArray(slugSchema).default([]),
  modelRequirements: modelRequirementsSchema,
  contextPolicy: contextPolicySchema.default({}),
  /** Ceilings: a task may request less, never more. */
  budgets: budgetSchema,
  delegationPolicy: delegationPolicySchema.default({ mode: 'none', allowedAgentIds: [] }),
  evaluationProfile: evaluationProfileSchema.nullable().default(null),
  /** (ADR-079) Optional; absent = the base decision protocol, unchanged. */
  replyFirst: replyFirstPolicySchema.optional(),
});
export type AgentDefinitionInput = z.input<typeof agentDefinitionSchema>;
export type AgentDefinition = z.output<typeof agentDefinitionSchema>;

/** A definition as registered by the platform. */
export const registeredAgentDefinitionSchema = agentDefinitionSchema.extend({
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  registeredAt: timestampSchema,
});
export type RegisteredAgentDefinition = z.output<typeof registeredAgentDefinitionSchema>;

export const agentSummarySchema = z.strictObject({
  agentId: agentIdSchema,
  version: positiveIntSchema,
  displayName: z.string(),
  description: z.string(),
  taskTypes: z.array(taskTypeSchema),
  registeredAt: timestampSchema,
});
export type AgentSummary = z.output<typeof agentSummarySchema>;
