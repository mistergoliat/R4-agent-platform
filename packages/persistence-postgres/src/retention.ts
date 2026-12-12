import { PlatformError } from '@r4/contracts';
import { mapPgError, query, type Pool, type PoolClient } from './pool.js';
import { PostgresProductionStore } from './production-store.js';
import type { ThreadEntry } from '@r4/live-ops';

/** (ADR-070, owner 2026-11-30) A conversation is anonymized 12 months after its last message. */
export const RETENTION_MONTHS = 12;
/** (ADR-070 D4) Conversations per transaction, and transactions per sweep. */
export const RETENTION_BATCH = 100;
export const RETENTION_MAX_BATCHES = 20;

export type RetentionMode = 'off' | 'dry_run' | 'on';
export const RETENTION_MODES: readonly RetentionMode[] = ['off', 'dry_run', 'on'];

/**
 * (ADR-070 D2) Every Core column the anonymization rewrites, per table. Nothing else in a row changes
 * (ids, times, statuses, hashes, tokens, counts). `session_transcripts` rows are deleted (ADR-069 D4).
 */
export const CORE_REDACTED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  memory_entries: ['content'],
  agent_run_steps: ['decision'],
  context_snapshots: ['compiled_context'],
  observations: ['payload', 'error_message', 'error_details'],
  action_proposals: ['arguments'],
  action_executions: ['validated_arguments', 'trusted_context'],
  action_execution_attempts: ['detail'],
  action_receipts: ['result', 'error_message', 'error_details'],
  human_requests: ['payload'],
  temporal_events: ['data'],
  goals: ['description', 'success_criteria'],
  goal_transitions: ['state'],
  agent_tasks: ['result'],
  agent_runs: ['result'],
  outbound_messages: ['body', 'resolution_note'],
  outbound_documents: ['bytes', 'purged_at'],
  customer_feedback: ['comment'],
  contact_decisions: ['text', 'template'],
  inbound_events: ['content', 'conversation_ref'],
  contact_links: ['reason', 'revoke_reason'],
  channel_conversation_bindings: ['recipient_ref', 'redacted_at', 'notice_address', 'notice_address_at'],
  reply_notices: ['address'],
};

/** An agent pack's own tables (outside Core): redacted in the same transaction, for the same tasks. */
export interface RetentionPack {
  /** Schema-qualified table → the columns `redact` rewrites (documentation and test surface). */
  readonly columns: Readonly<Record<string, readonly string[]>>;
  /** Runs inside the redaction transaction (`r4.redaction` already set). Returns rows touched per table. */
  redact(client: PoolClient, taskIds: readonly string[]): Promise<Record<string, number>>;
}

export interface RetentionBatch {
  readonly conversations: number;
  /** Rows touched (or, in a dry run, that would be) per table. */
  readonly rows: Readonly<Record<string, number>>;
  readonly applied: boolean;
}

const M = `'{"redacted":"retention"}'::jsonb`;
const X = `'[borrado]'`;
const redactedText = (column: string) => `${column} = case when ${column} is null then null else ${X} end`;

/** Per task set ($1 uuid[]). JSON keys kept are structural (who initiated, which capability), never text. */
const TASK_STATEMENTS: readonly (readonly [string, string])[] = [
  ['memory_entries', `update memory_entries set content = ${M} where task_id = any($1::uuid[])`],
  ['agent_run_steps', `update agent_run_steps set decision = r4_retention_redact(decision, array['capabilityId', 'capabilityVersion', 'type']) where task_id = any($1::uuid[]) and decision is not null`],
  ['context_snapshots', `update context_snapshots set compiled_context = ${M} where task_id = any($1::uuid[])`],
  ['observations', `update observations set payload = r4_retention_redact(payload, array['status']), ${redactedText('error_message')}, error_details = null
    where task_id = any($1::uuid[]) and (payload is not null or error_message is not null or error_details is not null)`],
  ['action_proposals', `update action_proposals set arguments = ${M} where task_id = any($1::uuid[])`],
  ['action_executions', `update action_executions set validated_arguments = ${M}, trusted_context = ${M} where task_id = any($1::uuid[])`],
  ['action_execution_attempts', `update action_execution_attempts set detail = ${M}
    where detail is not null and execution_id in (select execution_id from action_executions where task_id = any($1::uuid[]))`],
  ['action_receipts', `update action_receipts set result = case when result is null then null else ${M} end, ${redactedText('error_message')}, error_details = null
    where task_id = any($1::uuid[]) and (result is not null or error_message is not null or error_details is not null)`],
  ['human_requests', `update human_requests set payload = r4_retention_redact(payload, array['initiatedBy', 'blocking', 'capabilityId', 'capabilityVersion', 'policyDecisionId']) where task_id = any($1::uuid[])`],
  ['temporal_events', `update temporal_events set data = r4_retention_redact(data, array['initiatedBy', 'requestId', 'stepId', 'inputIds']) where task_id = any($1::uuid[])`],
  ['goals', `update goals set description = ${X}, success_criteria = '{}' where task_id = any($1::uuid[]) and origin = 'agent'`],
  ['goal_transitions', `update goal_transitions set state = (state - 'description' - 'success_criteria') || ${M} where task_id = any($1::uuid[]) and state ->> 'origin' = 'agent'`],
  ['agent_tasks', `update agent_tasks set result = ${M} where task_id = any($1::uuid[]) and result is not null`],
  ['agent_runs', `update agent_runs set result = ${M} where task_id = any($1::uuid[]) and result is not null`],
  ['outbound_messages', `update outbound_messages set ${redactedText('body')}, resolution_note = null where task_id = any($1::uuid[]) and (body is not null or resolution_note is not null)`],
  ['outbound_documents', `update outbound_documents set bytes = null, purged_at = clock_timestamp()
    where bytes is not null and outbound_id in (select outbound_id from outbound_messages where task_id = any($1::uuid[]))`],
  ['customer_feedback', `update customer_feedback set comment = null where task_id = any($1::uuid[]) and comment is not null`],
  ['contact_decisions', `update contact_decisions set text = ${X}, template = null where task_id = any($1::uuid[])`],
  ['session_transcripts', `delete from session_transcripts where task_id = any($1::uuid[])`],
];

/** Per conversation set ($1 channels, $2 conversation keys): rows that name the conversation, not a task. */
const PAIRS = `select * from unnest($1::text[], $2::text[])`;
const CONVERSATION_STATEMENTS: readonly (readonly [string, string])[] = [
  ['inbound_events', `update inbound_events set content = null, conversation_ref = null
    where (channel, conversation_key) in (${PAIRS}) and status <> 'received' and (content is not null or conversation_ref is not null)`],
  ['contact_links', `update contact_links set ${redactedText('reason')}, ${redactedText('revoke_reason')}
    where ((a_channel, a_key) in (${PAIRS}) or (b_channel, b_key) in (${PAIRS})) and (reason is not null or revoke_reason is not null)`],
];

/**
 * (ADR-070 D1) Conversations due: every binding closed, at least one not yet redacted, the last message (inbound or
 * outbound, any binding) older than $2 months, no open handoff, nothing left to send and no inbound in flight.
 * $4/$5 optionally restrict to explicit (channel, key) pairs.
 */
const DUE = `
  with conv as (
    select channel, conversation_key, bool_and(status = 'closed') as closed, max(coalesce(last_inbound_at, created_at)) as last_in,
           coalesce(array_agg(task_id) filter (where task_id is not null), '{}') as tasks
      from channel_conversation_bindings
     where ($1::text[] is null or channel = any($1::text[])) and ($4::text[] is null or (channel, conversation_key) in (select * from unnest($4::text[], $5::text[])))
     group by channel, conversation_key
    having bool_or(redacted_at is null))
  select c.channel, c.conversation_key from conv c
   where c.closed
     and greatest(c.last_in, (select max(o.created_at) from outbound_messages o where o.task_id = any(c.tasks))) < r4_now() - make_interval(months => $2::int)
     and not exists (select 1 from human_requests h where h.task_id = any(c.tasks) and h.status in ('requested', 'active'))
     and not exists (select 1 from outbound_messages o where o.task_id = any(c.tasks) and o.status in ('pending', 'dispatching', 'unknown'))
     and not exists (select 1 from inbound_events i where i.channel = c.channel and i.conversation_key = c.conversation_key and i.status = 'received')
   order by c.last_in, c.channel, c.conversation_key
   limit $3`;

interface Conversation { readonly channel: string; readonly conversationKey: string }

/**
 * (ADR-070) Anonymizes conversations in place: content columns become a fixed marker, the contact's address its
 * SHA-256; rows, ids, times, statuses, hashes, tokens and costs stay. Idempotent (`redacted_at` on each binding), so
 * several processes may run it. A dry run executes the same statements and rolls back: exact counts, nothing changed.
 */
export class PostgresRetention {
  readonly #pool: Pool;
  readonly #packs: readonly RetentionPack[];
  constructor(pool: Pool, packs: readonly RetentionPack[] = []) {
    this.#pool = pool;
    this.#packs = packs;
  }

  /** The daily job: conversations of `channels` (null: every channel) due after `months`, in batches. One result per batch. */
  async sweep(options: { readonly channels: readonly string[] | null; readonly dryRun: boolean; readonly months?: number; readonly batch?: number; readonly maxBatches?: number }): Promise<RetentionBatch[]> {
    const months = options.months ?? RETENTION_MONTHS;
    const batch = options.batch ?? RETENTION_BATCH;
    const channels = options.channels ? [...options.channels] : null;
    const due = await this.#due(this.#pool, channels, months, batch * (options.maxBatches ?? RETENTION_MAX_BATCHES), null);
    const results: RetentionBatch[] = [];
    for (let i = 0; i < due.length; i += batch) results.push(await this.#redact(due.slice(i, i + batch), channels, months, options.dryRun, i === 0));
    if (due.length === 0) {
      // Nothing due: the run still clears notice addresses left on bindings redacted before they were (a batch only if any).
      const leftovers = await this.#redact([], channels, months, options.dryRun, true);
      if (Object.values(leftovers.rows).some((n) => n > 0)) results.push(leftovers);
    }
    return results;
  }

  /**
   * (ADR-070 D5) A holder's deletion request, before the 12 months: the whole conversation of this task, now.
   * Refused while any of its bindings is open, a handoff is open or a message is still to be sent.
   */
  async redactConversationOf(taskId: string, options: { readonly dryRun: boolean }): Promise<RetentionBatch & { readonly channel: string }> {
    const conversation = await this.#conversationOf(taskId);
    if (conversation.redacted) throw new PlatformError('conflict', 'conversation_already_redacted', `the conversation of task ${taskId} is already anonymized`);
    const result = await this.#redact([conversation], [conversation.channel], 0, options.dryRun, false);
    if (result.conversations === 0) {
      throw new PlatformError('precondition', 'conversation_not_closed', `the conversation of task ${taskId} has an open binding, an open handoff or a message still to send: close the case first`);
    }
    return { ...result, channel: conversation.channel };
  }

  /** (ADR-070 D5) A holder's access request: the thread of every task of the conversation of this task, oldest first. */
  async exportConversationOf(taskId: string): Promise<{ readonly channel: string; readonly tasks: readonly { readonly taskId: string; readonly thread: ThreadEntry[] }[] }> {
    const conversation = await this.#conversationOf(taskId);
    const r = await query<{ task_id: string }>(
      this.#pool,
      'select task_id from channel_conversation_bindings where channel = $1 and conversation_key = $2 and task_id is not null order by created_at, binding_id',
      [conversation.channel, conversation.conversationKey],
    );
    const store = new PostgresProductionStore(this.#pool);
    const tasks = [];
    for (const row of r.rows) tasks.push({ taskId: row.task_id, thread: await store.thread(row.task_id) });
    return { channel: conversation.channel, tasks };
  }

  async #conversationOf(taskId: string): Promise<Conversation & { readonly redacted: boolean }> {
    const r = await this.#pool.query<{ channel: string; conversation_key: string; redacted: boolean }>(
      `select b.channel, b.conversation_key, not exists (select 1 from channel_conversation_bindings x where x.channel = b.channel and x.conversation_key = b.conversation_key and x.redacted_at is null) as redacted
         from channel_conversation_bindings b where b.task_id = $1`,
      [taskId],
    ).catch((error: unknown) => { throw mapPgError(error); });
    const row = r.rows[0];
    if (!row) throw new PlatformError('not_found', 'conversation_not_found', `task ${taskId} has no channel conversation`);
    return { channel: row.channel, conversationKey: row.conversation_key, redacted: row.redacted };
  }

  async #due(db: Pool | PoolClient, channels: string[] | null, months: number, limit: number, only: readonly Conversation[] | null): Promise<Conversation[]> {
    const r = await db.query<{ channel: string; conversation_key: string }>(DUE, [channels, months, limit, only?.map((c) => c.channel) ?? null, only?.map((c) => c.conversationKey) ?? null]);
    return r.rows.map((row) => ({ channel: row.channel, conversationKey: row.conversation_key }));
  }

  /** `backfill`: also clear the notice addresses left on bindings of `channels` redacted before this fix (once per sweep). */
  async #redact(candidates: readonly Conversation[], channels: string[] | null, months: number, dryRun: boolean, backfill: boolean): Promise<RetentionBatch> {
    let client: PoolClient;
    try {
      client = await this.#pool.connect();
    } catch (error) {
      throw mapPgError(error);
    }
    let broken = false;
    try {
      await client.query('begin');
      // Lock first, then decide again: a conversation that got a message or was redacted meanwhile is left alone.
      const bindings = (await client.query<{ binding_id: string; task_id: string | null; channel: string; conversation_key: string }>(
        `select binding_id, task_id, channel, conversation_key from channel_conversation_bindings
          where (channel, conversation_key) in (select * from unnest($1::text[], $2::text[])) and redacted_at is null
          order by binding_id for update`,
        [candidates.map((c) => c.channel), candidates.map((c) => c.conversationKey)],
      )).rows;
      const due = await this.#due(client, channels, months, candidates.length, candidates);
      const isDue = new Set(due.map((c) => `${c.channel}\u0000${c.conversationKey}`));
      const mine = bindings.filter((b) => isDue.has(`${b.channel}\u0000${b.conversation_key}`));
      const taskIds = mine.flatMap((b) => (b.task_id ? [b.task_id] : []));
      const rows: Record<string, number> = {};
      await client.query(`set local r4.redaction = 'retention'`);
      for (const [table, sql] of TASK_STATEMENTS) rows[table] = (await client.query(sql, [taskIds])).rowCount ?? 0;
      for (const [table, sql] of CONVERSATION_STATEMENTS) rows[table] = (await client.query(sql, [due.map((c) => c.channel), due.map((c) => c.conversationKey)])).rowCount ?? 0;
      for (const pack of this.#packs) Object.assign(rows, await pack.redact(client, taskIds));
      const redacted = mine.map((b) => b.binding_id);
      rows.channel_conversation_bindings = (await client.query(
        `update channel_conversation_bindings set recipient_ref = encode(sha256(convert_to(recipient_ref, 'UTF8')), 'hex'), notice_address = null, notice_address_at = null,
            redacted_at = clock_timestamp() where binding_id = any($1::uuid[])`,
        [redacted],
      )).rowCount ?? 0;
      // (ADR-081) The email a web visitor left for the reply notice: gone from the binding above and from every notice sent to it.
      rows.reply_notices = (await client.query(`update reply_notices set address = ${X} where binding_id = any($1::uuid[])`, [redacted])).rowCount ?? 0;
      if (backfill) {
        // Bindings redacted before the notice address was part of the redaction. Idempotent; needs no migration.
        rows.channel_conversation_bindings_backfill = (await client.query(
          `update channel_conversation_bindings set notice_address = null, notice_address_at = null
            where redacted_at is not null and notice_address is not null and ($1::text[] is null or channel = any($1::text[]))`,
          [channels],
        )).rowCount ?? 0;
        rows.reply_notices_backfill = (await client.query(
          `update reply_notices n set address = ${X} from channel_conversation_bindings b
            where b.binding_id = n.binding_id and b.redacted_at is not null and n.address <> ${X} and ($1::text[] is null or b.channel = any($1::text[]))`,
          [channels],
        )).rowCount ?? 0;
      }
      await client.query(dryRun ? 'rollback' : 'commit');
      return { conversations: due.length, rows, applied: !dryRun };
    } catch (error) {
      try {
        await client.query('rollback');
      } catch {
        broken = true;
      }
      throw mapPgError(error);
    } finally {
      client.release(broken);
    }
  }
}
