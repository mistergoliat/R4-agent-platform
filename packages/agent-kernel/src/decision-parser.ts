import { z } from 'zod';
import {
  AGENT_DECISION_TYPES,
  decisionFeaturesOf,
  decisionMemberSchema,
  isOutputReferenceLike,
  outputReferenceSchema,
  type ActionElement,
  type AgentDecision,
  type AgentDecisionType,
  type DecisionErrorCode,
  type ProposeActionSequenceDecision,
  type ReplyFirstPolicy,
} from '@r4/contracts';
import type { ModelResponse } from '@r4/model-gateway';
import type { CapabilityDescriptor } from './context.js';

export interface DecisionError {
  readonly code: DecisionErrorCode;
  readonly message: string;
}

export type DecisionParseResult =
  | { readonly ok: true; readonly decision: AgentDecision }
  | { readonly ok: false; readonly error: DecisionError };

/** What semantic validation checks the decision against — platform facts, not model claims. */
export interface DecisionValidationContext {
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly observationIds: ReadonlySet<string>;
  /**
   * (ADR-079) The agent definition's `replyFirst`: which protocol extensions
   * this agent may use and with which capabilities. Absent = the base
   * protocol, exactly as before (an extension field is an unknown key).
   */
  readonly replyFirst?: ReplyFirstPolicy;
}

/**
 * Model output → AgentDecision. The model is untrusted, so every stage can
 * reject, each with its own classified code, and nothing partially valid is
 * ever accepted:
 *
 *   ModelResponse → parse (JSON) → schema (strict) → semantics (platform facts)
 *
 * C1 accepts decisions as structured output only; native tool calls are not a
 * decision transport here (Constitution §27.11 stays open).
 *
 * The strict schemas are also what keeps trusted fields out of the model's
 * reach (R4-D): a decision carrying an execution key, a policy decision, a
 * risk class, a permission, an identity, a receipt or a status is rejected
 * as `invalid_decision_schema`, never silently stripped.
 *
 * (ADR-079) A decision that uses an extension the definition does not
 * enable, or uses one outside what it declares (a `then` capability not in
 * `afterReply`, …), is invalid as a whole: nothing of it is recorded.
 */
export function parseAgentDecision(response: ModelResponse, context: DecisionValidationContext): DecisionParseResult {
  const raw = extractJson(response);
  if (!raw.ok) return raw;
  const document = raw.value;

  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return fail('invalid_decision_schema', 'a decision must be a JSON object');
  }
  const type = (document as { type?: unknown }).type;
  if (typeof type !== 'string' || !(AGENT_DECISION_TYPES as readonly string[]).includes(type)) {
    return fail('unknown_decision_type', `"type" must be one of ${AGENT_DECISION_TYPES.join(', ')}`);
  }

  const parsed = decisionMemberSchema(decisionFeaturesOf(context.replyFirst), type as AgentDecisionType, document).safeParse(document);
  if (!parsed.success) {
    // Paths and messages only: never echo model-provided values.
    return fail('invalid_decision_schema', z.prettifyError(parsed.error));
  }
  const decision = parsed.data;
  const semantic = semanticError(decision, context);
  return semantic ? { ok: false, error: semantic } : { ok: true, decision };
}

function semanticError(decision: AgentDecision, context: DecisionValidationContext): DecisionError | null {
  switch (decision.type) {
    case 'read_capability': {
      const capability = context.capabilities.find((c) => c.capabilityId === decision.capabilityId);
      if (!capability) {
        return error('unknown_capability', 'the requested capability is not available to this run');
      }
      if (capability.riskClass !== 'READ') {
        return error('capability_not_permitted', `${capability.capabilityId} is ${capability.riskClass}; only READ capabilities are invoked (writes are proposed)`);
      }
      // ADR-079 D5: only a field the capability's owner declares as a message for the requester.
      if (decision.replyWith !== undefined && !capability.messageOutputFields?.includes(decision.replyWith)) {
        return error('capability_not_permitted', `${decision.replyWith} is not declared by ${capability.capabilityId} as a message for the requester`);
      }
      return null;
    }
    case 'propose_action': {
      if (!('capabilityId' in decision)) return sequenceError(decision, context);
      // Structure only: whether the action may execute is the Policy Engine's decision, not the kernel's.
      return writeError(decision, context, 'the proposed capability is not available to this run') ?? replyError(decision, decision.capabilityId, context) ?? thenError(decision.then, context);
    }
    case 'complete': {
      const unknown = decision.result.evidence.filter((id) => !context.observationIds.has(id));
      if (unknown.length > 0) {
        return error('unknown_evidence', `evidence must reference observations of this task (${unknown.length} unknown)`);
      }
      return null;
    }
    case 'respond':
      return thenError(decision.then, context);
    case 'wait':
    case 'manage_goal':
      return null;
    case 'request_consultation':
    case 'request_handoff':
      if (decision.contextRefs.some(id => !context.observationIds.has(id))) return error('unknown_evidence', 'human context references must be observations of this task');
      return null;
  }
}

/** One proposed write: a granted non-READ capability, citing only observations of this task. */
function writeError(element: ActionElement, context: DecisionValidationContext, unknownMessage: string): DecisionError | null {
  const capability = context.capabilities.find((c) => c.capabilityId === element.capabilityId);
  if (!capability) {
    return error('unknown_capability', unknownMessage);
  }
  if (capability.riskClass === 'READ') {
    return error('capability_not_permitted', `${capability.capabilityId} is READ; reads are invoked with read_capability, not proposed`);
  }
  const unknown = (element.evidenceRefs ?? []).filter((id) => !context.observationIds.has(id));
  if (unknown.length > 0) {
    return error('unknown_evidence', `evidenceRefs must reference observations of this task (${unknown.length} unknown)`);
  }
  return null;
}



/**
 * (ADR-079 D3) A sequence: every element a proposable write; a `$from`
 * argument names an EARLIER element and an output field that element's
 * capability declares referenceable; a reply only if the last element admits
 * one, not counting the after-reply records that close the sequence: the
 * agent often lists its record last instead of in `then`, the reply tells
 * nothing of it and still goes out only if every action succeeded. Whether a
 * resolved value fits is checked when the platform reaches the element
 * (before it executes).
 */
function sequenceError(decision: ProposeActionSequenceDecision, context: DecisionValidationContext): DecisionError | null {
  for (const [index, element] of decision.actions.entries()) {
    const failed = writeError(element, context, 'a proposed capability is not available to this run');
    if (failed) return failed;
    for (const [name, value] of Object.entries(element.arguments)) {
      if (!isOutputReferenceLike(value)) continue;
      const reference = outputReferenceSchema.safeParse(value);
      if (!reference.success) return error('invalid_decision_schema', `actions[${index}].arguments.${name}: a reference is exactly {"$from": <earlier index>, "field": "<name>"}`);
      const { $from, field } = reference.data;
      if ($from >= index) return error('invalid_decision_schema', `actions[${index}].arguments.${name}: "$from" must name an earlier action`);
      const source = context.capabilities.find((c) => c.capabilityId === decision.actions[$from]!.capabilityId);
      if (!source?.referenceableOutputFields?.includes(field)) {
        return error('invalid_decision_schema', `actions[${index}].arguments.${name}: ${field} is not a referenceable output of ${decision.actions[$from]!.capabilityId}`);
      }
    }
  }
  const records = context.replyFirst?.afterReply ?? [];
  const told = decision.actions.findLast((a) => !records.includes(a.capabilityId)) ?? decision.actions.at(-1)!;
  return replyError(decision, told.capabilityId, context) ?? thenError(decision.then, context);
}

/**
 * (ADR-079 D4) A proposal's `replyOnSuccess` only for a capability the
 * definition declares as admitting it (for a sequence: see sequenceError), and
 * a proposal's `then` only together with such a reply.
 */
function replyError(decision: { readonly replyOnSuccess?: string | undefined; readonly then?: readonly ActionElement[] | undefined }, capabilityId: string, context: DecisionValidationContext): DecisionError | null {
  if (decision.then && decision.replyOnSuccess === undefined) {
    return error('invalid_decision_schema', '"then" on a proposal runs after its "replyOnSuccess"; without one, propose the actions instead');
  }
  if (decision.replyOnSuccess !== undefined && !(context.replyFirst?.replyOnSuccess ?? []).includes(capabilityId)) {
    return error('capability_not_permitted', `${capabilityId} is not declared to admit "replyOnSuccess"`);
  }
  return null;
}

/** (ADR-079 D1) Every element of `then`: a declared after-reply write, with literal arguments. */
function thenError(then: readonly ActionElement[] | undefined, context: DecisionValidationContext): DecisionError | null {
  if (!then) return null;
  const declared = new Set(context.replyFirst?.afterReply ?? []);
  for (const element of then) {
    const failed = writeError(element, context, 'a "then" capability is not available to this run');
    if (failed) return failed;
    if (!declared.has(element.capabilityId)) {
      return error('capability_not_permitted', `${element.capabilityId} is not declared for "then" (afterReply)`);
    }
    if (Object.values(element.arguments).some(isOutputReferenceLike)) {
      return error('invalid_decision_schema', '"then" arguments are literal values; "$from" references exist only within "actions"');
    }
  }
  return null;
}

function extractJson(response: ModelResponse): { ok: true; value: unknown } | { ok: false; error: DecisionError } {
  if (response.structuredData !== undefined) return { ok: true, value: response.structuredData };
  if (typeof response.content === 'string' && response.content.trim().length > 0) {
    try {
      return { ok: true, value: JSON.parse(response.content) as unknown };
    } catch {
      return fail('invalid_structured_output', 'model output is not a JSON document');
    }
  }
  if (response.toolCalls.length > 0) {
    return fail('invalid_structured_output', 'native tool calls are not an accepted decision transport; a JSON decision is required');
  }
  return fail('invalid_structured_output', 'model returned no output');
}

function error(code: DecisionErrorCode, message: string): DecisionError {
  return { code, message };
}

function fail(code: DecisionErrorCode, message: string): { ok: false; error: DecisionError } {
  return { ok: false, error: error(code, message) };
}
