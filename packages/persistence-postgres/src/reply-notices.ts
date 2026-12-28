import { randomUUID } from 'node:crypto';
import type { DueReplyNotice, ReplyNoticeStore } from '@r4/live-ops';
import { query, type Pool } from './pool.js';

/** (ADR-081 D3) The notice address on the binding and one «someone replied» notice per absence (migration 0038). */
export class PostgresReplyNotices implements ReplyNoticeStore {
  readonly #pool: Pool;
  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async setNoticeAddress(taskId: string, address: string): Promise<boolean> {
    const r = await query(this.#pool, `update channel_conversation_bindings set notice_address = $2, notice_address_at = clock_timestamp() where task_id = $1 and status = 'open'`, [taskId, address]);
    return (r.rowCount ?? 0) > 0;
  }

  async dueReplyNotices(options: { readonly channel: string; readonly delayMs: number; readonly limit: number }): Promise<DueReplyNotice[]> {
    // A person's message counts only if written after the contact left (one they could still have read does not). So does
    // the agent's when it tells how a question to the team ended while they were away: answered, or nobody did in time.
    // presence_at travels as text: a JS Date drops the microseconds and would never match the claimed absence again.
    const rows = (await query<{ binding_id: string; task_id: string | null; recipient_ref: string; notice_address: string; absence_at: string; author_name: string | null }>(
      this.#pool,
      `select b.binding_id, b.task_id, b.recipient_ref, b.notice_address, b.presence_at::text as absence_at, first.author_name
         from channel_conversation_bindings b
         join lateral (
           select o.author_name, o.created_at from outbound_messages o
            where o.binding_id = b.binding_id and o.created_at >= b.presence_at
              and (o.origin = 'operator' or (o.origin = 'agent' and exists (
                select 1 from human_requests h where h.task_id = o.task_id and h.kind = 'consultation'
                   and h.status in ('answered', 'expired') and h.updated_at between b.presence_at and o.created_at)))
              and o.status in ('pending', 'dispatching', 'accepted', 'delivered', 'read')
            order by o.created_at limit 1
         ) first on first.created_at <= clock_timestamp() - make_interval(secs => $2::double precision / 1000)
        where b.channel = $1 and b.status = 'open' and b.presence = 'away' and b.notice_address is not null
          and not exists (select 1 from reply_notices n where n.binding_id = b.binding_id and n.absence_at = b.presence_at)
        order by b.presence_at
        limit $3`,
      [options.channel, options.delayMs, options.limit],
    )).rows;
    return rows.map((r) => ({ bindingId: r.binding_id, taskId: r.task_id, conversationRef: r.recipient_ref, address: r.notice_address, absenceAt: r.absence_at, authorName: r.author_name }));
  }

  async claimReplyNotice(n: DueReplyNotice): Promise<string | null> {
    const r = await query<{ notice_id: string }>(
      this.#pool,
      `insert into reply_notices (notice_id, binding_id, task_id, absence_at, address, author_name, status)
       values ($1, $2, $3, $4::timestamptz, $5, $6, 'sending') on conflict (binding_id, absence_at) do nothing returning notice_id`,
      [randomUUID(), n.bindingId, n.taskId, n.absenceAt, n.address, n.authorName],
    );
    return r.rows[0]?.notice_id ?? null;
  }

  async finishReplyNotice(noticeId: string, outcome: { readonly status: 'sent' | 'failed' | 'unknown'; readonly providerRef?: string; readonly errorCode?: string }): Promise<void> {
    await query(this.#pool, `update reply_notices set status = $2, provider_ref = $3, error_code = $4, finished_at = clock_timestamp() where notice_id = $1 and status = 'sending'`, [noticeId, outcome.status, outcome.providerRef ?? null, outcome.errorCode ?? null]);
  }

  async expireSendingReplyNotices(olderThanMs: number): Promise<number> {
    const r = await query(this.#pool, `update reply_notices set status = 'unknown', error_code = 'interrupted', finished_at = clock_timestamp() where status = 'sending' and created_at < clock_timestamp() - make_interval(secs => $1::double precision / 1000)`, [olderThanMs]);
    return r.rowCount ?? 0;
  }
}
