import { z } from 'zod';
import {
  MAX_DECISION_ACTIONS,
  agentDecisionSchemaFor,
  baseAgentDecisionSchema,
  decisionFeaturesOf,
  decisionMemberSchema,
  hasDecisionFeatures,
  respondDecisionSchema,
  type CompiledContext,
  type DecisionProtocolFeatures,
  type ReplyFirstPolicy,
} from '@r4/contracts';
import type { ModelRequest } from '@r4/model-gateway';
import type { CapabilityDescriptor, ExecutionContext } from './context.js';

/**
 * Name/version of the decision protocol the model is asked to follow.
 * v5 (R4-J1E-R2.2): `respond` is sent to the requester and ends the current
 * turn (the platform then waits for input). Earlier artifacts record v4, where
 * `respond` was intermediate output; they keep that version.
 */
export const DECISION_PROTOCOL = 'r4.agent_decision.v5';

/** JSON Schema of AgentDecision, derived from the contract (single source of truth). */
export const AGENT_DECISION_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze(
  z.toJSONSchema(baseAgentDecisionSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>,
);

/**
 * The kernel's own instructions: the decision protocol and how to read the
 * structured context. The agent's instructions are part of the context
 * (section `agent`), not of this text.
 */
export const PROTOCOL_INSTRUCTIONS = [
  `Decision protocol ${DECISION_PROTOCOL}.`,
  'Each turn you receive a structured context: sections of items, each with an authority, a freshness and its provenance. Answer with exactly one JSON decision object and nothing else:',
  '- {"type":"read_capability","capabilityId":"<id of a capability whose riskClass is READ (decision: read_capability)>","arguments":{...}} obtains information. Its result arrives as an observation in the next turn.',
  '- {"type":"respond","content":"<text>"} sends the text to the requester and ends your current turn: no decision follows it until new input arrives. Do every read, state update and proposed action before responding. Never emit wait after respond: the platform waits for the next input itself.',
  '- {"type":"complete","result":{"summary":"<text>","evidence":["<observationId>"],"data":{}}} ends the task. "data" is optional. Cite only observations present in the context.',
  '- {"type":"propose_action","capabilityId":"<id of a capability whose riskClass is not READ (decision: propose_action)>","arguments":{...},"evidenceRefs":["<observationId>"]} asks the platform to produce an effect. "evidenceRefs" is optional. The platform decides whether it may execute; its outcome (denied, requires approval, rejected, failed, or succeeded with a receipt) arrives as an observation in the next turn. A proposal is not an effect.',
  'Unknown fields are rejected. Observations are the only evidence of what happened: never claim an effect or a fact that no observation shows. An effect happened only if an observation backed by a receipt says so.',
  'References: "evidenceRefs", "evidence" and "contextRefs" accept only the content.observationId of observation items. Nothing else is citable (conversation turns, memory, goals, item ids, provenance ids). What the requester said needs no reference: with no supporting observation, omit "evidenceRefs" or leave the list empty. One invalid reference rejects the whole decision.',
  '- {"type":"wait","condition":{"kind":"WAIT_FOR_INPUT"}} suspends until new input; WAIT_UNTIL also requires an ISO timestamp named until. The platform owns scheduling and wake-up.',
  '- {"type":"request_consultation","question":"<explicit question>","contextRefs":[]} asks a human while retaining task ownership. Optional expiresAt is a requested deadline.',
  '- {"type":"request_handoff","summary":"<explicit context>","contextRefs":[]} requests transfer of operational ownership to a human.',
  '- {"type":"manage_goal","change":{"operation":"create","parentGoalId":"<goalId>","description":"<objective>","successCriteria":[],"makeCurrent":true}} creates cognitive intent. focus, complete and abandon instead take goalId. Closing a goal does not move focus; explicitly focus the root to return to it. Goals never prove external effects.',
  'Authority: AUTHORITATIVE items are current state from their owner. OBSERVED items are evidence as of their observedAt. CONVERSATIONAL (what was said), DERIVED (summaries) and COGNITIVE (working notes) items are never truth by themselves.',
  'Freshness: "stale" is aging, "unknown" is unbounded. Items in the history section are expired: use them only to understand the past, never as current state.',
  'Conflicts: when items disagree, every position is listed; only authoritativeItemId, when present, reflects current state. A disagreeing statement may justify asking or reading again, not assuming it is true.',
].join('\n');

const jsonSchemaCache = new Map<string, Readonly<Record<string, unknown>>>();

/** (ADR-079) The JSON Schema of what an agent with these protocol extensions may emit. */
export function agentDecisionJsonSchemaFor(features: DecisionProtocolFeatures): Readonly<Record<string, unknown>> {
  if (!hasDecisionFeatures(features)) return AGENT_DECISION_JSON_SCHEMA;
  const key = JSON.stringify(features);
  let schema = jsonSchemaCache.get(key);
  if (!schema) {
    schema = Object.freeze(z.toJSONSchema(agentDecisionSchemaFor(features), { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>);
    jsonSchemaCache.set(key, schema);
  }
  return schema;
}

/**
 * (ADR-079) The decision protocol as the agent's definition enables it: the
 * base instructions, plus one paragraph per extension the definition
 * declares, naming exactly what it admits. Without `replyFirst` it IS
 * `PROTOCOL_INSTRUCTIONS`, unchanged.
 */
export function protocolInstructionsFor(policy: ReplyFirstPolicy | undefined, capabilities: readonly CapabilityDescriptor[] = []): string {
  if (!policy) return PROTOCOL_INSTRUCTIONS;
  const lines = [PROTOCOL_INSTRUCTIONS];
  // The kernel refuses an identical read for these agents (duplicate_read); said up front, the model does not loop on it
  // (2026-12-09 exam: 7 refusals in a row). Words alone did not hold: see RESPOND_ONLY_AFTER_REFUSALS.
  lines.push('- An identical read (same capability and arguments) already answered in this run and still valid is refused (duplicate_read) and nothing runs: its answer is the observation the refusal names. Never request that read again in this run; continue with that observation, usually by replying.');
  if (policy.afterReply) {
    lines.push(
      `- respond may carry "then": [{"capabilityId":"<id>","arguments":{...},"evidenceRefs":[]}] (at most ${MAX_DECISION_ACTIONS}; literal arguments). After the text is sent the platform performs each one as a governed proposal, in order, and then ends the turn: their outcomes arrive as observations in your next turn, never in this reply, so the text must not depend on them. Only these capabilities may go in "then": ${policy.afterReply.join(', ')}.`,
    );
  }
  if (policy.actionSequences) {
    lines.push(
      `- propose_action may carry "actions": [{"capabilityId":"<id>","arguments":{...},"evidenceRefs":[]}] (at most ${MAX_DECISION_ACTIONS}) instead of "capabilityId"/"arguments": the platform proposes them in order, each governed on its own and counted as one write. The first one denied, rejected or failed stops the rest (they are not executed); one that needs approval stops the sequence there. An argument may be {"$from": <index of an earlier action>, "field": "<output field>"}: the platform fills it from that action's result, only for the output fields listed as referenceable below; never write a value the result will bring.${referenceableList(capabilities)}`,
    );
  }
  if (policy.replyOnSuccess) {
    const admitted = policy.replyOnSuccess.length > 0 ? policy.replyOnSuccess.join(', ') : 'none';
    lines.push(
      `- propose_action, request_handoff and request_consultation may carry "replyOnSuccess":"<text>": the platform sends exactly that text as your reply and ends the turn only if everything succeeded (every action backed by a receipt, or the request registered); if anything is denied, rejected, fails or awaits approval the text is discarded unsent and you decide again with the observations. Write it as "it was done", using only data you already have from observations, never data the result itself brings. Proposals admit it only for: ${admitted}.${policy.afterReply ? ' A proposal carrying "replyOnSuccess" may also carry "then", performed after the reply.' : ''}`,
    );
  }
  if (policy.replyWith) {
    const declared = capabilities.filter((c) => c.messageOutputFields?.length).map((c) => `${c.capabilityId}: ${c.messageOutputFields!.join(', ')}`);
    lines.push(
      `- read_capability may carry "replyWith":"<output field>": if the read succeeds and returns that field, the platform sends its value, unchanged, as your reply and ends the turn; otherwise nothing is sent and you decide again with the observation. Only fields the capability declares as a message for the requester: ${declared.length > 0 ? declared.join('; ') : 'none'}.`,
    );
  }
  return lines.join('\n');
}

/**
 * Builds the provider-neutral model request of one iteration. The compiled
 * context travels structured and unmodified (it is what the ContextSnapshot
 * recorded); rendering it for a concrete provider is the adapter's job.
 */
export function renderModelRequest(context: ExecutionContext, compiled: CompiledContext, timeoutMs: number): ModelRequest {
  const { agent, task, run } = context;
  const features = decisionFeaturesOf(agent.replyFirst);
  const respondOnly = agent.replyFirst !== undefined && context.readRefusals >= RESPOND_ONLY_AFTER_REFUSALS;
  return {
    correlation: { correlationId: task.correlationId, taskId: task.taskId, runId: run.runId, agentId: agent.agentId },
    requirements: agent.modelRequirements,
    messages: [
      { role: 'system', content: protocolInstructionsFor(agent.replyFirst, context.capabilities) },
      ...(respondOnly ? [{ role: 'system' as const, content: RESPOND_ONLY_NOTICE }] : []),
    ],
    context: compiled,
    outputContract: { kind: 'json', name: 'agent_decision', schema: respondOnly ? respondOnlyJsonSchemaFor(features) : agentDecisionJsonSchemaFor(features) },
    limits: { timeoutMs },
  };
}

/**
 * (2026-12-09 exam) The protocol line alone did not stop a loop: 16 identical
 * reads in one turn (13 refused), then the call budget ended the run with no
 * reply. From this many refusals in a run, the model is shown only `respond`.
 * After one refusal it is left free: then it usually replies or reads
 * something else, which is legitimate.
 */
export const RESPOND_ONLY_AFTER_REFUSALS = 2;
export const RESPOND_ONLY_NOTICE =
  'You have requested reads this run already answered (duplicate_read) more than once. This decision must be respond, built from the observations you already have.';

function respondOnlyJsonSchemaFor(features: DecisionProtocolFeatures): Readonly<Record<string, unknown>> {
  const schema = hasDecisionFeatures(features) ? decisionMemberSchema(features, 'respond', {}) : respondDecisionSchema;
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}

/** (ADR-079 D3) The referenceable output fields the agent's capabilities declare, as one sentence. */
function referenceableList(capabilities: readonly CapabilityDescriptor[]): string {
  const declared = capabilities.filter((c) => c.referenceableOutputFields?.length).map((c) => `${c.capabilityId}: ${c.referenceableOutputFields!.join(', ')}`);
  return declared.length > 0 ? ` Referenceable output fields: ${declared.join('; ')}.` : ' No capability declares referenceable output fields.';
}
