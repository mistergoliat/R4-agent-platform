import { randomUUID } from 'node:crypto';
import type { DataUseFacts, DataUsePurpose, DataUseStore, EndedDataUse } from '@r4/live-ops';
import { query, withTransaction, type Pool } from './pool.js';
import { iso, type Row } from './rows.js';

/** (ADR-091) The append-only permissions of a conversation (migration 0043). */
export class PostgresDataUse implements DataUseStore {
  readonly #pool: Pool;
  constructor(pool: Pool) {
    this.#pool = pool;
  }

  record(channel: string, conversationKey: string, e: Parameters<DataUseStore['record']>[2], validForMs: number): ReturnType<DataUseStore['record']> {
    return withTransaction(this.#pool, async (db) => {
      const b = (await db.query<Row>(
        `select binding_id, task_id, case when verified_account_until > clock_timestamp() then verified_account_issuer end as issuer
           from channel_conversation_bindings where channel = $1 and conversation_key = $2 and status = 'open' for update`, [channel, conversationKey])).rows[0];
      if (!b) return { outcome: 'no_conversation', ended: null };
      const granted = e.decision === 'granted';
      const known = (await db.query<Row>('select evidence_ref, occurred_at, state from data_use_permissions where binding_id = $1 and purpose = $2 order by seq desc', [b.binding_id, e.purpose])).rows;
      const ended: EndedDataUse | null = !granted && known.some((r) => r.state === 'granted') ? { bindingId: b.binding_id as string, taskId: (b.task_id as string | null) ?? null } : null;
      if (known.some((r) => r.evidence_ref === e.eventId)) return { outcome: 'duplicate', ended };
      if (granted && !b.issuer) return { outcome: 'no_identity', ended: null };
      if (granted && known[0] && Date.parse(iso(known[0].occurred_at)) >= Date.parse(e.occurredAt)) return { outcome: 'stale', ended: null };
      await db.query(
        `insert into data_use_permissions (permission_id, binding_id, purpose, scope, state, identity_issuer, origin, notice_version, evidence_ref, occurred_at, valid_until)
         values ($1, $2, $3, 'conversation', $4, $5, 'contact', $6, $7, $8, case when $4 = 'granted' then clock_timestamp() + make_interval(secs => $9::double precision / 1000) end)`,
        [randomUUID(), b.binding_id, e.purpose, e.decision, b.issuer ?? null, e.noticeVersion, e.eventId, e.occurredAt, validForMs]);
      return { outcome: 'recorded', ended };
    });
  }

  endOnIdentityChange(channel: string, conversationKey: string, account: { readonly issuer: string; readonly ref: string } | null, at: string): Promise<EndedDataUse | null> {
    return withTransaction(this.#pool, async (db) => {
      const b = (await db.query<Row>(
        `select binding_id, task_id from channel_conversation_bindings
          where channel = $1 and conversation_key = $2 and status = 'open' and (verified_account_issuer, verified_account_ref) is distinct from ($3::text, $4::text) for update`,
        [channel, conversationKey, account?.issuer ?? null, account?.ref ?? null])).rows[0];
      if (!b) return null;
      const live = (await db.query<Row>(
        `select purpose from (select distinct on (purpose) purpose, state from data_use_permissions where binding_id = $1 order by purpose, seq desc) p where state = 'granted'`, [b.binding_id])).rows;
      if (live.length === 0) return null;
      for (const { purpose } of live) {
        const id = randomUUID();
        await db.query(
          `insert into data_use_permissions (permission_id, binding_id, purpose, scope, state, origin, evidence_ref, occurred_at) values ($1, $2, $3, 'conversation', 'revoked', 'identity_change', $4, $5)`,
          [id, b.binding_id, purpose, `identity:${id}`, at]);
      }
      return { bindingId: b.binding_id as string, taskId: (b.task_id as string | null) ?? null };
    });
  }

  factsByTask(taskId: string, purpose: DataUsePurpose): Promise<DataUseFacts | null> {
    return this.#facts('b.task_id = $1', [taskId, purpose]);
  }

  factsByConversation(channel: string, conversationKey: string, purpose: DataUsePurpose): Promise<DataUseFacts | null> {
    return this.#facts(`b.channel = $1 and b.conversation_key = $3 and b.status = 'open'`, [channel, purpose, conversationKey]);
  }

  async #facts(where: string, params: string[]): Promise<DataUseFacts | null> {
    const r = (await query<Row>(
      this.#pool,
      `select b.channel, b.recipient_ref, b.status, b.verified_account_issuer, b.verified_account_ref, b.verified_account_hint, b.verified_account_until,
              p.permission_id, p.state, p.identity_issuer, p.notice_version, p.valid_until
         from channel_conversation_bindings b
         left join lateral (select * from data_use_permissions d where d.binding_id = b.binding_id and d.purpose = $2 order by d.seq desc limit 1) p on true
        where ${where}`, params)).rows[0];
    if (!r) return null;
    return {
      channel: r.channel as string, conversationRef: r.recipient_ref as string, open: r.status === 'open',
      account: r.verified_account_ref === null ? null : { issuer: r.verified_account_issuer as string, ref: r.verified_account_ref as string, hint: r.verified_account_hint as string, until: iso(r.verified_account_until) },
      latest: r.permission_id === null ? null
        : { permissionId: r.permission_id as string, state: r.state as 'granted', identityIssuer: (r.identity_issuer as string | null) ?? null, noticeVersion: (r.notice_version as string | null) ?? null, validUntil: r.valid_until ? iso(r.valid_until) : null },
    };
  }
}
