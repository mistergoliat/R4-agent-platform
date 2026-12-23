import type { InputContext } from '@r4/contracts';
import type { AutonomyControlsState } from './autonomy.js';
import type { ChannelAccounts, ContactFeedbackEvent, ConversationRating, OutboundDocument, ProviderStatusEvent, ReplyButton, SessionTranscriptEvent, VerifiedAccount, VerifiedAccountEvent } from './channel.js';
import type { DispatchDecision, DispatchFacts, OutboundOrigin, OutboundStatus, SubmissionDisposition, SubmissionResult } from './delivery.js';
import type { InboundInspector } from './inspection.js';

/**
 * Persistence port of R4-I production state. Only operational state needed
 * for idempotency, conversation binding, delivery lifecycle and
 * audit/reconciliation — everything else (conversation text, decisions,
 * ownership, effects) stays with its existing owners and is only read.
 * Implementations must be durable and safe under concurrent processes
 * (unique constraints and row locks, never in-memory checks).
 */

export interface AutonomyControlRecord {
  /** `global` or `channel:<id>`. */
  readonly scope: string;
  readonly autonomyEnabled: boolean;
  readonly reason: string;
  readonly changedBy: string;
  readonly changedAt: string;
  readonly version: number;
}

export interface AutonomyControlChange {
  readonly scope: string;
  readonly autonomyEnabled: boolean;
  readonly reason: string;
  readonly changedBy: string;
  readonly correlationId: string;
}

export type InboundStatus = 'received' | 'ingested' | 'rejected' | 'failed';

export interface InboundEventRecord {
  readonly inboundId: string;
  readonly channel: string;
  readonly providerEventId: string;
  readonly status: InboundStatus;
  /** text | unsupported | media | rejected */
  readonly contentKind: string;
  readonly contentType: string | null;
  /** Canonical text, kept only until the input is durable in R4 (then cleared). */
  readonly content: string | null;
  readonly contentSha256: string | null;
  readonly conversationKey: string | null;
  readonly accountRef: string | null;
  /** Delivery address, kept only until the binding holds it (then cleared). */
  readonly conversationRef: string | null;
  readonly bindingId: string | null;
  readonly taskId: string | null;
  readonly inputId: string | null;
  /** autonomous | held:<reason> | duplicate_task_input … */
  readonly disposition: string | null;
  readonly failureCode: string | null;
  readonly occurredAt: string | null;
  readonly receivedAt: string;
  readonly settledAt: string | null;
  readonly correlationId: string;
  /** (ADR-079 D2) The adapter's validated input context, kept only until the input is durable in R4 (then cleared). */
  readonly inputContext?: InputContext | null;
}

export interface NewInboundEvent {
  readonly inboundId: string;
  readonly channel: string;
  readonly providerEventId: string;
  readonly contentKind: 'text' | 'unsupported' | 'media' | 'rejected';
  readonly contentType: string | null;
  readonly content: string | null;
  readonly contentSha256: string | null;
  readonly conversationKey: string | null;
  readonly accountRef: string | null;
  readonly conversationRef: string | null;
  readonly occurredAt: string | null;
  readonly status: 'received' | 'rejected';
  readonly failureCode: string | null;
  readonly correlationId: string;
  /** (ADR-079 D2) Only with text content. */
  readonly inputContext?: InputContext | null;
}

/** What the inbound transaction needs, besides the event, to build the trusted context. */
export interface InspectedInbound {
  readonly inspector: InboundInspector;
  /** False for unsupported content: persisted as its marker, never inspected. */
  readonly inspectable: boolean;
  readonly senderRef: string;
  /** The adapter attests a direct conversation and senderRef is the conversation reference. */
  readonly direct: boolean;
}

export interface InboundSettlement {
  readonly status: 'ingested' | 'failed';
  readonly bindingId?: string | null;
  readonly taskId?: string | null;
  readonly inputId?: string | null;
  readonly disposition?: string | null;
  readonly failureCode?: string | null;
}

export interface ConversationBindingRecord {
  readonly bindingId: string;
  readonly channel: string;
  readonly conversationKey: string;
  readonly accountRef: string;
  readonly recipientRef: string;
  readonly taskId: string | null;
  readonly status: 'open' | 'closed';
  /** Decided once when the binding opens (stable cohort per conversation). */
  readonly autonomy: 'autonomous' | 'excluded';
  readonly eligibilityReason: string;
  readonly rolloutFingerprint: string;
  readonly profile: string;
  readonly profileFingerprint: string;
  readonly createdAt: string;
  readonly lastInboundAt: string | null;
  readonly closedAt: string | null;
  readonly closedReason: string | null;
}

export interface NewConversationBinding {
  readonly bindingId: string;
  readonly channel: string;
  readonly conversationKey: string;
  readonly accountRef: string;
  readonly recipientRef: string;
  readonly autonomy: 'autonomous' | 'excluded';
  readonly eligibilityReason: string;
  readonly rolloutFingerprint: string;
  readonly profile: string;
  readonly profileFingerprint: string;
}

export interface TaskStateFacts {
  readonly status: string;
  readonly terminalIntent: boolean;
  /** A handoff is requested or active (humans own the task). */
  readonly humanOwned: boolean;
  /** The task's status reason (e.g. `idle_timeout`); absent where the store does not read it. */
  readonly statusReason?: string | null;
}

/**
 * (Case idle close) An open binding whose task may have gone idle (the sweep's pre-selection; the Temporal Runtime
 * decides under the task lock), or whose task the sweep already closed while the binding stayed open (a crash
 * between the two).
 */
export interface IdleConversation {
  readonly bindingId: string;
  readonly channel: string;
  readonly taskId: string;
  readonly taskStatus: string;
}

export interface OutboundRecord {
  readonly outboundId: string;
  readonly origin: OutboundOrigin;
  /** The accepted `respond` step (agent origin): the durable response identity. */
  readonly responseStepId: string | null;
  readonly taskId: string;
  readonly runId: string | null;
  readonly bindingId: string;
  readonly channel: string;
  readonly idempotencyKey: string;
  readonly contentSha256: string;
  readonly status: OutboundStatus;
  readonly holdReason: string | null;
  readonly cancelReason: string | null;
  readonly duplicateOf: string | null;
  readonly providerMessageId: string | null;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly leaseOwner: string | null;
  readonly leaseGeneration: number;
  readonly leaseExpiresAt: string | null;
  readonly errorClass: string | null;
  readonly errorCode: string | null;
  /** Platform origin (ADR-041): the run-failure handoff this fallback announces. */
  readonly humanRequestId: string | null;
  /** Platform origin, notice (R-4): the pack's identity of this notice within its task (exactly one of humanRequestId / noticeKey). */
  readonly noticeKey: string | null;
  /** Operator origin: who wrote it; operator resolution: who settled it. */
  readonly humanRef: string | null;
  /** (ADR-048 D5) Operator origin: the writer's visible name, from the operator registry, when it has one. */
  readonly authorName: string | null;
  readonly resolvedBy: string | null;
  readonly profile: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly dispatchedAt: string | null;
  readonly acceptedAt: string | null;
  readonly deliveredAt: string | null;
  readonly readAt: string | null;
  readonly failedAt: string | null;
  readonly correlationId: string;
}

export interface DeliveryAttemptRecord {
  readonly outboundId: string;
  readonly attempt: number;
  readonly leaseGeneration: number;
  readonly owner: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  /** accepted | not_sent | rejected | unknown | null (in flight, or the process died) */
  readonly outcome: string | null;
  readonly providerMessageId: string | null;
  readonly httpStatus: number | null;
  readonly errorClass: string | null;
  readonly errorCode: string | null;
  readonly latencyMs: number | null;
}

export interface DeliveryEventRecord {
  readonly eventId: string;
  readonly channel: string;
  readonly eventKey: string;
  readonly outboundId: string | null;
  readonly providerMessageId: string;
  readonly status: string;
  readonly occurredAt: string;
  readonly receivedAt: string;
  /** applied | ignored | unmatched */
  readonly effect: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly errorCode: string | null;
}

/** Proof of dispatch ownership of one outbound: owner + fencing generation. */
export interface DispatchToken {
  readonly outboundId: string;
  readonly owner: string;
  readonly generation: number;
  readonly attempt: number;
}

export type DispatchClaim =
  | { readonly kind: 'dispatch'; readonly outbound: OutboundRecord; readonly token: DispatchToken; readonly accountRef: string; readonly recipientRef: string; readonly text: string; readonly document: OutboundDocument | null; readonly replyButtons: readonly ReplyButton[] | null }
  | { readonly kind: 'held'; readonly outbound: OutboundRecord; readonly reason: string }
  | { readonly kind: 'cancelled'; readonly outbound: OutboundRecord; readonly reason: string };

export interface ClaimOutboundCommand {
  readonly owner: string;
  /**
   * Only outbounds of these channels are claimed: the ones this dispatcher has an adapter for. Several gateways (one
   * per channel) can share one database; an outbound of another channel is left for its own gateway, never rejected.
   */
  readonly channels: readonly string[];
  /** (ADR-089) And only of these accounts, for a channel with an entry: another account's gateway sends its own. */
  readonly accounts?: ChannelAccounts;
  readonly leaseMs: number;
  /** A held outbound is re-evaluated no earlier than this. */
  readonly holdRecheckMs: number;
  readonly customerWindowMs: (channel: string) => number | null;
  readonly deniedNow: (conversationKey: string) => boolean;
  /** The pure gate (decideDispatch), called with facts read in the claim transaction. */
  readonly decide: (facts: DispatchFacts) => DispatchDecision;
}

export interface NewOperatorOutbound {
  readonly outboundId: string;
  readonly taskId: string;
  readonly text: string;
  readonly humanRef: string;
  /** (ADR-048 D5) The writer's visible name from the operator registry; null when the registry has none. */
  readonly authorName: string | null;
  readonly responseKey: string;
  readonly correlationId: string;
}

/**
 * (R-4) A platform notice: a fixed text an agent pack rendered from an owner's validated structured answer, never
 * from model output. Delivered under the same gates as agent output. Idempotent per (taskId, noticeKey): the same key
 * with the same text is a replay; with another text it is refused.
 */
export interface NewPlatformNotice {
  readonly taskId: string;
  /** `^[a-z][a-z0-9._:-]{2,199}$`, e.g. `<pack>.<kind>:<reference>`. */
  readonly noticeKey: string;
  /** The notice text; with a document, its caption. */
  readonly text: string;
  readonly correlationId: string;
  /**
   * (Platform notice document) The owner's file sent with the notice, verified by the pack against the owner's SHA-256.
   * The store checks the bytes against `sha256`; a replay must carry the same text and the same document.
   */
  readonly document?: OutboundDocument;
  /**
   * (ADR-067 S3) Reply buttons sent with the text (never with a document); a replay must carry the same ones. Only a
   * channel adapter that supports them sends such a notice; any other refuses it before the provider call.
   */
  readonly replyButtons?: readonly ReplyButton[];
}

export interface ThreadEntry {
  /** Stable ordering cursor (`<iso time>|<id>`). */
  readonly cursor: string;
  readonly at: string;
  readonly kind: 'contact' | 'agent' | 'operator' | 'event';
  readonly text: string | null;
  readonly refs: Readonly<Record<string, string | null>>;
  readonly delivery: { readonly outboundId: string; readonly status: OutboundStatus; readonly holdReason: string | null; readonly cancelReason: string | null; readonly providerMessageId: string | null } | null;
}

export interface ConversationSummary {
  readonly bindingId: string;
  readonly channel: string;
  /** (ADR-060) The provider-side account the conversation is on (the business account of the channel): never personal data. */
  readonly accountRef: string;
  readonly taskId: string | null;
  readonly taskStatus: string | null;
  readonly bindingStatus: 'open' | 'closed';
  readonly autonomy: 'autonomous' | 'excluded';
  readonly humanOwned: boolean;
  readonly lastInboundAt: string | null;
  readonly createdAt: string;
  /** (ADR-057 D3) Whether the contact is in the conversation now, as the channel last reported; null: the channel never said. */
  readonly presence: { readonly state: 'present' | 'away'; readonly since: string } | null;
}

export interface ProductionAttention {
  readonly unknownOutbound: readonly OutboundRecord[];
  readonly heldOutbound: readonly OutboundRecord[];
  readonly failedOutbound: readonly OutboundRecord[];
  /**
   * (R4-J4-R7-1) Agent or platform output the delivery gate cancelled because it went stale (`expired`) or the
   * channel window closed (`window_closed`): the contact never received it and nothing re-sends it automatically.
   */
  readonly undeliveredOutbound: readonly OutboundRecord[];
  readonly failedInbound: readonly InboundEventRecord[];
  readonly rejectedInbound: readonly InboundEventRecord[];
  readonly unmatchedStatusEvents: readonly DeliveryEventRecord[];
}

/** Counters derived from durable production state (never from logs). */
export interface ProductionMetrics {
  readonly inbound_received: number;
  readonly inbound_duplicate: number;
  readonly inbound_rejected: number;
  readonly inbound_failed: number;
  readonly task_created: number;
  readonly task_continued: number;
  readonly inbound_held: Readonly<Record<string, number>>;
  readonly outbound_created: number;
  readonly outbound_dispatch_attempted: number;
  readonly outbound_accepted: number;
  readonly outbound_delivered: number;
  readonly outbound_read: number;
  readonly outbound_failed: number;
  readonly outbound_unknown: number;
  readonly outbound_cancelled: Readonly<Record<string, number>>;
  readonly outbound_held_now: number;
  readonly kill_switch_blocks: number;
  readonly rollout_blocks: number;
  readonly human_handoffs: number;
  readonly approvals: number;
  readonly run_failure_recoveries: number;
  readonly model_calls: number;
  /** Governed write commands (R4-D) by capability; which of them reach a REAL owner is stated by the production profile. */
  readonly writes_by_capability: Readonly<Record<string, number>>;
  readonly latency: {
    readonly outboundDispatchMs: { readonly p50: number | null; readonly p95: number | null; readonly n: number };
    readonly deliveryConfirmationMs: { readonly p50: number | null; readonly p95: number | null; readonly n: number };
    readonly customerTurnMs: { readonly p50: number | null; readonly p95: number | null; readonly n: number };
  };
}

export interface ProductionStore {
  // Autonomy controls (kill switch). A missing row reads as DISABLED.
  readControls(): Promise<{ readonly state: AutonomyControlsState; readonly records: readonly AutonomyControlRecord[] }>;
  setControl(change: AutonomyControlChange): Promise<AutonomyControlRecord>;

  // Inbound (dedupe by provider event identity under a unique constraint).
  recordInbound(event: NewInboundEvent): Promise<{ readonly record: InboundEventRecord; readonly created: boolean }>;
  /**
   * R4-I.1 (ADR-040): one transaction under the conversation lock — duplicate check first (a
   * re-delivery is never inspected), then the trusted context (open binding, task state, database
   * clock), then the inspector, then the insert of the decided text and its sha256. `event.content`
   * is the candidate text (`contentSha256` is ignored and recomputed from the decided text).
   */
  recordInboundInspected(event: NewInboundEvent, inspected: InspectedInbound): Promise<{ readonly record: InboundEventRecord; readonly created: boolean }>;
  settleInbound(inboundId: string, settlement: InboundSettlement): Promise<void>;
  /**
   * (Inbound multimodal v1) Replaces an UNSETTLED media (or unsupported) row's content with its decided text (and hash),
   * before that text becomes an input; cleared at settlement like any inbound content. No-op once settled.
   */
  recordInboundPerception(inboundId: string, text: string): Promise<void>;
  /**
   * (Reactions) The outbound a provider message id names, with the text of the agent response it delivered and whether
   * it is the latest agent outbound of its task, and the respond step that produced it. Null: not one of this
   * deployment's agent messages.
   */
  reactionTarget(channel: string, providerMessageId: string): Promise<{ readonly taskId: string; readonly text: string | null; readonly latest: boolean; readonly stepId: string } | null>;
  /** One inbound event as it is now (null: unknown). */
  inboundEvent(inboundId: string): Promise<InboundEventRecord | null>;
  /**
   * Received but never settled (a crash between persistence and ingestion), of these channels only: gateways of
   * different channels may share one database, and another channel's row is not this gateway's to ingest. Nor (ADR-089)
   * is another account's, for a channel with an entry in `accounts`.
   */
  unsettledInbound(olderThanMs: number, limit: number, channels: readonly string[], accounts?: ChannelAccounts): Promise<InboundEventRecord[]>;

  // Conversation binding (at most one open binding per conversation, by unique constraint).
  findOpenBinding(channel: string, conversationKey: string): Promise<ConversationBindingRecord | null>;
  /** Inserts, or returns the open binding a concurrent writer created first. */
  openBinding(binding: NewConversationBinding): Promise<ConversationBindingRecord>;
  attachTask(bindingId: string, taskId: string): Promise<ConversationBindingRecord>;
  /** Closes an open binding once (`closed_reason` is final); false when it was already closed. */
  closeBinding(bindingId: string, reason: string): Promise<boolean>;
  touchBinding(bindingId: string, at: string): Promise<void>;
  bindingByTask(taskId: string): Promise<ConversationBindingRecord | null>;
  /**
   * (Case idle close) Open bindings of `channel` whose task is waiting for input with no input for `idleForMs` (temporal clock;
   * no input: the binding's creation), no outbound pending, dispatching or unknown, no open human request, no
   * unsettled action execution, no terminal intent, no approval outcome to carry out and no inbound message still
   * being ingested — plus open bindings whose task already ended `idle_timeout`. Oldest first, at most `limit`.
   */
  idleConversations(command: { readonly channel: string; readonly idleForMs: number; readonly limit: number }): Promise<IdleConversation[]>;
  taskState(taskId: string): Promise<TaskStateFacts | null>;
  /** (ADR-045) The task created with this creation idempotency key, if any (a crash may leave it unattached to its binding). */
  taskByCreationKey(idempotencyKey: string): Promise<string | null>;

  // Outbound (the delivery owner's state).
  /**
   * Creates the outbound of every accepted `respond` of a bound task that has
   * none yet (one per step, by unique constraint). A matching agent response
   * is created cancelled (`duplicate_content`) only when a live outbound of
   * the same task represents the same latest evaluated inbound input and the
   * candidate snapshot includes every currently durable task input.
   */
  materializeResponses(command: { readonly limit: number }): Promise<OutboundRecord[]>;
  /**
   * (ADR-041) Creates the one platform fallback outbound (`text`) of every
   * still-requested platform handoff of a bound task whose reason is a run
   * failure (any of RUN_FAILURE_HANDOFF_REASONS: ADR-028 recovery exhausted, a
   * non-retryable model failure, or an R4-J4-R7-1 contingency).
   * At most one per handoff, by unique constraint.
   */
  materializeRunFailureFallbacks(command: { readonly text: string; readonly channels: readonly string[]; readonly limit: number }): Promise<OutboundRecord[]>;
  /**
   * (ADR-041 extension, F-ADV-2) Creates the one platform notice outbound (`text`) of every still-requested human
   * request the AGENT opened (a consultation, or a handoff with initiatedBy=agent) in a conversation bound to one of
   * `profiles` (a run that replies ends its turn, so such a request never had a reply in its run; a consultation without
   * pause, ADR-056 D1, is the exception: its run goes on to the reply, so it gets no notice — unless that run ended
   * without replying after it). The request itself is
   * untouched. At most one per request, by the same unique constraint as the run-failure fallback.
   */
  materializeHumanRequestNotices(command: { readonly text: string; readonly profiles: readonly string[]; readonly limit: number }): Promise<OutboundRecord[]>;
  createOperatorOutbound(command: NewOperatorOutbound): Promise<{ readonly record: OutboundRecord; readonly replayed: boolean }>;
  /** (R-4) Queues one platform notice for a channel-bound task; see NewPlatformNotice. */
  createPlatformNotice(command: NewPlatformNotice): Promise<{ readonly record: OutboundRecord; readonly replayed: boolean }>;
  claimNextOutbound(command: ClaimOutboundCommand): Promise<DispatchClaim | null>;
  /** Fenced by the token; a lost lease still records provider acceptance as evidence (unknown → accepted). */
  recordSubmission(token: DispatchToken, result: SubmissionResult, disposition: SubmissionDisposition): Promise<{ readonly applied: boolean; readonly outbound: OutboundRecord }>;
  /** `dispatching` rows whose lease expired (the dispatcher died mid-call) become `unknown`. */
  expireDispatchLeases(limit: number): Promise<OutboundRecord[]>;
  /** (Platform notice document) Drops the staged bytes of every document whose outbound can no longer be submitted; returns how many. */
  purgeSettledDocuments(limit: number): Promise<number>;
  applyProviderStatus(event: ProviderStatusEvent): Promise<{ readonly duplicate: boolean; readonly effect: 'applied' | 'ignored' | 'unmatched'; readonly outbound: OutboundRecord | null; readonly from: OutboundStatus | null; readonly to: OutboundStatus | null }>;
  resolveOutbound(command: { readonly outboundId: string; readonly outcome: 'delivered' | 'failed'; readonly humanRef: string; readonly note: string; readonly correlationId: string }): Promise<OutboundRecord>;
  cancelOutbound(command: { readonly outboundId: string; readonly humanRef: string; readonly reason: string; readonly correlationId: string }): Promise<OutboundRecord>;
  /** Cancels every pending agent outbound of the task (a human took over). */
  cancelPendingAgentOutbound(taskId: string, reason: string): Promise<number>;
  /**
   * (Profile migration) Moves the open conversations of `channel` that are not on `to` onto it: the binding's profile
   * and its task's agent version change together, under the task lock, and the task keeps its whole history (the
   * worker of the new version claims it, an unanswered input included). A conversation with something in flight is
   * left for a later pass: a run holding its lease, an effect not settled, an approval pending. Only tasks of the same
   * agent move; a task already ended is left (the ingress closes its binding). Recorded as `task.agent_migrated`.
   * `preview`: decides and reports, changes nothing.
   */
  migrateConversations(command: ConversationMigration): Promise<ConversationMigrationResult[]>;

  // Read side.
  outbound(outboundId: string): Promise<OutboundRecord | null>;
  outboundForTask(taskId: string): Promise<OutboundRecord[]>;
  attempts(outboundId: string): Promise<DeliveryAttemptRecord[]>;
  deliveryEvents(outboundId: string): Promise<DeliveryEventRecord[]>;
  thread(taskId: string): Promise<ThreadEntry[]>;
  /**
   * (R4-J4-R7-4) What was said in the earlier tasks of `taskId`'s channel conversation (the `thread` turns:
   * contact, agent with its delivery, operator), at or after `since`, from at most `maxTasks` tasks: the newest
   * `limit` turns, oldest first, in one round trip. `earlierTasks` counts those tasks with at least one turn at or
   * after `since`. The window applies to each turn's own time, never to when a task or binding ended.
   */
  earlierConversationTurns(taskId: string, options: { readonly since: string; readonly limit: number; readonly maxTasks: number }): Promise<{ readonly turns: ThreadEntry[]; readonly earlierTasks: number }>;
  /** (M3) The earlier tasks of `taskId`'s channel conversation (same lineage as `earlierConversationTurns`), newest first, at most `maxTasks`. */
  earlierConversationTasks(taskId: string, maxTasks: number): Promise<string[]>;
  conversations(limit: number): Promise<ConversationSummary[]>;
  /** (ADR-057 D3) Records the contact's presence on the open binding(s) of a conversation, only if newer. Returns rows changed. */
  recordPresence(conversationKey: string, state: 'present' | 'away', at: string): Promise<number>;
  /**
   * (ADR-084 D2) Writes the account the channel verified on the OPEN binding of the conversation (`account` null clears
   * it), unless the proof is stale: issued more than 60 s before the last one was written. Returns rows changed (0: no
   * open binding, or stale; nothing changes).
   */
  recordVerifiedAccount(channel: string, conversationKey: string, event: Pick<VerifiedAccountEvent, 'issuedAt' | 'account'>): Promise<number>;
  /** (ADR-084 D3) The account verified on a task's binding (null: none), with the binding's channel and status. Null: the task has no binding. */
  verifiedAccountByTask(taskId: string): Promise<{ readonly channel: string; readonly status: 'open' | 'closed'; readonly account: VerifiedAccount | null } | null>;
  /**
   * (ADR-067 D2) Records a contact's rating against the conversation's task (the rated reply's task for `message`,
   * else the conversation's open binding, else its newest one; null when none). Idempotent by (channel, eventId):
   * returns 1 when recorded, 0 for a re-delivery.
   */
  recordFeedback(channel: string, conversationKey: string, feedback: ContactFeedbackEvent): Promise<number>;
  /**
   * (ADR-067 S3) The rating `inbound` comments on, or null. It does when the task's latest rating of the conversation on
   * this channel is `mas_o_menos` or `mal` without a comment, given at most `windowMs` before the inbound, and the contact
   * sent nothing else since. Also when the inbound was already recorded as that comment (a resumed inbound).
   */
  feedbackAwaitingComment(channel: string, conversationKey: string, taskId: string, inbound: { readonly providerEventId: string; readonly occurredAt: string }, windowMs: number): Promise<ConversationRating | null>;
  /**
   * (ADR-069 D2) Records a session transcript against the conversation's task (its open binding, else its newest one;
   * null when none). Idempotent by (channel, eventId): returns 1 when recorded, 0 for a re-delivery.
   */
  recordTranscript(channel: string, conversationKey: string, transcript: SessionTranscriptEvent): Promise<number>;
  attention(): Promise<ProductionAttention>;
  metrics(): Promise<ProductionMetrics>;
}

/** (Profile migration) Where the open conversations of a channel move: a profile and the agent version it runs. */
export interface ConversationMigration {
  readonly channel: string;
  readonly to: { readonly profile: string; readonly profileFingerprint: string; readonly agentId: string; readonly agentVersion: number };
  readonly actorRef: string;
  readonly note: string;
  readonly correlationId: string;
  readonly preview: boolean;
}

export interface ConversationMigrationResult {
  readonly bindingId: string;
  readonly taskId: string | null;
  readonly fromProfile: string;
  readonly fromAgentVersion: number | null;
  readonly outcome: 'migrated' | 'would_migrate' | 'skipped';
  /** Why it was skipped: no_task, other_agent, task_ended, run_in_flight, effect_in_flight, approval_pending. */
  readonly reason: string | null;
}
