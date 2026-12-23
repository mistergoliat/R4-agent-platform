import { createHash, randomUUID } from 'node:crypto';
import { PlatformError, RUN_FAILURE_HANDOFF_REASONS, sha256Hex } from '@r4/contracts';
import {
  CONTACT_TURN_INPUT_SOURCE,
  conversationLockKey,
  replyButtonsProblem,
  statusAfterEvidence,
  statusAfterOperatorResolution,
  type AutonomyControlChange,
  type AutonomyControlRecord,
  type AutonomyControlsState,
  type ClaimOutboundCommand,
  type ContactFeedbackEvent,
  type ConversationRating,
  type ReplyButton,
  type SessionTranscriptEvent,
  type VerifiedAccount,
  type VerifiedAccountEvent,
  type ConversationBindingRecord,
  type ConversationMigration,
  type ConversationMigrationResult,
  type ConversationSummary,
  type IdleConversation,
  type DeliveryAttemptRecord,
  type DeliveryEventRecord,
  type DispatchClaim,
  type DispatchToken,
  type InboundEventRecord,
  type InboundSettlement,
  type InspectedInbound,
  type InspectionDecision,
  type NewConversationBinding,
  type NewInboundEvent,
  type NewOperatorOutbound,
  type NewPlatformNotice,
  type OutboundRecord,
  type OutboundStatus,
  type ProductionAttention,
  type ProductionMetrics,
  type ChannelAccounts,
  type ProductionStore,
  type ProviderStatusEvent,
  type SubmissionDisposition,
  type SubmissionResult,
  type TaskStateFacts,
  type ContactTurnState,
  type ThreadEntry,
} from '@r4/live-ops';
import { query, withTransaction, type Pool, type PoolClient } from './pool.js';
import { iso, type Row } from './rows.js';

type Db = Pool | PoolClient;

/**
 * (ADR-077 T4) A response `s` is held from delivery when the newest input its context saw opened a contact turn: the
 * contact gate's sweep delivers it, checked, or the source's own text (ContactSweep). Once the contact writes again,
 * the next response sees that input and is delivered as usual.
 */
const HELD_RESPONSE = `exists (
  select 1 from task_inputs hi join context_snapshot_items hs on hs.snapshot_id = s.context_snapshot_id and hs.item_id = 'memory:' || hi.memory_entry_id::text
   where hi.task_id = s.task_id and hi.source_ref = '${CONTACT_TURN_INPUT_SOURCE}'
     and not exists (select 1 from task_inputs hj join context_snapshot_items hk on hk.snapshot_id = s.context_snapshot_id and hk.item_id = 'memory:' || hj.memory_entry_id::text
                      where hj.task_id = s.task_id and (hj.received_at, hj.input_id) > (hi.received_at, hi.input_id)))`;
/** (ADR-077 T4) Likewise for a human request `h` opened while the task's newest input was a contact turn's: its notice is held. */
const HELD_REQUEST = `exists (
  select 1 from task_inputs hi where hi.task_id = h.task_id and hi.source_ref = '${CONTACT_TURN_INPUT_SOURCE}' and hi.received_at <= h.created_at
     and not exists (select 1 from task_inputs hj where hj.task_id = h.task_id and hj.received_at <= h.created_at and (hj.received_at, hj.input_id) > (hi.received_at, hi.input_id)))`;

const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

function controlFromRow(r: Row): AutonomyControlRecord {
  return { scope: r.scope as string, autonomyEnabled: r.autonomy_enabled as boolean, reason: r.reason as string, changedBy: r.changed_by as string, changedAt: iso(r.changed_at), version: r.version as number };
}

function inboundFromRow(r: Row): InboundEventRecord {
  return {
    inboundId: r.inbound_id as string, channel: r.channel as string, providerEventId: r.provider_event_id as string, status: r.status as InboundEventRecord['status'],
    contentKind: r.content_kind as string, contentType: (r.content_type as string | null) ?? null, content: (r.content as string | null) ?? null, contentSha256: (r.content_sha256 as string | null) ?? null,
    conversationKey: (r.conversation_key as string | null) ?? null, accountRef: (r.account_ref as string | null) ?? null, conversationRef: (r.conversation_ref as string | null) ?? null,
    bindingId: (r.binding_id as string | null) ?? null, taskId: (r.task_id as string | null) ?? null, inputId: (r.input_id as string | null) ?? null,
    disposition: (r.disposition as string | null) ?? null, failureCode: (r.failure_code as string | null) ?? null, occurredAt: isoOrNull(r.occurred_at),
    receivedAt: iso(r.received_at), settledAt: isoOrNull(r.settled_at), correlationId: r.correlation_id as string,
    inputContext: (r.input_context as InboundEventRecord['inputContext']) ?? null,
  };
}

function bindingFromRow(r: Row): ConversationBindingRecord {
  return {
    bindingId: r.binding_id as string, channel: r.channel as string, conversationKey: r.conversation_key as string, accountRef: r.account_ref as string, recipientRef: r.recipient_ref as string,
    taskId: (r.task_id as string | null) ?? null, status: r.status as 'open' | 'closed', autonomy: r.autonomy as 'autonomous' | 'excluded', eligibilityReason: r.eligibility_reason as string,
    rolloutFingerprint: r.rollout_fingerprint as string, profile: r.profile as string, profileFingerprint: r.profile_fingerprint as string, createdAt: iso(r.created_at),
    lastInboundAt: isoOrNull(r.last_inbound_at), closedAt: isoOrNull(r.closed_at), closedReason: (r.closed_reason as string | null) ?? null,
  };
}

function outboundFromRow(r: Row): OutboundRecord {
  return {
    outboundId: r.outbound_id as string, origin: r.origin as OutboundRecord['origin'], responseStepId: (r.response_step_id as string | null) ?? null, taskId: r.task_id as string,
    runId: (r.run_id as string | null) ?? null, bindingId: r.binding_id as string, channel: r.channel as string, idempotencyKey: r.idempotency_key as string,
    contentSha256: r.content_sha256 as string, status: r.status as OutboundStatus, holdReason: (r.hold_reason as string | null) ?? null, cancelReason: (r.cancel_reason as string | null) ?? null,
    duplicateOf: (r.duplicate_of as string | null) ?? null, providerMessageId: (r.provider_message_id as string | null) ?? null, attempts: r.attempts as number,
    nextAttemptAt: isoOrNull(r.next_attempt_at), leaseOwner: (r.lease_owner as string | null) ?? null, leaseGeneration: r.lease_generation as number, leaseExpiresAt: isoOrNull(r.lease_expires_at),
    errorClass: (r.error_class as string | null) ?? null, errorCode: (r.error_code as string | null) ?? null, humanRequestId: (r.human_request_id as string | null) ?? null, noticeKey: (r.notice_key as string | null) ?? null,
    humanRef: (r.human_ref as string | null) ?? null, authorName: (r.author_name as string | null) ?? null, resolvedBy: (r.resolved_by as string | null) ?? null,
    profile: r.profile as string, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), dispatchedAt: isoOrNull(r.dispatched_at), acceptedAt: isoOrNull(r.accepted_at),
    deliveredAt: isoOrNull(r.delivered_at), readAt: isoOrNull(r.read_at), failedAt: isoOrNull(r.failed_at), correlationId: r.correlation_id as string,
  };
}

function attemptFromRow(r: Row): DeliveryAttemptRecord {
  return {
    outboundId: r.outbound_id as string, attempt: r.attempt as number, leaseGeneration: r.lease_generation as number, owner: r.owner as string, startedAt: iso(r.started_at),
    finishedAt: isoOrNull(r.finished_at), outcome: (r.outcome as string | null) ?? null, providerMessageId: (r.provider_message_id as string | null) ?? null,
    httpStatus: (r.http_status as number | null) ?? null, errorClass: (r.error_class as string | null) ?? null, errorCode: (r.error_code as string | null) ?? null, latencyMs: (r.latency_ms as number | null) ?? null,
  };
}

function eventFromRow(r: Row): DeliveryEventRecord {
  return {
    eventId: r.event_id as string, channel: r.channel as string, eventKey: r.event_key as string, outboundId: (r.outbound_id as string | null) ?? null, providerMessageId: r.provider_message_id as string,
    status: r.status as string, occurredAt: iso(r.occurred_at), receivedAt: iso(r.received_at), effect: r.effect as string, fromStatus: (r.from_status as string | null) ?? null,
    toStatus: (r.to_status as string | null) ?? null, errorCode: (r.error_code as string | null) ?? null,
  };
}

function controlsState(rows: readonly Row[]): AutonomyControlsState {
  const global = rows.find((r) => r.scope === 'global');
  const channels: Record<string, boolean> = {};
  for (const r of rows) if (typeof r.scope === 'string' && r.scope.startsWith('channel:')) channels[r.scope.slice('channel:'.length)] = r.autonomy_enabled as boolean;
  // A missing global row reads as DISABLED (fail closed).
  return { globalEnabled: global?.autonomy_enabled === true, channels, version: rows.map((r) => `${r.scope as string}:${String(r.version)}`).sort().join(',') || 'none' };
}

const STATUS_TIMESTAMP: Partial<Record<OutboundStatus, string>> = { accepted: 'accepted_at', delivered: 'delivered_at', read: 'read_at', failed: 'failed_at' };

/**
 * PostgreSQL implementation of the R4-I ProductionStore (tables of 0007).
 * Every invariant that concurrency could break lives in the database:
 * unique provider event identity (inbound dedupe), one open binding per
 * conversation, one outbound per accepted response, claims with
 * `FOR UPDATE SKIP LOCKED` + fencing generation, row locks around status
 * evidence. No in-memory check is ever the authority.
 */
export class PostgresProductionStore implements ProductionStore {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  // ---------------------------------------------------------------------------
  // Autonomy controls
  // ---------------------------------------------------------------------------

  async readControls() {
    const rows = (await query<Row>(this.#pool, 'select * from autonomy_controls order by scope')).rows;
    return { state: controlsState(rows), records: rows.map(controlFromRow) };
  }

  setControl(change: AutonomyControlChange): Promise<AutonomyControlRecord> {
    return withTransaction(this.#pool, async (c) => {
      const current = (await c.query<Row>('select * from autonomy_controls where scope = $1 for update', [change.scope])).rows[0];
      const version = current ? (current.version as number) + 1 : 1;
      const row = current
        ? (await c.query<Row>('update autonomy_controls set autonomy_enabled = $2, reason = $3, changed_by = $4, changed_at = clock_timestamp(), version = $5 where scope = $1 returning *', [change.scope, change.autonomyEnabled, change.reason, change.changedBy, version])).rows[0]!
        : (await c.query<Row>('insert into autonomy_controls (scope, autonomy_enabled, reason, changed_by, changed_at, version) values ($1, $2, $3, $4, clock_timestamp(), 1) returning *', [change.scope, change.autonomyEnabled, change.reason, change.changedBy])).rows[0]!;
      await c.query('insert into autonomy_control_events (scope, autonomy_enabled, reason, changed_by, version, correlation_id) values ($1, $2, $3, $4, $5, $6)', [change.scope, change.autonomyEnabled, change.reason, change.changedBy, version, change.correlationId]);
      return controlFromRow(row);
    });
  }

  // ---------------------------------------------------------------------------
  // Inbound
  // ---------------------------------------------------------------------------

  async recordInbound(e: NewInboundEvent): Promise<{ record: InboundEventRecord; created: boolean }> {
    // One statement: a concurrent or repeated delivery of the same provider event only increments the counter.
    const r = (await query<Row>(
      this.#pool,
      `insert into inbound_events (inbound_id, channel, provider_event_id, status, content_kind, content_type, content, content_sha256, conversation_key, account_ref, conversation_ref, occurred_at, failure_code, settled_at, correlation_id, input_context)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, case when $4 = 'received' then null else clock_timestamp() end, $14, $15)
       on conflict (channel, provider_event_id) do update set duplicate_deliveries = inbound_events.duplicate_deliveries + 1
       returning *, (xmax = 0) as inserted`,
      [e.inboundId, e.channel, e.providerEventId, e.status, e.contentKind, e.contentType, e.content, e.contentSha256, e.conversationKey, e.accountRef, e.conversationRef, e.occurredAt, e.failureCode, e.correlationId, e.inputContext ? JSON.stringify(e.inputContext) : null],
    )).rows[0]!;
    return { record: inboundFromRow(r), created: r.inserted === true };
  }

  recordInboundInspected(e: NewInboundEvent, inspected: InspectedInbound): Promise<{ record: InboundEventRecord; created: boolean }> {
    const { conversationKey, accountRef, conversationRef, occurredAt, content } = e;
    if (conversationKey === null || accountRef === null || conversationRef === null || occurredAt === null || content === null) {
      return Promise.reject(new PlatformError('validation', 'incomplete_inbound_record', 'an inspected inbound needs its conversation, time and content'));
    }
    return withTransaction(this.#pool, async (c) => {
      // R4-I.1: serialized per conversation BEFORE the duplicate check, so a re-delivery is never inspected.
      await c.query('select pg_advisory_xact_lock($1::bigint)', [conversationLockKey(e.channel, conversationKey)]);
      const duplicate = (await c.query<Row>(
        'update inbound_events set duplicate_deliveries = duplicate_deliveries + 1 where channel = $1 and provider_event_id = $2 returning *',
        [e.channel, e.providerEventId],
      )).rows[0];
      if (duplicate) return { record: inboundFromRow(duplicate), created: false };
      const binding = (await c.query<Row>(`select * from channel_conversation_bindings where channel = $1 and conversation_key = $2 and status = 'open'`, [e.channel, conversationKey])).rows[0];
      const taskId = (binding?.task_id as string | null | undefined) ?? null;
      const state = taskId ? await taskStateOf(c, taskId) : null;
      const now = iso((await c.query<Row>('select clock_timestamp() as now')).rows[0]!.now);
      let decision: InspectionDecision = { kind: 'pass' };
      if (inspected.inspectable) {
        // A throw aborts the transaction: nothing is persisted and the provider re-delivers (ADR-040 inv. 5).
        decision = await inspected.inspector.inspect({ kind: 'text', text: content }, {
          channel: e.channel, accountRef, conversationRef, senderRef: inspected.senderRef, direct: inspected.direct, conversationKey,
          providerEventId: e.providerEventId, occurredAt, now,
          binding: binding
            ? {
                bindingId: binding.binding_id as string,
                recipientRef: binding.recipient_ref as string,
                taskId,
                taskAcceptsInput: state !== null && !state.terminalIntent && !['completed', 'cancelled', 'failed'].includes(state.status),
                humanOwned: state?.humanOwned ?? false,
              }
            : null,
        }, c);
      }
      // The decided text is the only one persisted and hashed.
      const text = decision.kind === 'replace' ? decision.text : content;
      const r = (await c.query<Row>(
        `insert into inbound_events (inbound_id, channel, provider_event_id, status, content_kind, content_type, content, content_sha256, conversation_key, account_ref, conversation_ref, occurred_at, failure_code, settled_at, correlation_id, input_context)
         values ($1, $2, $3, 'received', $4, $5, $6, $7, $8, $9, $10, $11, null, null, $12, $13) returning *`,
        [e.inboundId, e.channel, e.providerEventId, e.contentKind, e.contentType, text, sha256Hex(text), conversationKey, accountRef, conversationRef, occurredAt, e.correlationId, e.inputContext ? JSON.stringify(e.inputContext) : null],
      )).rows[0]!;
      return { record: inboundFromRow(r), created: true };
    });
  }

  async settleInbound(inboundId: string, s: InboundSettlement): Promise<void> {
    // Settled: the canonical text and the address are no longer kept here (the task input and the binding hold them).
    await query(
      this.#pool,
      `update inbound_events set status = $2, binding_id = coalesce($3, binding_id), task_id = coalesce($4, task_id), input_id = coalesce($5, input_id),
              disposition = $6, failure_code = $7, settled_at = clock_timestamp(), content = null, conversation_ref = null, input_context = null
        where inbound_id = $1 and status = 'received'`,
      [inboundId, s.status, s.bindingId ?? null, s.taskId ?? null, s.inputId ?? null, s.disposition ?? null, s.failureCode ?? null],
    );
  }

  async reactionTarget(channel: string, providerMessageId: string): Promise<{ taskId: string; text: string | null; latest: boolean; stepId: string } | null> {
    const r = await query<Row>(
      this.#pool,
      // Only an AGENT message is a reaction target (a notice, a document or an operator message is not). "Latest" is
      // measured on recorded respond steps, the order the thread is judged in: a reply recorded but not yet materialized
      // already makes the reacted-to message an earlier one.
      `select o.task_id, s.step_id, s.decision ->> 'content' as text,
              not exists (select 1 from agent_run_steps l where l.task_id = s.task_id and l.decision_type = 'respond' and l.outcome = 'recorded' and l.created_at > s.created_at) as latest
         from outbound_messages o join agent_run_steps s on s.step_id = o.response_step_id
        where o.channel = $1 and o.provider_message_id = $2 and o.origin = 'agent'`,
      [channel, providerMessageId],
    );
    const row = r.rows[0];
    return row ? { taskId: row.task_id as string, text: (row.text as string | null) ?? null, latest: row.latest === true, stepId: row.step_id as string } : null;
  }

  async inboundEvent(inboundId: string): Promise<InboundEventRecord | null> {
    const r = await query<Row>(this.#pool, 'select * from inbound_events where inbound_id = $1', [inboundId]);
    return r.rows[0] ? inboundFromRow(r.rows[0]) : null;
  }

  async recordInboundPerception(inboundId: string, text: string): Promise<void> {
    await query(this.#pool, `update inbound_events set content = $2, content_sha256 = $3 where inbound_id = $1 and status = 'received' and content_kind in ('media', 'unsupported')`, [inboundId, text, sha256Hex(text)]);
  }

  async unsettledInbound(olderThanMs: number, limit: number, channels: readonly string[], accounts: ChannelAccounts = {}): Promise<InboundEventRecord[]> {
    const r = await query<Row>(this.#pool, `select * from inbound_events where status = 'received' and channel = any($3::text[]) and received_at <= clock_timestamp() - $1::int * interval '1 millisecond'
        and (account_ref is null or not ($4::jsonb ? channel) or ($4::jsonb -> channel) ? account_ref) order by received_at limit $2`, [olderThanMs, limit, [...channels], JSON.stringify(accounts)]);
    return r.rows.map(inboundFromRow);
  }

  // ---------------------------------------------------------------------------
  // Conversation bindings
  // ---------------------------------------------------------------------------

  async findOpenBinding(channel: string, conversationKey: string): Promise<ConversationBindingRecord | null> {
    const r = await query<Row>(this.#pool, `select * from channel_conversation_bindings where channel = $1 and conversation_key = $2 and status = 'open'`, [channel, conversationKey]);
    return r.rows[0] ? bindingFromRow(r.rows[0]) : null;
  }

  async openBinding(b: NewConversationBinding): Promise<ConversationBindingRecord> {
    const inserted = await query<Row>(
      this.#pool,
      `insert into channel_conversation_bindings (binding_id, channel, conversation_key, account_ref, recipient_ref, status, autonomy, eligibility_reason, rollout_fingerprint, profile, profile_fingerprint)
       values ($1, $2, $3, $4, $5, 'open', $6, $7, $8, $9, $10)
       on conflict (channel, conversation_key) where status = 'open' do nothing returning *`,
      [b.bindingId, b.channel, b.conversationKey, b.accountRef, b.recipientRef, b.autonomy, b.eligibilityReason, b.rolloutFingerprint, b.profile, b.profileFingerprint],
    );
    if (inserted.rows[0]) return bindingFromRow(inserted.rows[0]);
    const winner = await this.findOpenBinding(b.channel, b.conversationKey);
    if (!winner) throw new PlatformError('conflict', 'binding_race_unresolved', 'a concurrent binding was created and closed; retry');
    return winner;
  }

  async attachTask(bindingId: string, taskId: string): Promise<ConversationBindingRecord> {
    const r = await query<Row>(this.#pool, 'update channel_conversation_bindings set task_id = $2 where binding_id = $1 and (task_id is null or task_id = $2) returning *', [bindingId, taskId]);
    if (!r.rows[0]) throw new PlatformError('conflict', 'binding_task_mismatch', 'the binding already serves another task');
    return bindingFromRow(r.rows[0]);
  }

  async closeBinding(bindingId: string, reason: string): Promise<boolean> {
    const r = await query(this.#pool, `update channel_conversation_bindings set status = 'closed', closed_at = clock_timestamp(), closed_reason = $2 where binding_id = $1 and status = 'open'`, [bindingId, reason]);
    return (r.rowCount ?? 0) > 0;
  }

  async touchBinding(bindingId: string, at: string): Promise<void> {
    await query(this.#pool, 'update channel_conversation_bindings set last_inbound_at = greatest(coalesce(last_inbound_at, $2::timestamptz), $2::timestamptz) where binding_id = $1', [bindingId, at]);
  }

  async bindingByTask(taskId: string): Promise<ConversationBindingRecord | null> {
    const r = await query<Row>(this.#pool, 'select * from channel_conversation_bindings where task_id = $1', [taskId]);
    return r.rows[0] ? bindingFromRow(r.rows[0]) : null;
  }

  async idleConversations(command: { readonly channel: string; readonly idleForMs: number; readonly limit: number }): Promise<IdleConversation[]> {
    // Time is the temporal clock, the clock of task_inputs.received_at (and of the Temporal Runtime's own check).
    const r = await query<Row>(
      this.#pool,
      `select b.binding_id, b.channel, b.task_id, t.status
         from channel_conversation_bindings b join agent_tasks t on t.task_id = b.task_id
        where b.status = 'open' and b.channel = $3 and (
              (t.status = 'cancelled' and t.status_reason = 'idle_timeout')
           or (t.status = 'waiting'
               and exists (select 1 from task_waits w where w.task_id = t.task_id and w.status = 'waiting' and w.kind = 'WAIT_FOR_INPUT')
               and coalesce((select max(i.received_at) from task_inputs i where i.task_id = t.task_id), b.created_at) <= r4_now() - $1::double precision * interval '1 millisecond'
               and not exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.status in ('pending', 'dispatching', 'unknown'))
               and not exists (select 1 from human_requests h where h.task_id = t.task_id and h.status in ('requested', 'active'))
               and not exists (select 1 from action_executions e where e.task_id = t.task_id and e.status not in ('succeeded', 'rejected', 'failed'))
               and not exists (select 1 from task_terminal_intents ti where ti.task_id = t.task_id)
               -- An approval outcome still to carry out: TemporalPersistence.pendingApprovalProposal, as an existence test.
               and not exists (
                 select 1 from human_requests h left join action_executions e on e.proposal_id = h.proposal_id
                  where h.task_id = t.task_id and h.kind = 'approval' and (
                        (h.status = 'approved' and (
                           e.status in ('prepared', 'executing') or
                           (e.execution_id is null and not exists (
                              select 1 from policy_decisions d where d.proposal_id = h.proposal_id and d.decision_id <> (h.payload->>'policyDecisionId')::uuid))))
                     or (h.status in ('rejected', 'expired', 'cancelled') and not exists (
                           select 1 from observations ob where ob.approval_request_id = h.request_id))))
               -- A message received but not ingested yet (e.g. an image being perceived) is activity.
               and not exists (select 1 from inbound_events ie where ie.channel = b.channel and ie.conversation_key = b.conversation_key and ie.status = 'received')))
        order by b.created_at, b.binding_id limit $2`,
      [command.idleForMs, command.limit, command.channel],
    );
    return r.rows.map((row) => ({ bindingId: row.binding_id as string, channel: row.channel as string, taskId: row.task_id as string, taskStatus: row.status as string }));
  }

  async taskState(taskId: string): Promise<TaskStateFacts | null> {
    return taskStateOf(this.#pool, taskId);
  }

  async taskByCreationKey(idempotencyKey: string): Promise<string | null> {
    const r = await query<Row>(this.#pool, 'select task_id from agent_tasks where idempotency_key = $1', [idempotencyKey]);
    return r.rows.length === 1 ? (r.rows[0]!.task_id as string) : null;
  }

  // ---------------------------------------------------------------------------
  // Outbound — creation
  // ---------------------------------------------------------------------------

  async materializeResponses(command: { limit: number }): Promise<OutboundRecord[]> {
    const steps = (await query<Row>(
      this.#pool,
      `select s.step_id, s.run_id, s.task_id, s.context_snapshot_id, s.decision->>'content' as content, b.binding_id, b.channel, b.profile, t.correlation_id
         from channel_conversation_bindings b
         join agent_run_steps s on s.task_id = b.task_id and s.decision_type = 'respond' and s.outcome = 'recorded'
         join agent_tasks t on t.task_id = s.task_id
        where not exists (select 1 from outbound_messages o where o.response_step_id = s.step_id)
          and not ${HELD_RESPONSE}
        order by s.created_at, s.step_id limit $1`,
      [command.limit],
    )).rows;
    const created: OutboundRecord[] = [];
    for (const s of steps) {
      const content = typeof s.content === 'string' ? s.content : '';
      const sha = sha256Hex(content);
      const row = await withTransaction(this.#pool, async (c) => {
        // Serialize materialization with task input writes and sibling responses.
        // This keeps both the causal frontier and the duplicate check stable.
        await c.query('select task_id from agent_tasks where task_id = $1 for update', [s.task_id]);
        // Text equality is only a secondary check: the existing live response
        // must represent the same latest inbound input, and this snapshot must
        // have evaluated every input currently durable for the task.
        const live = (await c.query<Row>(
          `with response_frontier as (
             select i.input_id
               from task_inputs i
              where i.task_id = $1
                and exists (
                  select 1 from context_snapshot_items current_item
                   where current_item.snapshot_id = $3
                     and current_item.item_id = 'memory:' || i.memory_entry_id::text)
              order by i.received_at desc, i.input_id desc
              limit 1
           )
           select o.outbound_id
             from outbound_messages o
             join agent_run_steps previous_step
               on previous_step.step_id = o.response_step_id and previous_step.task_id = o.task_id
             cross join response_frontier frontier
            where o.task_id = $1 and o.origin = 'agent' and o.content_sha256 = $2
              and o.status <> 'cancelled'
              and (o.status <> 'failed' or o.provider_message_id is not null)
              and exists (
                select 1 from task_inputs previous_input
                 join context_snapshot_items previous_item
                   on previous_item.snapshot_id = previous_step.context_snapshot_id
                  and previous_item.item_id = 'memory:' || previous_input.memory_entry_id::text
                where previous_input.task_id = $1 and previous_input.input_id = frontier.input_id)
              and not exists (
                select 1 from task_inputs unseen_input
                 where unseen_input.task_id = $1
                   and not exists (
                     select 1 from context_snapshot_items current_item
                      where current_item.snapshot_id = $3
                        and current_item.item_id = 'memory:' || unseen_input.memory_entry_id::text))
            order by o.created_at, o.outbound_id limit 1`,
          [s.task_id, sha, s.context_snapshot_id],
        )).rows[0];
        const outboundId = randomUUID();
        const r = await c.query<Row>(
          `insert into outbound_messages (outbound_id, origin, response_step_id, task_id, run_id, binding_id, channel, idempotency_key, content_sha256, status, cancel_reason, duplicate_of, profile, correlation_id)
           values ($1, 'agent', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           on conflict (response_step_id) do nothing returning *`,
          [outboundId, s.step_id, s.task_id, s.run_id, s.binding_id, s.channel, `r4-out:${s.step_id as string}`, sha, live ? 'cancelled' : 'pending', live ? 'duplicate_content' : null, live?.outbound_id ?? null, s.profile, s.correlation_id],
        );
        return r.rows[0] ?? null;
      });
      if (row) created.push(outboundFromRow(row));
    }
    return created;
  }

  async materializeRunFailureFallbacks(command: { text: string; channels: readonly string[]; limit: number }): Promise<OutboundRecord[]> {
    const handoffs = (await query<Row>(
      this.#pool,
      `select h.request_id, h.task_id, h.run_id, b.binding_id, b.channel, b.profile, t.correlation_id
         from human_requests h
         join channel_conversation_bindings b on b.task_id = h.task_id
         join agent_tasks t on t.task_id = h.task_id
        where h.kind = 'handoff' and h.status = 'requested'
          and h.payload->>'initiatedBy' = 'platform' and h.payload->>'reason' = any($1::text[])
          and b.channel = any($3::text[]) -- each gateway words only the fallback of its own channels (the text is per channel)
          and not exists (select 1 from outbound_messages o where o.human_request_id = h.request_id)
          and not ${HELD_REQUEST}
        order by h.created_at, h.request_id limit $2`,
      [[...RUN_FAILURE_HANDOFF_REASONS], command.limit, [...command.channels]],
    )).rows;
    return this.#humanRequestOutbounds(handoffs, 'r4-fallback', command.text);
  }

  async materializeHumanRequestNotices(command: { text: string; profiles: readonly string[]; limit: number }): Promise<OutboundRecord[]> {
    if (command.profiles.length === 0) return [];
    const requests = (await query<Row>(
      this.#pool,
      `select h.request_id, h.task_id, h.run_id, b.binding_id, b.channel, b.profile, t.correlation_id
         from human_requests h
         join channel_conversation_bindings b on b.task_id = h.task_id
         join agent_tasks t on t.task_id = h.task_id
        where h.status = 'requested'
          and (h.kind = 'consultation' or (h.kind = 'handoff' and h.payload->>'initiatedBy' = 'agent'))
          -- (ADR-056 D1) A consultation without pause shares its run with the agent's reply: no notice — unless that run
          -- ended without replying after it (model output is untrusted; the turn guard may only observe): then the
          -- contact would wait in silence, so the notice goes out like for a pausing consultation.
          and ((h.payload->>'blocking') is distinct from 'false'
               or (exists (select 1 from agent_runs r where r.run_id = h.run_id and r.status <> 'running')
                   and not exists (select 1 from agent_run_steps s
                                    where s.run_id = h.run_id and s.decision_type = 'respond' and s.outcome = 'recorded' and s.created_at >= h.created_at)))
          and b.profile = any($1::text[])
          and not exists (select 1 from outbound_messages o where o.human_request_id = h.request_id)
          and not ${HELD_REQUEST}
        order by h.created_at, h.request_id limit $2`,
      [[...command.profiles], command.limit],
    )).rows;
    return this.#humanRequestOutbounds(requests, 'r4-human-notice', command.text);
  }

  /** One platform outbound per human request (unique `human_request_id`): the ADR-041 fallback or the F-ADV-2 notice. */
  async #humanRequestOutbounds(requests: readonly Row[], keyPrefix: string, text: string): Promise<OutboundRecord[]> {
    const created: OutboundRecord[] = [];
    for (const h of requests) {
      const row = (await query<Row>(
        this.#pool,
        `insert into outbound_messages (outbound_id, origin, human_request_id, task_id, run_id, binding_id, channel, idempotency_key, content_sha256, body, status, profile, correlation_id)
         values ($1, 'platform', $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11)
         on conflict (human_request_id) do nothing returning *`,
        [randomUUID(), h.request_id, h.task_id, h.run_id, h.binding_id, h.channel, `${keyPrefix}:${h.request_id as string}`, sha256Hex(text), text, h.profile, h.correlation_id],
      )).rows[0];
      if (row) created.push(outboundFromRow(row));
    }
    return created;
  }

  async createPlatformNotice(command: NewPlatformNotice): Promise<{ record: OutboundRecord; replayed: boolean }> {
    const document = command.document;
    if (document) {
      if (createHash('sha256').update(document.bytes).digest('hex') !== document.sha256) throw new PlatformError('validation', 'document_sha256_mismatch', 'the notice document does not match its SHA-256');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(document.filename) || document.contentType !== 'application/pdf' || document.bytes.byteLength < 1 || document.bytes.byteLength > 5_242_880) {
        throw new PlatformError('validation', 'invalid_document', 'the notice document must be one PDF of 1 byte to 5 MiB with a plain file name');
      }
    }
    // (ADR-067 S3) Only the id and the title of each button are kept, in order.
    const buttons = command.replyButtons ? JSON.stringify(command.replyButtons.map((b) => ({ id: b.id, title: b.title }))) : null;
    if (command.replyButtons) {
      const problem = document ? 'a notice with a document carries no reply buttons' : replyButtonsProblem(command.replyButtons);
      if (problem) throw new PlatformError('validation', 'invalid_reply_buttons', problem);
    }
    return withTransaction(this.#pool, async (c) => {
      const binding = (await c.query<Row>('select * from channel_conversation_bindings where task_id = $1', [command.taskId])).rows[0];
      if (!binding) throw new PlatformError('precondition', 'task_not_channel_bound', 'the task is not bound to a channel conversation');
      const textSha = sha256Hex(command.text);
      const inserted = (await c.query<Row>(
        `insert into outbound_messages (outbound_id, origin, notice_key, task_id, binding_id, channel, idempotency_key, content_sha256, body, status, profile, correlation_id, reply_buttons)
         values ($1, 'platform', $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11::jsonb)
         on conflict (task_id, notice_key) where notice_key is not null do nothing returning *`,
        [randomUUID(), command.noticeKey, command.taskId, binding.binding_id, binding.channel, `r4-notice:${sha256Hex(`${command.taskId}|${command.noticeKey}`).slice(0, 40)}`, textSha, command.text, binding.profile, command.correlationId, buttons],
      )).rows[0];
      if (inserted) {
        if (document) {
          await c.query('insert into outbound_documents (outbound_id, content_type, filename, sha256, byte_length, bytes) values ($1, $2, $3, $4, $5, $6)', [inserted.outbound_id, document.contentType, document.filename, document.sha256, document.bytes.byteLength, Buffer.from(document.bytes)]);
        }
        return { record: outboundFromRow(inserted), replayed: false };
      }
      const existing = (await c.query<Row>(`select * from outbound_messages where task_id = $1 and notice_key = $2`, [command.taskId, command.noticeKey])).rows[0]!;
      const existingDocument = (await c.query<Row>('select sha256 from outbound_documents where outbound_id = $1', [existing.outbound_id])).rows[0];
      if (existing.content_sha256 !== textSha || (existingDocument?.sha256 ?? null) !== (document?.sha256 ?? null) || JSON.stringify(existing.reply_buttons ?? null) !== (buttons ?? 'null')) throw new PlatformError('conflict', 'idempotency_key_reused', 'noticeKey was already used for a different notice');
      return { record: outboundFromRow(existing), replayed: true };
    });
  }

  /**
   * (ADR-077 T4, `ContactTurns.state`) The contact turn opened on the task for `sourceRef`, or null. Its replies are the
   * recorded responses whose context saw the turn's input (held by HELD_RESPONSE); a run failure is the platform hold a
   * failed run left after the turn opened, while no person took it.
   */
  async contactTurn(taskId: string, sourceRef: string): Promise<ContactTurnState | null> {
    const row = (await query<Row>(
      this.#pool,
      `select i.received_at, t.status <> 'running' as ended,
              coalesce((select jsonb_agg(jsonb_build_object('stepId', s.step_id, 'text', s.decision->>'content') order by s.created_at, s.step_id)
                          from agent_run_steps s
                         where s.task_id = i.task_id and s.decision_type = 'respond' and s.outcome = 'recorded'
                           and exists (select 1 from context_snapshot_items hs where hs.snapshot_id = s.context_snapshot_id and hs.item_id = 'memory:' || i.memory_entry_id::text)), '[]'::jsonb) as replies,
              (select s.decision->>'reason' from agent_run_steps s
                where s.task_id = i.task_id and s.decision_type = 'wait' and s.created_at >= i.received_at and s.decision->>'reason' is not null
                order by s.created_at desc, s.step_id desc limit 1) as closing,
              exists (select 1 from task_inputs j where j.task_id = i.task_id and (j.received_at, j.input_id) > (i.received_at, i.input_id)) as superseded,
              (select jsonb_build_object('requestId', h.request_id, 'reason', h.payload->>'reason',
                                         'attempt', (select count(*)::int from human_requests a where a.task_id = i.task_id and a.kind = 'handoff' and a.payload->>'initiatedBy' = 'platform'
                                                        and a.payload->>'reason' = any($3::text[]) and a.created_at >= i.received_at))
                 from human_requests h
                where h.task_id = i.task_id and h.kind = 'handoff' and h.status = 'requested' and h.payload->>'initiatedBy' = 'platform'
                  and h.payload->>'reason' = any($3::text[]) and h.created_at >= i.received_at
                order by h.created_at desc limit 1) as failure,
              exists (select 1 from human_requests h
                       where h.task_id = i.task_id and h.kind = 'handoff' and h.status in ('requested', 'active')
                         and not (h.status = 'requested' and h.payload->>'initiatedBy' = 'platform' and h.payload->>'reason' = any($3::text[]) and h.created_at >= i.received_at)) as human_owned
         from task_inputs i join agent_tasks t on t.task_id = i.task_id
        where i.task_id = $1 and i.source_ref = $2 and i.external_key = $4`,
      [taskId, CONTACT_TURN_INPUT_SOURCE, [...RUN_FAILURE_HANDOFF_REASONS], sourceRef],
    )).rows[0];
    if (!row) return null;
    return {
      openedAt: new Date(iso(row.received_at)), ended: row.ended === true, replies: row.replies as { stepId: string; text: string }[], closing: (row.closing as string | null) ?? null, superseded: row.superseded === true,
      humanOwned: row.human_owned === true, failure: (row.failure as ContactTurnState['failure']) ?? null,
    };
  }

  /** (ADR-077 T4, `ContactTurns.deliverReply`) The held response, delivered as `text`: one outbound per response, replayed as is. */
  async deliverHeldResponse(stepId: string, text: string): Promise<string> {
    const inserted = (await query<Row>(
      this.#pool,
      `insert into outbound_messages (outbound_id, origin, response_step_id, task_id, run_id, binding_id, channel, idempotency_key, content_sha256, body, status, profile, correlation_id)
       select $1, 'agent', s.step_id, s.task_id, s.run_id, b.binding_id, b.channel, 'r4-out:' || s.step_id::text, $2, $3, 'pending', b.profile, t.correlation_id
         from agent_run_steps s join channel_conversation_bindings b on b.task_id = s.task_id join agent_tasks t on t.task_id = s.task_id
        where s.step_id = $4 and s.decision_type = 'respond'
       on conflict (response_step_id) do nothing returning outbound_id`,
      [randomUUID(), sha256Hex(text), text, stepId],
    )).rows[0];
    if (inserted) return inserted.outbound_id as string;
    const existing = (await query<Row>(this.#pool, 'select outbound_id from outbound_messages where response_step_id = $1', [stepId])).rows[0];
    if (!existing) throw new PlatformError('not_found', 'response_not_found', 'no channel-bound response with that step');
    return existing.outbound_id as string;
  }

  /** (ADR-077 T4, `ContactTurns.deliverOnFailure`) `text` as the notice of a run-failure handoff (held by HELD_REQUEST); replayed as is. */
  async deliverOnRunFailure(requestId: string, text: string): Promise<string> {
    const requests = (await query<Row>(
      this.#pool,
      `select h.request_id, h.task_id, h.run_id, b.binding_id, b.channel, b.profile, t.correlation_id
         from human_requests h join channel_conversation_bindings b on b.task_id = h.task_id join agent_tasks t on t.task_id = h.task_id
        where h.request_id = $1 and h.kind = 'handoff'`,
      [requestId],
    )).rows;
    const created = await this.#humanRequestOutbounds(requests, 'r4-contact-turn', text);
    const id = created[0]?.outboundId ?? (await query<Row>(this.#pool, 'select outbound_id from outbound_messages where human_request_id = $1', [requestId])).rows[0]?.outbound_id;
    if (!id) throw new PlatformError('not_found', 'handoff_not_found', 'no channel-bound handoff with that request');
    return id as string;
  }

  createOperatorOutbound(command: NewOperatorOutbound): Promise<{ record: OutboundRecord; replayed: boolean }> {
    return withTransaction(this.#pool, async (c) => {
      const binding = (await c.query<Row>('select * from channel_conversation_bindings where task_id = $1', [command.taskId])).rows[0];
      if (!binding) throw new PlatformError('precondition', 'task_not_channel_bound', 'the task is not bound to a channel conversation');
      const sha = sha256Hex(command.text);
      const inserted = (await c.query<Row>(
        `insert into outbound_messages (outbound_id, origin, task_id, binding_id, channel, idempotency_key, content_sha256, body, status, human_ref, author_name, response_key, profile, correlation_id)
         values ($1, 'operator', $2, $3, $4, $5, $6, $7, 'pending', $8, $12, $9, $10, $11)
         on conflict (task_id, response_key) where origin = 'operator' do nothing returning *`,
        [command.outboundId, command.taskId, binding.binding_id, binding.channel, `r4-op:${command.outboundId}`, sha, command.text, command.humanRef, command.responseKey, binding.profile, command.correlationId, command.authorName],
      )).rows[0];
      if (inserted) return { record: outboundFromRow(inserted), replayed: false };
      const existing = (await c.query<Row>(`select * from outbound_messages where task_id = $1 and response_key = $2 and origin = 'operator'`, [command.taskId, command.responseKey])).rows[0]!;
      if (existing.content_sha256 !== sha || existing.human_ref !== command.humanRef) throw new PlatformError('conflict', 'idempotency_key_reused', 'responseKey was already used for a different message');
      return { record: outboundFromRow(existing), replayed: true };
    });
  }

  // ---------------------------------------------------------------------------
  // Outbound — dispatch
  // ---------------------------------------------------------------------------

  claimNextOutbound(command: ClaimOutboundCommand): Promise<DispatchClaim | null> {
    return withTransaction(this.#pool, async (c) => {
      // Only this dispatcher's channels and accounts: another gateway sharing the database sends the rest (never rejected here).
      const row = (await c.query<Row>(
        `select m.* from outbound_messages m where m.status = 'pending' and m.channel = any($1::text[])
          and (m.next_attempt_at is null or m.next_attempt_at <= clock_timestamp())
          and (not ($2::jsonb ? m.channel) or exists (
            select 1 from channel_conversation_bindings b where b.binding_id = m.binding_id and ($2::jsonb -> m.channel) ? b.account_ref))
          order by m.created_at, m.outbound_id limit 1 for update of m skip locked`,
        [command.channels, JSON.stringify(command.accounts ?? {})],
      )).rows[0];
      if (!row) return null;
      const outbound = outboundFromRow(row);
      // Inputs and handoffs lock the Task before they commit. Share that lock
      // so the delivery decision and the pending → dispatching transition see
      // one stable ownership and inbound frontier.
      await c.query('select task_id from agent_tasks where task_id = $1 for update', [outbound.taskId]);
      const now = iso((await c.query<{ now: Date }>('select clock_timestamp() as now')).rows[0]!.now);
      const bindingRow = (await c.query<Row>('select * from channel_conversation_bindings where binding_id = $1', [outbound.bindingId])).rows[0]!;
      const binding = bindingFromRow(bindingRow);
      // (ADR-070 D2) An anonymized conversation's address is a hash: nothing is ever sent to it.
      if (bindingRow.redacted_at !== null) {
        const cancelled = (await c.query<Row>(
          `update outbound_messages set status = 'cancelled', cancel_reason = 'conversation_closed', hold_reason = null, next_attempt_at = null, updated_at = clock_timestamp() where outbound_id = $1 returning *`,
          [outbound.outboundId],
        )).rows[0]!;
        return { kind: 'cancelled', outbound: outboundFromRow(cancelled), reason: 'conversation_closed' };
      }
      const task = (await taskStateOf(c, outbound.taskId))!;
      const controls = controlsState((await c.query<Row>('select * from autonomy_controls')).rows);
      let supersededByNewerInput = false;
      let text: string;
      if (outbound.origin === 'agent') {
        const step = (await c.query<Row>('select context_snapshot_id, decision->>\'content\' as content from agent_run_steps where step_id = $1', [outbound.responseStepId])).rows[0]!;
        // (ADR-077 T4) A held response is delivered as the contact gate released it (its body); every other as recorded.
        text = row.body === null ? String(step.content) : (row.body as string);
        // Causal staleness: a contact input exists that the context which produced this response never evaluated.
        if (step.context_snapshot_id) {
          supersededByNewerInput = (await c.query(
            `select 1 from task_inputs i where i.task_id = $1 and not exists (
               select 1 from context_snapshot_items ci where ci.snapshot_id = $2 and ci.item_id = 'memory:' || i.memory_entry_id::text) limit 1`,
            [outbound.taskId, step.context_snapshot_id],
          )).rowCount !== 0;
        }
      } else {
        text = String(row.body);
      }
      // ADR-041: a platform fallback is sent only while the handoff it announces is still unanswered.
      // (R-4) A platform notice announces no handoff: it follows the agent-output gates instead.
      const notice = outbound.origin === 'platform' && outbound.noticeKey !== null;
      const handoffPending = outbound.origin === 'platform' && !notice
        ? (await c.query(`select 1 from human_requests where request_id = $1 and status = 'requested'`, [outbound.humanRequestId])).rowCount !== 0
        : undefined;
      const windowMs = command.customerWindowMs(outbound.channel);
      const windowOpen = windowMs === null ? null : binding.lastInboundAt !== null && Date.parse(now) - Date.parse(binding.lastInboundAt) < windowMs;
      const decision = command.decide({
        origin: outbound.origin,
        channel: outbound.channel,
        createdAt: outbound.createdAt,
        now,
        controls,
        binding: { status: binding.status, autonomous: binding.autonomy === 'autonomous', deniedNow: command.deniedNow(binding.conversationKey) },
        task: { status: task.status, humanOwned: task.humanOwned },
        supersededByNewerInput,
        windowOpen,
        ...(handoffPending === undefined ? {} : { handoffPending }),
        ...(notice ? { notice } : {}),
      });
      if (decision.kind === 'hold') {
        const held = (await c.query<Row>(
          `update outbound_messages set hold_reason = $2, next_attempt_at = clock_timestamp() + $3::int * interval '1 millisecond', updated_at = clock_timestamp() where outbound_id = $1 returning *`,
          [outbound.outboundId, decision.reason, command.holdRecheckMs],
        )).rows[0]!;
        return { kind: 'held', outbound: outboundFromRow(held), reason: decision.reason };
      }
      if (decision.kind === 'cancel') {
        const cancelled = (await c.query<Row>(
          `update outbound_messages set status = 'cancelled', cancel_reason = $2, hold_reason = null, next_attempt_at = null, updated_at = clock_timestamp() where outbound_id = $1 returning *`,
          [outbound.outboundId, decision.reason],
        )).rows[0]!;
        return { kind: 'cancelled', outbound: outboundFromRow(cancelled), reason: decision.reason };
      }
      const staged = (await c.query<Row>('select content_type, filename, sha256, bytes from outbound_documents where outbound_id = $1', [outbound.outboundId])).rows[0];
      if (staged && staged.bytes === null) {
        // Never submit the caption without its document.
        const cancelled = (await c.query<Row>(
          `update outbound_messages set status = 'cancelled', cancel_reason = 'document_unavailable', hold_reason = null, next_attempt_at = null, updated_at = clock_timestamp() where outbound_id = $1 returning *`,
          [outbound.outboundId],
        )).rows[0]!;
        return { kind: 'cancelled', outbound: outboundFromRow(cancelled), reason: 'document_unavailable' };
      }
      const document = staged ? { contentType: 'application/pdf' as const, filename: String(staged.filename), sha256: String(staged.sha256), bytes: new Uint8Array(staged.bytes as Buffer) } : null;
      const claimed = (await c.query<Row>(
        `update outbound_messages set status = 'dispatching', attempts = attempts + 1, lease_generation = lease_generation + 1, lease_owner = $2,
                lease_expires_at = clock_timestamp() + $3::int * interval '1 millisecond', hold_reason = null, next_attempt_at = null,
                dispatched_at = coalesce(dispatched_at, clock_timestamp()), updated_at = clock_timestamp()
          where outbound_id = $1 returning *`,
        [outbound.outboundId, command.owner, command.leaseMs],
      )).rows[0]!;
      // The attempt exists BEFORE the provider call: an attempt without outcome means "the process died during the call".
      await c.query('insert into outbound_delivery_attempts (outbound_id, attempt, lease_generation, owner) values ($1, $2, $3, $4)', [outbound.outboundId, claimed.attempts, claimed.lease_generation, command.owner]);
      const record = outboundFromRow(claimed);
      return {
        kind: 'dispatch', outbound: record, accountRef: binding.accountRef, recipientRef: binding.recipientRef, text, document,
        replyButtons: Array.isArray(row.reply_buttons) ? (row.reply_buttons as ReplyButton[]) : null,
        token: { outboundId: record.outboundId, owner: command.owner, generation: record.leaseGeneration, attempt: record.attempts },
      };
    });
  }

  recordSubmission(token: DispatchToken, result: SubmissionResult, disposition: SubmissionDisposition): Promise<{ applied: boolean; outbound: OutboundRecord }> {
    return withTransaction(this.#pool, async (c) => {
      const row = (await c.query<Row>('select * from outbound_messages where outbound_id = $1 for update', [token.outboundId])).rows[0];
      if (!row) throw new PlatformError('not_found', 'outbound_not_found', 'outbound message not found');
      await c.query(
        `update outbound_delivery_attempts set finished_at = clock_timestamp(), outcome = $3, provider_message_id = $4, http_status = $5, error_class = $6, error_code = $7, latency_ms = $8
          where outbound_id = $1 and attempt = $2 and finished_at is null`,
        [token.outboundId, token.attempt, result.outcome, result.providerMessageId, result.httpStatus, result.errorClass, result.errorCode, Math.round(result.latencyMs)],
      );
      const fenced = row.status === 'dispatching' && row.lease_owner === token.owner && row.lease_generation === token.generation;
      if (!fenced) {
        // The lease was lost (e.g. the sweep declared it unknown). A late acceptance is still EVIDENCE: unknown → accepted.
        if (result.outcome === 'accepted' && result.providerMessageId && row.status === 'unknown') {
          const updated = (await c.query<Row>(
            `update outbound_messages set status = 'accepted', provider_message_id = $2, accepted_at = coalesce(accepted_at, clock_timestamp()), updated_at = clock_timestamp() where outbound_id = $1 returning *`,
            [token.outboundId, result.providerMessageId],
          )).rows[0]!;
          await this.#matchPendingEvidence(c, updated.channel as string, result.providerMessageId);
          return { applied: false, outbound: outboundFromRow((await c.query<Row>('select * from outbound_messages where outbound_id = $1', [token.outboundId])).rows[0]!) };
        }
        return { applied: false, outbound: outboundFromRow(row) };
      }
      const set = (status: OutboundStatus, extra: string, params: unknown[]) =>
        c.query<Row>(
          `update outbound_messages set status = '${status}', lease_owner = null, lease_expires_at = null, error_class = $2, error_code = $3, updated_at = clock_timestamp()${extra} where outbound_id = $1 returning *`,
          [token.outboundId, result.errorClass, result.errorCode, ...params],
        );
      let updated: Row;
      switch (disposition.status) {
        case 'accepted':
          updated = (await set('accepted', ', provider_message_id = $4, accepted_at = coalesce(accepted_at, clock_timestamp())', [result.providerMessageId])).rows[0]!;
          await this.#matchPendingEvidence(c, updated.channel as string, result.providerMessageId!);
          updated = (await c.query<Row>('select * from outbound_messages where outbound_id = $1', [token.outboundId])).rows[0]!;
          break;
        case 'pending':
          updated = (await set('pending', ", next_attempt_at = clock_timestamp() + $4::int * interval '1 millisecond'", [Math.max(0, Math.round(disposition.retryInMs))])).rows[0]!;
          break;
        case 'failed':
          updated = (await set('failed', ', failed_at = clock_timestamp()', [])).rows[0]!;
          break;
        case 'unknown':
          updated = (await set('unknown', '', [])).rows[0]!;
          break;
      }
      return { applied: true, outbound: outboundFromRow(updated) };
    });
  }

  async purgeSettledDocuments(limit: number): Promise<number> {
    const purged = await this.#pool.query(
      `update outbound_documents set bytes = null, purged_at = clock_timestamp()
        where outbound_id in (select d.outbound_id from outbound_documents d join outbound_messages o using (outbound_id)
                               where d.bytes is not null and o.status not in ('pending', 'dispatching') limit $1)`,
      [limit],
    );
    return purged.rowCount ?? 0;
  }

  expireDispatchLeases(limit: number): Promise<OutboundRecord[]> {
    return withTransaction(this.#pool, async (c) => {
      const rows = (await c.query<Row>(
        `update outbound_messages set status = 'unknown', lease_owner = null, lease_expires_at = null, error_class = 'lease_expired_during_dispatch', updated_at = clock_timestamp()
          where outbound_id in (select outbound_id from outbound_messages where status = 'dispatching' and lease_expires_at <= clock_timestamp() order by lease_expires_at limit $1 for update skip locked)
          returning *`,
        [limit],
      )).rows;
      for (const r of rows) {
        await c.query(
          `update outbound_delivery_attempts set finished_at = clock_timestamp(), outcome = 'unknown', error_class = 'lease_expired_during_dispatch' where outbound_id = $1 and finished_at is null`,
          [r.outbound_id],
        );
      }
      return rows.map(outboundFromRow);
    });
  }

  // ---------------------------------------------------------------------------
  // Provider evidence and operator settlement
  // ---------------------------------------------------------------------------

  applyProviderStatus(event: ProviderStatusEvent) {
    return withTransaction(this.#pool, async (c) => {
      const inserted = (await c.query<Row>(
        `insert into outbound_delivery_events (event_id, channel, event_key, provider_message_id, status, occurred_at, effect, error_code)
         values ($1, $2, $3, $4, $5, $6, 'unmatched', $7) on conflict (channel, event_key) do nothing returning *`,
        [randomUUID(), event.channel, event.eventKey, event.providerMessageId, event.status, event.occurredAt, event.errorCode],
      )).rows[0];
      if (!inserted) return { duplicate: true, effect: 'ignored' as const, outbound: null, from: null, to: null };
      const applied = await this.#applyEvidence(c, inserted);
      return { duplicate: false, ...applied };
    });
  }

  /** Applies one stored evidence row to its outbound (row-locked), recording the effect. */
  async #applyEvidence(c: PoolClient, evidence: Row): Promise<{ effect: 'applied' | 'ignored' | 'unmatched'; outbound: OutboundRecord | null; from: OutboundStatus | null; to: OutboundStatus | null }> {
    const row = (await c.query<Row>('select * from outbound_messages where channel = $1 and provider_message_id = $2 for update', [evidence.channel, evidence.provider_message_id])).rows[0];
    if (!row) return { effect: 'unmatched', outbound: null, from: null, to: null };
    const from = row.status as OutboundStatus;
    const to = statusAfterEvidence(from, evidence.status as 'accepted' | 'delivered' | 'read' | 'failed');
    let updated = row;
    if (to) {
      const column = STATUS_TIMESTAMP[to];
      updated = (await c.query<Row>(
        `update outbound_messages set status = $2, ${column ? `${column} = coalesce(${column}, $3::timestamptz),` : ''} error_code = case when $2 = 'failed' then $4 else error_code end,
                accepted_at = case when $2 in ('delivered', 'read') then coalesce(accepted_at, $3::timestamptz) else accepted_at end, updated_at = clock_timestamp()
          where outbound_id = $1 returning *`,
        [row.outbound_id, to, evidence.occurred_at, evidence.error_code],
      )).rows[0]!;
    }
    await c.query('update outbound_delivery_events set outbound_id = $2, effect = $3, from_status = $4, to_status = $5 where event_id = $1', [evidence.event_id, row.outbound_id, to ? 'applied' : 'ignored', from, to]);
    return { effect: to ? 'applied' : 'ignored', outbound: outboundFromRow(updated), from, to };
  }

  /** Evidence that arrived before the submission recorded its provider id is applied now, in order. */
  async #matchPendingEvidence(c: PoolClient, channel: string, providerMessageId: string): Promise<void> {
    const pending = (await c.query<Row>(`select * from outbound_delivery_events where channel = $1 and provider_message_id = $2 and effect = 'unmatched' order by occurred_at, received_at`, [channel, providerMessageId])).rows;
    for (const evidence of pending) await this.#applyEvidence(c, evidence);
  }

  resolveOutbound(command: { outboundId: string; outcome: 'delivered' | 'failed'; humanRef: string; note: string; correlationId: string }): Promise<OutboundRecord> {
    return withTransaction(this.#pool, async (c) => {
      const row = (await c.query<Row>('select * from outbound_messages where outbound_id = $1 for update', [command.outboundId])).rows[0];
      if (!row) throw new PlatformError('not_found', 'outbound_not_found', 'outbound message not found');
      const to = statusAfterOperatorResolution(row.status as OutboundStatus, command.outcome);
      if (!to) throw new PlatformError('conflict', 'outbound_not_unknown', `only an unknown outcome can be settled by an operator (status: ${row.status as string})`);
      const column = STATUS_TIMESTAMP[to]!;
      return outboundFromRow((await c.query<Row>(
        `update outbound_messages set status = $2, ${column} = clock_timestamp(), resolved_by = $3, resolution_note = $4, updated_at = clock_timestamp() where outbound_id = $1 returning *`,
        [command.outboundId, to, command.humanRef, command.note.slice(0, 1000)],
      )).rows[0]!);
    });
  }

  cancelOutbound(command: { outboundId: string; humanRef: string; reason: string; correlationId: string }): Promise<OutboundRecord> {
    return withTransaction(this.#pool, async (c) => {
      const row = (await c.query<Row>('select * from outbound_messages where outbound_id = $1 for update', [command.outboundId])).rows[0];
      if (!row) throw new PlatformError('not_found', 'outbound_not_found', 'outbound message not found');
      if (row.status !== 'pending') throw new PlatformError('conflict', 'outbound_not_pending', `only a pending outbound can be cancelled (status: ${row.status as string})`);
      return outboundFromRow((await c.query<Row>(
        `update outbound_messages set status = 'cancelled', cancel_reason = $2, hold_reason = null, next_attempt_at = null, resolved_by = $3, updated_at = clock_timestamp() where outbound_id = $1 returning *`,
        [command.outboundId, command.reason, command.humanRef],
      )).rows[0]!);
    });
  }

  async cancelPendingAgentOutbound(taskId: string, reason: string): Promise<number> {
    const r = await query(this.#pool, `update outbound_messages set status = 'cancelled', cancel_reason = $2, hold_reason = null, next_attempt_at = null, updated_at = clock_timestamp() where task_id = $1 and origin = 'agent' and status = 'pending'`, [taskId, reason]);
    return r.rowCount ?? 0;
  }

  async migrateConversations(m: ConversationMigration): Promise<ConversationMigrationResult[]> {
    const open = (await query<Row>(this.#pool, `select binding_id from channel_conversation_bindings where channel = $1 and status = 'open' and profile <> $2 order by created_at`, [m.channel, m.to.profile])).rows;
    const out: ConversationMigrationResult[] = [];
    for (const { binding_id: bindingId } of open) {
      out.push(await withTransaction(this.#pool, async (c) => {
        const b = (await c.query<Row>(`select binding_id, task_id, profile from channel_conversation_bindings where binding_id = $1 and status = 'open' and profile <> $2 for update`, [bindingId, m.to.profile])).rows[0];
        const base = { bindingId: bindingId as string, taskId: (b?.task_id as string | null) ?? null, fromProfile: (b?.profile as string | undefined) ?? '', fromAgentVersion: null as number | null };
        const skip = (reason: string, v: number | null = null): ConversationMigrationResult => ({ ...base, fromAgentVersion: v, outcome: 'skipped', reason });
        if (!b) return skip('already_moved');
        if (!b.task_id) return skip('no_task');
        // The same lock as every input, claim and delivery: nothing changes the task between the checks and the move.
        const t = (await c.query<Row>(`select task_id, agent_id, agent_version, status, lease_expires_at > clock_timestamp() as leased from agent_tasks where task_id = $1 for update`, [b.task_id])).rows[0]!;
        const from = t.agent_version as number;
        if (t.agent_id !== m.to.agentId) return skip('other_agent', from);
        if (['completed', 'failed', 'cancelled'].includes(t.status as string) || (await c.query('select 1 from task_terminal_intents where task_id = $1', [b.task_id])).rowCount) return skip('task_ended', from);
        if (t.leased === true) return skip('run_in_flight', from);
        if ((await c.query(`select 1 from action_executions where task_id = $1 and status not in ('succeeded', 'rejected', 'failed') limit 1`, [b.task_id])).rowCount) return skip('effect_in_flight', from);
        if ((await c.query(`select 1 from human_requests where task_id = $1 and kind = 'approval' and status in ('requested', 'approved') limit 1`, [b.task_id])).rowCount) return skip('approval_pending', from);
        if (m.preview) return { ...base, fromAgentVersion: from, outcome: 'would_migrate', reason: null };
        // The task's (agent_id, agent_version) foreign key refuses a definition that is not registered.
        await c.query(`update agent_tasks set agent_version = $2, version = version + 1, updated_at = clock_timestamp() where task_id = $1`, [b.task_id, m.to.agentVersion]);
        await c.query(`update channel_conversation_bindings set profile = $2, profile_fingerprint = $3 where binding_id = $1`, [bindingId, m.to.profile, m.to.profileFingerprint]);
        await c.query(
          `insert into temporal_events (event_id, task_id, entity_id, event_type, occurred_at, correlation_id, actor_ref, data) values ($1, $2, $2, 'task.agent_migrated', clock_timestamp(), $3, $4, $5)`,
          [randomUUID(), b.task_id, m.correlationId, m.actorRef, JSON.stringify({ fromProfile: b.profile, toProfile: m.to.profile, fromAgentVersion: from, toAgentVersion: m.to.agentVersion, note: m.note })],
        );
        return { ...base, fromAgentVersion: from, outcome: 'migrated', reason: null };
      }));
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Read side
  // ---------------------------------------------------------------------------

  async outbound(outboundId: string): Promise<OutboundRecord | null> {
    const r = await query<Row>(this.#pool, 'select * from outbound_messages where outbound_id = $1', [outboundId]);
    return r.rows[0] ? outboundFromRow(r.rows[0]) : null;
  }

  async outboundForTask(taskId: string): Promise<OutboundRecord[]> {
    return (await query<Row>(this.#pool, 'select * from outbound_messages where task_id = $1 order by created_at, outbound_id', [taskId])).rows.map(outboundFromRow);
  }

  async attempts(outboundId: string): Promise<DeliveryAttemptRecord[]> {
    return (await query<Row>(this.#pool, 'select * from outbound_delivery_attempts where outbound_id = $1 order by attempt', [outboundId])).rows.map(attemptFromRow);
  }

  async deliveryEvents(outboundId: string): Promise<DeliveryEventRecord[]> {
    return (await query<Row>(this.#pool, 'select * from outbound_delivery_events where outbound_id = $1 order by occurred_at, received_at', [outboundId])).rows.map(eventFromRow);
  }

  async thread(taskId: string): Promise<ThreadEntry[]> {
    const entries: ThreadEntry[] = [];
    const inputs = (await query<Row>(this.#pool, `select i.input_id, i.received_at, m.content->>'text' as text from task_inputs i join memory_entries m on m.entry_id = i.memory_entry_id where i.task_id = $1`, [taskId])).rows;
    for (const r of inputs) entries.push(entry(iso(r.received_at), r.input_id as string, 'contact', (r.text as string | null) ?? null, { inputId: r.input_id as string }, null));
    const responses = (await query<Row>(
      this.#pool,
      `select s.step_id as s_step_id, s.run_id as s_run_id, s.created_at as s_created_at, s.decision->>'content' as s_text, o.* from agent_run_steps s left join outbound_messages o on o.response_step_id = s.step_id
        where s.task_id = $1 and s.decision_type = 'respond' and s.outcome = 'recorded'`,
      [taskId],
    )).rows;
    for (const r of responses) {
      entries.push(entry(iso(r.s_created_at), r.s_step_id as string, 'agent', (r.s_text as string | null) ?? null, { stepId: r.s_step_id as string, runId: r.s_run_id as string }, r.outbound_id ? delivery(r) : null));
    }
    const operator = (await query<Row>(this.#pool, `select * from outbound_messages where task_id = $1 and origin = 'operator'`, [taskId])).rows;
    for (const r of operator) entries.push(entry(iso(r.created_at), r.outbound_id as string, 'operator', r.body as string, { humanRef: r.human_ref as string }, delivery(r)));
    // ADR-041: the platform fallback is the pack's fixed notice, shown as an event with its delivery state.
    const fallbacks = (await query<Row>(this.#pool, `select * from outbound_messages where task_id = $1 and origin = 'platform'`, [taskId])).rows;
    for (const r of fallbacks) {
      // (R-4) A notice is shown by its key, never by its body (it may carry an owner link).
      const data = r.notice_key ? { type: 'platform.notice', noticeKey: r.notice_key as string } : { type: 'platform.fallback', humanRequestId: r.human_request_id as string };
      entries.push(entry(iso(r.created_at), r.outbound_id as string, 'event', null, data, delivery(r)));
    }
    // (ADR-069 D3) A session transcript is shown by reference, never by its lines (read apart, GET /v1/session-transcripts/:id).
    const transcripts = (await query<Row>(
      this.#pool,
      `select transcript_id, modality, started_at, extract(epoch from ended_at - started_at)::int as duration_s, jsonb_array_length(lines) as lines, truncated, jsonb_array_length(audit->'unbacked') as unbacked
         from session_transcripts where task_id = $1`,
      [taskId],
    )).rows;
    for (const r of transcripts) {
      entries.push(entry(iso(r.started_at), r.transcript_id as string, 'event', null, {
        type: 'session.transcript', transcriptId: r.transcript_id as string, modality: r.modality as string,
        durationS: String(r.duration_s), lines: String(r.lines), truncated: String(r.truncated), unbacked: r.unbacked === null ? null : String(Number(r.unbacked)),
      }, null));
    }
    const events = (await query<Row>(
      this.#pool,
      `select event_id, event_type, occurred_at, actor_ref, data from temporal_events where task_id = $1 and event_type in ('handoff.requested', 'handoff.activated', 'handoff.released', 'handoff.cancelled', 'task.cancelled')`,
      [taskId],
    )).rows;
    for (const r of events) {
      const data = (r.data ?? {}) as Record<string, unknown>;
      entries.push(entry(iso(r.occurred_at), r.event_id as string, 'event', null, { type: r.event_type as string, actorRef: r.actor_ref as string, initiatedBy: typeof data.initiatedBy === 'string' ? data.initiatedBy : null, reason: typeof data.reason === 'string' ? data.reason : null }, null));
    }
    return entries.sort((a, b) => (a.cursor < b.cursor ? -1 : a.cursor > b.cursor ? 1 : 0));
  }

  async earlierConversationTurns(taskId: string, options: { readonly since: string; readonly limit: number; readonly maxTasks: number }): Promise<{ readonly turns: ThreadEntry[]; readonly earlierTasks: number }> {
    // The same turns as `thread`, for several tasks in one statement. The window filters each TURN by its own time,
    // never a binding by its closing time: an earlier task can still get a turn after its binding closed (an operator
    // reply on a task whose closing was pending, R7-4 IR-1), and closing times come from another clock than turn times.
    // `earlier` is an index range scan over the one conversation (migration 0013_conversation_binding_history, R-9).
    // A message cancelled before sending was never said: it is not a turn (the operator `thread` still shows it).
    const r = await query<Row>(
      this.#pool,
      `with cur as (select channel, conversation_key, created_at from channel_conversation_bindings where task_id = $1),
       earlier as (
         select e.task_id from cur join channel_conversation_bindings e
             on e.channel = cur.channel and e.conversation_key = cur.conversation_key and e.created_at < cur.created_at and e.task_id is not null
          order by e.created_at desc, e.binding_id desc limit $4),
       turns as (
         select 'contact' as kind, i.input_id::text as id, i.received_at as at, m.content->>'text' as text, i.task_id,
                null::uuid as outbound_id, null::text as status, null::text as hold_reason, null::text as cancel_reason, null::text as provider_message_id
           from task_inputs i join memory_entries m on m.entry_id = i.memory_entry_id
          where i.task_id in (select task_id from earlier) and i.received_at >= $2
         union all
         select 'agent', s.step_id::text, s.created_at, s.decision->>'content', s.task_id, o.outbound_id, o.status, o.hold_reason, o.cancel_reason, o.provider_message_id
           from agent_run_steps s left join outbound_messages o on o.response_step_id = s.step_id
          where s.task_id in (select task_id from earlier) and s.decision_type = 'respond' and s.outcome = 'recorded' and s.created_at >= $2
            and o.status is distinct from 'cancelled'
         union all
         select 'operator', o.outbound_id::text, o.created_at, o.body, o.task_id, o.outbound_id, o.status, o.hold_reason, o.cancel_reason, o.provider_message_id
           from outbound_messages o
          where o.task_id in (select task_id from earlier) and o.origin = 'operator' and o.created_at >= $2 and o.status <> 'cancelled'),
       shown as (select * from turns where text is not null)
       select t.*, (select count(distinct task_id) from shown)::int as earlier_tasks from shown t
        order by t.at desc, t.id desc limit $3`,
      [taskId, options.since, options.limit, options.maxTasks],
    );
    const turns = r.rows.map((row) => entry(iso(row.at), row.id as string, row.kind as ThreadEntry['kind'], row.text as string, {}, row.outbound_id ? delivery(row) : null)).reverse();
    return { turns, earlierTasks: (r.rows[0]?.earlier_tasks as number | undefined) ?? 0 };
  }

  async earlierConversationTasks(taskId: string, maxTasks: number): Promise<string[]> {
    // The `earlier` lineage of `earlierConversationTurns` (index 0013_conversation_binding_history).
    const r = await query<Row>(
      this.#pool,
      `with cur as (select channel, conversation_key, created_at from channel_conversation_bindings where task_id = $1)
       select e.task_id from cur join channel_conversation_bindings e
           on e.channel = cur.channel and e.conversation_key = cur.conversation_key and e.created_at < cur.created_at and e.task_id is not null
        order by e.created_at desc, e.binding_id desc limit $2`,
      [taskId, maxTasks],
    );
    return r.rows.map((row) => row.task_id as string);
  }

  async conversations(limit: number): Promise<ConversationSummary[]> {
    const r = await query<Row>(
      this.#pool,
      `select b.*, t.status as task_status,
              exists (select 1 from human_requests h where h.task_id = b.task_id and h.kind = 'handoff' and h.status in ('requested', 'active')) as human_owned
         from channel_conversation_bindings b left join agent_tasks t on t.task_id = b.task_id
        order by coalesce(b.last_inbound_at, b.created_at) desc limit $1`,
      [limit],
    );
    return r.rows.map((row) => ({
      bindingId: row.binding_id as string, channel: row.channel as string, accountRef: row.account_ref as string, taskId: (row.task_id as string | null) ?? null, taskStatus: (row.task_status as string | null) ?? null,
      bindingStatus: row.status as 'open' | 'closed', autonomy: row.autonomy as 'autonomous' | 'excluded', humanOwned: row.human_owned === true,
      lastInboundAt: isoOrNull(row.last_inbound_at), createdAt: iso(row.created_at),
      presence: row.presence ? { state: row.presence as 'present' | 'away', since: iso(row.presence_at) } : null,
    }));
  }

  async recordPresence(conversationKey: string, state: 'present' | 'away', at: string): Promise<number> {
    const r = await query(
      this.#pool,
      `update channel_conversation_bindings set presence = $2, presence_at = $3::timestamptz
        where conversation_key = $1 and status = 'open' and (presence_at is null or presence_at < $3::timestamptz)`,
      [conversationKey, state, at],
    );
    return r.rowCount ?? 0;
  }

  async recordVerifiedAccount(channel: string, conversationKey: string, event: Pick<VerifiedAccountEvent, 'issuedAt' | 'account'>): Promise<number> {
    const a = event.account;
    // A proof issued more than 60 s (clock skew) before the last write is stale: an old proof re-sent after a newer one
    // (a logout, another account) never brings the old account back.
    const r = await query(
      this.#pool,
      `update channel_conversation_bindings
          set verified_account_issuer = $3, verified_account_ref = $4, verified_account_hint = $5, verified_account_until = $6::timestamptz, verified_account_at = clock_timestamp()
        where channel = $1 and conversation_key = $2 and status = 'open'
          and (verified_account_at is null or verified_account_at <= $7::timestamptz + interval '60 seconds')`,
      [channel, conversationKey, a?.issuer ?? null, a?.ref ?? null, a?.hint ?? null, a?.until ?? null, event.issuedAt],
    );
    return r.rowCount ?? 0;
  }

  async verifiedAccountByTask(taskId: string): Promise<{ channel: string; status: 'open' | 'closed'; account: VerifiedAccount | null } | null> {
    const r = await query<Row>(
      this.#pool,
      'select channel, status, verified_account_issuer, verified_account_ref, verified_account_hint, verified_account_until from channel_conversation_bindings where task_id = $1',
      [taskId],
    );
    const row = r.rows[0];
    if (!row) return null;
    const account = row.verified_account_ref === null ? null
      : { issuer: row.verified_account_issuer as string, ref: row.verified_account_ref as string, hint: row.verified_account_hint as string, until: iso(row.verified_account_until) };
    return { channel: row.channel as string, status: row.status as 'open' | 'closed', account };
  }

  async recordFeedback(channel: string, conversationKey: string, f: ContactFeedbackEvent): Promise<number> {
    // The task: the rated reply's own (only when it belongs to this conversation), else the open binding, else the newest one.
    const r = await query(
      this.#pool,
      `insert into customer_feedback (task_id, channel, scope, value, outbound_id, comment, event_id, occurred_at)
       select coalesce(
                (select o.task_id from outbound_messages o join channel_conversation_bindings b on b.binding_id = o.binding_id
                  where o.outbound_id = $5::uuid and b.channel = $1 and b.conversation_key = $2),
                (select b.task_id from channel_conversation_bindings b where b.channel = $1 and b.conversation_key = $2 and b.task_id is not null
                  order by (b.status = 'open') desc, b.created_at desc limit 1)),
              $1, $3, $4, $5::uuid, $6, $7, $8::timestamptz
       on conflict (channel, event_id) do nothing`,
      [channel, conversationKey, f.scope, f.value, f.outboundId, f.comment, f.eventId, f.occurredAt],
    );
    return r.rowCount ?? 0;
  }

  async feedbackAwaitingComment(channel: string, conversationKey: string, taskId: string, inbound: { readonly providerEventId: string; readonly occurredAt: string }, windowMs: number): Promise<ConversationRating | null> {
    // On the contact's (provider) clock: the rating and the inbound both carry the time the contact acted.
    const r = await query<Row>(
      this.#pool,
      `select coalesce(
         (select f.value from customer_feedback f where f.channel = $1 and f.event_id = $3 and f.comment is not null),
         (select l.value from (
            select f.value, f.comment, f.occurred_at from customer_feedback f
             where f.channel = $1 and f.task_id = $2 and f.scope = 'conversation' and f.value <> 'shown'
             order by f.occurred_at desc, f.received_at desc, f.feedback_id desc limit 1) l
           where l.value in ('mas_o_menos', 'mal') and l.comment is null
             and $4::timestamptz >= l.occurred_at and $4::timestamptz < l.occurred_at + $5::int * interval '1 millisecond'
             and not exists (select 1 from inbound_events i where i.channel = $1 and i.conversation_key = $6 and i.provider_event_id <> $3
                               and i.status <> 'rejected' and i.occurred_at >= l.occurred_at))) as value`,
      [channel, taskId, inbound.providerEventId, inbound.occurredAt, windowMs, conversationKey],
    );
    return (r.rows[0]?.value as ConversationRating | null | undefined) ?? null;
  }

  async recordTranscript(channel: string, conversationKey: string, t: SessionTranscriptEvent): Promise<number> {
    // The task: the conversation's open binding, else its newest one (like a rating of the conversation).
    const r = await query(
      this.#pool,
      `insert into session_transcripts (task_id, channel, modality, event_id, started_at, ended_at, lines, truncated, audit)
       select (select b.task_id from channel_conversation_bindings b where b.channel = $1 and b.conversation_key = $2 and b.task_id is not null
                order by (b.status = 'open') desc, b.created_at desc limit 1),
              $1, $3, $4, $5::timestamptz, $6::timestamptz, $7::jsonb, $8, $9::jsonb
       on conflict (channel, event_id) do nothing`,
      [channel, conversationKey, t.modality, t.eventId, t.startedAt, t.endedAt, JSON.stringify(t.lines), t.truncated, t.audit ? JSON.stringify(t.audit) : null],
    );
    return r.rowCount ?? 0;
  }

  async attention(): Promise<ProductionAttention> {
    const q = (sql: string) => query<Row>(this.#pool, sql).then((r) => r.rows);
    return {
      unknownOutbound: (await q(`select * from outbound_messages where status = 'unknown' order by updated_at`)).map(outboundFromRow),
      heldOutbound: (await q(`select * from outbound_messages where status = 'pending' and hold_reason is not null order by created_at`)).map(outboundFromRow),
      failedOutbound: (await q(`select * from outbound_messages where status = 'failed' order by updated_at desc limit 200`)).map(outboundFromRow),
      undeliveredOutbound: (await q(`select * from outbound_messages where status = 'cancelled' and origin in ('agent', 'platform') and cancel_reason in ('expired', 'window_closed') order by updated_at desc limit 200`)).map(outboundFromRow),
      failedInbound: (await q(`select * from inbound_events where status = 'failed' order by received_at desc limit 200`)).map(inboundFromRow),
      rejectedInbound: (await q(`select * from inbound_events where status = 'rejected' order by received_at desc limit 200`)).map(inboundFromRow),
      unmatchedStatusEvents: (await q(`select * from outbound_delivery_events where effect = 'unmatched' order by received_at desc limit 200`)).map(eventFromRow),
    };
  }

  async metrics(): Promise<ProductionMetrics> {
    const one = async (sql: string): Promise<number> => Number((await query<Row>(this.#pool, sql)).rows[0]?.n ?? 0);
    const grouped = async (sql: string): Promise<Record<string, number>> => Object.fromEntries((await query<Row>(this.#pool, sql)).rows.map((r) => [String(r.k), Number(r.n)]));
    const pct = async (sql: string) => {
      const r = (await query<Row>(this.#pool, `select percentile_cont(0.5) within group (order by ms) as p50, percentile_cont(0.95) within group (order by ms) as p95, count(*) as n from (${sql}) x`)).rows[0]!;
      return { p50: r.p50 === null ? null : Math.round(Number(r.p50)), p95: r.p95 === null ? null : Math.round(Number(r.p95)), n: Number(r.n) };
    };
    const bound = 'select task_id from channel_conversation_bindings where task_id is not null';
    const held = await grouped(`select substring(disposition from 6) as k, count(*) as n from inbound_events where disposition like 'held:%' group by 1`);
    const heldNow = await grouped(`select hold_reason as k, count(*) as n from outbound_messages where status = 'pending' and hold_reason is not null group by 1`);
    const ingested = await one(`select count(*) as n from inbound_events where status = 'ingested'`);
    const tasksCreated = await one(`select count(*) as n from channel_conversation_bindings where task_id is not null`);
    return {
      inbound_received: await one(`select count(*) as n from inbound_events where content_kind <> 'rejected'`),
      inbound_duplicate: await one('select coalesce(sum(duplicate_deliveries), 0) as n from inbound_events'),
      inbound_rejected: await one(`select count(*) as n from inbound_events where status = 'rejected'`),
      inbound_failed: await one(`select count(*) as n from inbound_events where status = 'failed'`),
      task_created: tasksCreated,
      task_continued: Math.max(0, ingested - tasksCreated),
      inbound_held: held,
      outbound_created: await one('select count(*) as n from outbound_messages'),
      outbound_dispatch_attempted: await one('select count(*) as n from outbound_delivery_attempts'),
      outbound_accepted: await one('select count(*) as n from outbound_messages where accepted_at is not null'),
      outbound_delivered: await one('select count(*) as n from outbound_messages where delivered_at is not null'),
      outbound_read: await one('select count(*) as n from outbound_messages where read_at is not null'),
      outbound_failed: await one(`select count(*) as n from outbound_messages where status = 'failed'`),
      outbound_unknown: await one(`select count(*) as n from outbound_messages where status = 'unknown'`),
      outbound_cancelled: await grouped(`select cancel_reason as k, count(*) as n from outbound_messages where status = 'cancelled' group by 1`),
      outbound_held_now: Object.values(heldNow).reduce((a, b) => a + b, 0),
      kill_switch_blocks: (held.autonomy_disabled ?? 0) + (heldNow.autonomy_disabled ?? 0),
      rollout_blocks: (held.rollout_excluded ?? 0) + (held.autonomy_denied ?? 0) + (heldNow.rollout_excluded ?? 0) + (heldNow.autonomy_denied ?? 0),
      human_handoffs: await one(`select count(*) as n from human_requests where kind = 'handoff' and task_id in (${bound})`),
      approvals: await one(`select count(*) as n from human_requests where kind = 'approval' and task_id in (${bound})`),
      run_failure_recoveries: await one(`select count(*) as n from agent_runs where termination_details->'runFailureRecovery'->>'outcome' = 'continued' and task_id in (${bound})`),
      model_calls: await one(`select count(*) as n from agent_run_steps where origin = 'model' and task_id in (${bound})`),
      writes_by_capability: await grouped(`select capability_id as k, count(*) as n from action_executions where task_id in (${bound}) group by 1`),
      latency: {
        outboundDispatchMs: await pct(`select extract(epoch from (accepted_at - created_at)) * 1000 as ms from outbound_messages where accepted_at is not null`),
        deliveryConfirmationMs: await pct(`select extract(epoch from (delivered_at - accepted_at)) * 1000 as ms from outbound_messages where delivered_at is not null and accepted_at is not null`),
        customerTurnMs: await pct(
          `select extract(epoch from (o.accepted_at - (select max(i.received_at) from task_inputs i where i.task_id = o.task_id and i.received_at <= s.created_at))) * 1000 as ms
             from outbound_messages o join agent_run_steps s on s.step_id = o.response_step_id where o.accepted_at is not null`,
        ),
      },
    };
  }
}

async function taskStateOf(db: Db, taskId: string): Promise<TaskStateFacts | null> {
  const r = await db.query<Row>(
    `select t.status, t.status_reason,
            exists (select 1 from task_terminal_intents i where i.task_id = t.task_id) as terminal_intent,
            exists (select 1 from human_requests h where h.task_id = t.task_id and h.kind = 'handoff' and h.status in ('requested', 'active')) as human_owned
       from agent_tasks t where t.task_id = $1`,
    [taskId],
  );
  const row = r.rows[0];
  return row ? { status: row.status as string, statusReason: (row.status_reason as string | null) ?? null, terminalIntent: row.terminal_intent === true, humanOwned: row.human_owned === true } : null;
}

function entry(at: string, id: string, kind: ThreadEntry['kind'], text: string | null, refs: Record<string, string | null>, deliveryState: ThreadEntry['delivery']): ThreadEntry {
  return { cursor: `${at}|${id}`, at, kind, text, refs, delivery: deliveryState };
}

function delivery(r: Row): NonNullable<ThreadEntry['delivery']> {
  return { outboundId: r.outbound_id as string, status: r.status as OutboundStatus, holdReason: (r.hold_reason as string | null) ?? null, cancelReason: (r.cancel_reason as string | null) ?? null, providerMessageId: (r.provider_message_id as string | null) ?? null };
}
