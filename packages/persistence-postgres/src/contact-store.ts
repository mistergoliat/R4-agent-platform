import type { ContactDecisionRecord, ContactMode, ContactStore } from '@r4/live-ops';
import { query, type Pool } from './pool.js';

/** One decision of the contact gate, as an operator reads it: never the contact's key or address. */
export interface ContactDecisionView {
  readonly decidedAt: string;
  /** The source's own reference (opaque to Core): which message of which pack this was. */
  readonly sourceRef: string;
  readonly purpose: string;
  readonly channel: string;
  readonly taskId: string;
  readonly mode: ContactMode;
  readonly outcome: 'send' | 'stopped' | 'dropped';
  readonly rule: string;
  /** The version of the rules it was decided under (the pack's own label). */
  readonly rulesVersion: string;
  /** The text that went out, or would have (platform or pack text, never the contact's words). */
  readonly text: string;
  /** Whether a message was actually enqueued: false for every observed decision. */
  readonly enqueued: boolean;
}
export const CONTACT_DECISIONS_LIMIT = 500;

/** A contact with a message in the window, or an opt-out in force, with the parts of its address still known. */
export interface ContactActivityRow {
  readonly kind: 'conversation' | 'opt_out';
  readonly channel: string;
  /** The recipient of the contact's newest binding not redacted by retention; null when every binding is redacted. */
  readonly recipientRef: string | null;
  /** The newest address the contact left for reply notices on a binding not redacted by retention; null when none. */
  readonly noticeAddress: string | null;
  /** conversation: its newest message (inbound or outbound, any origin); opt_out: when the contact opted out. */
  readonly at: Date;
}

/**
 * Contacts with a message (inbound, or outbound of any origin) in the last `days` × 24 h of the temporal clock, plus
 * every opt-out in force whatever its age. Newest first; a contact with neither part of an address left is omitted.
 * ponytail: scans the bindings and outbound messages of the window (no created_at index on outbound); add one if it grows.
 */
const CONTACT_ACTIVITY = `
  with activity as (
    select 'conversation' as kind, channel, conversation_key, max(at) as at from (
      select channel, conversation_key, coalesce(last_inbound_at, created_at) as at from channel_conversation_bindings
       where coalesce(last_inbound_at, created_at) > $1::timestamptz - make_interval(days => $2)
      union all
      select b.channel, b.conversation_key, o.created_at from outbound_messages o join channel_conversation_bindings b on b.binding_id = o.binding_id
       where o.created_at > $1::timestamptz - make_interval(days => $2)
    ) m group by channel, conversation_key
    union all
    select 'opt_out', channel, conversation_key, opted_out_at from contact_opt_outs where revoked_at is null
  ), addresses as (
    select channel, conversation_key,
           (array_agg(recipient_ref order by created_at desc) filter (where redacted_at is null))[1] as recipient_ref,
           (array_agg(notice_address order by created_at desc) filter (where redacted_at is null and notice_address is not null))[1] as notice_address
      from channel_conversation_bindings
     where (channel, conversation_key) in (select channel, conversation_key from activity)
     group by channel, conversation_key
  )
  select a.kind, a.channel, d.recipient_ref, d.notice_address, a.at
    from activity a join addresses d using (channel, conversation_key)
   where d.recipient_ref is not null or d.notice_address is not null
   order by a.at desc, a.kind, a.channel`;

/** (ADR-055) Opt-outs and contact decisions (migration 0029). */
export class PostgresContactStore implements ContactStore {
  readonly #pool: Pool;
  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async optedOut(channel: string, conversationKey: string): Promise<boolean> {
    const r = await query(this.#pool, 'select 1 from contact_opt_outs where channel = $1 and conversation_key = $2 and revoked_at is null', [channel, conversationKey]);
    return (r.rowCount ?? 0) > 0;
  }

  async recordOptOut(command: { readonly channel: string; readonly conversationKey: string; readonly source: 'contact_keyword' | 'operator'; readonly inboundId: string | null }): Promise<boolean> {
    // A revoked opt-out is renewed by a new request; an active one stays as it was.
    const r = await query(
      this.#pool,
      `insert into contact_opt_outs (channel, conversation_key, source, inbound_id) values ($1, $2, $3, $4)
       on conflict (channel, conversation_key) do update set source = excluded.source, inbound_id = excluded.inbound_id, opted_out_at = clock_timestamp(), revoked_at = null, revoked_by = null
        where contact_opt_outs.revoked_at is not null`,
      [command.channel, command.conversationKey, command.source, command.inboundId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async sentSince(channel: string, conversationKey: string, mode: ContactMode, since: Date): Promise<Date[]> {
    const r = await query<{ decided_at: Date }>(
      this.#pool,
      `select decided_at from contact_decisions where channel = $1 and conversation_key = $2 and mode = $3 and outcome = 'send' and decided_at >= $4 order by decided_at`,
      [channel, conversationKey, mode, since],
    );
    return r.rows.map((row) => row.decided_at);
  }

  /**
   * The decisions of the last `days` × 24 h on the temporal clock (the clock they were decided on), newest first, at
   * most CONTACT_DECISIONS_LIMIT; `total` counts them all. Read-only, for the operator plane.
   */
  async decisions(days: number): Promise<{ windowDays: number; total: number; decisions: ContactDecisionView[] }> {
    const window = `decided_at > r4_now() - make_interval(days => $1)`;
    const total = (await query<{ n: number }>(this.#pool, `select count(*)::int as n from contact_decisions where ${window}`, [days])).rows[0]!.n;
    const r = await query<{ decided_at: Date; source_ref: string; purpose: string; channel: string; task_id: string; mode: ContactMode; outcome: ContactDecisionView['outcome']; rule: string; rules_version: string; text: string; outbound_id: string | null }>(
      this.#pool,
      `select decided_at, source_ref, purpose, channel, task_id, mode, outcome, rule, rules_version, text, outbound_id from contact_decisions
        where ${window} order by decided_at desc, decision_id limit $2`,
      [days, CONTACT_DECISIONS_LIMIT],
    );
    return {
      windowDays: days,
      total,
      decisions: r.rows.map((d) => ({
        decidedAt: d.decided_at.toISOString(), sourceRef: d.source_ref, purpose: d.purpose, channel: d.channel, taskId: d.task_id, mode: d.mode, outcome: d.outcome, rule: d.rule, rulesVersion: d.rules_version, text: d.text,
        enqueued: d.outbound_id !== null,
      })),
    };
  }

  /** Read-only: who is talking with the platform, or asked not to be written to (for a reader that keeps them out of other contact). */
  async activity(days: number): Promise<{ asOf: Date; rows: ContactActivityRow[] }> {
    const asOf = (await query<{ now: Date }>(this.#pool, 'select r4_now() as now')).rows[0]!.now;
    const r = await query<{ kind: ContactActivityRow['kind']; channel: string; recipient_ref: string | null; notice_address: string | null; at: Date }>(this.#pool, CONTACT_ACTIVITY, [asOf, days]);
    return { asOf, rows: r.rows.map((row) => ({ kind: row.kind, channel: row.channel, recipientRef: row.recipient_ref, noticeAddress: row.notice_address, at: row.at })) };
  }

  async recordDecision(d: ContactDecisionRecord): Promise<boolean> {
    const r = await query(
      this.#pool,
      `insert into contact_decisions (source_ref, purpose, channel, conversation_key, task_id, mode, outcome, rule, rules_version, text, template, outbound_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (source_ref) do nothing`,
      [d.sourceRef, d.purpose, d.channel, d.conversationKey, d.taskId, d.mode, d.outcome, d.rule, d.rulesVersion, d.text, d.template ? JSON.stringify(d.template) : null, d.outboundId],
    );
    return (r.rowCount ?? 0) > 0;
  }
}
