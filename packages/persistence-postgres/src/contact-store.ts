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
