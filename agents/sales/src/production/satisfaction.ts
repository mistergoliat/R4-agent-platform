import type pg from 'pg';
import { WHATSAPP_CHANNEL_ID } from '@r4-adapters/whatsapp-cloud';
import { feedbackReplyId, type ChannelIngressOptions, type ContactCandidate, type ContactSource, type ReplyButton } from '@r4/live-ops';

/**
 * (ADR-067 S3, owner's board «Cliente · valora la atención por WhatsApp», approved 2026-12-10) «¿Cómo te atendimos?»
 * on WhatsApp: ONE question per case, 30 minutes after the last reply (Pesín's or a person's) when the customer did not
 * write again, with three reply buttons. Amendment to D4: it goes as a free-form interactive message inside the 24 h
 * customer-service window, not as a Meta template; outside the window it is not sent. Fixed texts, never the model's.
 */
export const SATISFACTION_QUESTION = 'Una pregunta rápida: ¿cómo te atendimos hoy?';
export const SATISFACTION_BUTTONS: readonly ReplyButton[] = Object.freeze([
  { id: feedbackReplyId('bien'), title: 'Bien' },
  { id: feedbackReplyId('mas_o_menos'), title: 'Más o menos' },
  { id: feedbackReplyId('mal'), title: 'Mal' },
]);

const MINUTE = 60_000;
/** Due this long after the last reply; past `SATISFACTION_SLACK_MS` more (for example out of service hours) it is dropped. */
export const SATISFACTION_AFTER_MS = 30 * MINUTE;
export const SATISFACTION_SLACK_MS = 120 * MINUTE;

/**
 * The fixed answers to a tap, and the window in which the customer's next text is the comment of a «Más o menos» or
 * «Mal». The window is short on purpose: a text after it is a new message for Pesín, never swallowed as a comment.
 */
export const SALES_FEEDBACK_REPLIES: NonNullable<ChannelIngressOptions['feedbackReplies']> = Object.freeze({
  thanks: '¡Gracias por contarnos! Nos alegra haberte ayudado.',
  askComment: 'Gracias por decirnos. Si quieres, cuéntanos en un mensaje qué podríamos hacer mejor; si no, no hace falta responder.',
  commentThanks: 'Anotado. Lo revisa el equipo. ¡Gracias!',
  commentWindowMs: 120 * MINUTE,
});

export const satisfactionSourceRef = (taskId: string) => `sales.satisfaction:${taskId.toLowerCase()}`;

/** A case of the channel whose last reply went out after the customer's last message, with nothing in flight. */
export interface SatisfactionRow {
  readonly now: Date;
  readonly taskId: string;
  readonly channel: string;
  readonly conversationKey: string;
  readonly lastInboundAt: Date;
  /** When the last reply (Pesín's or a person's) was accepted by the provider. */
  readonly repliedAt: Date;
}

/**
 * The questions due now (pure): 30 minutes after the last reply, and only when the customer did not write after it.
 * Opt-out, a person on the case, the contact cap, service hours and the 24 h window are the gate's (ADR-055).
 */
export function planSatisfaction(rows: readonly SatisfactionRow[]): ContactCandidate[] {
  const out: ContactCandidate[] = [];
  for (const r of rows) {
    const due = r.repliedAt.getTime() + SATISFACTION_AFTER_MS;
    if (r.lastInboundAt.getTime() >= r.repliedAt.getTime() || r.now.getTime() < due) continue;
    const ref = satisfactionSourceRef(r.taskId);
    out.push({
      sourceRef: ref, purpose: 'encuesta', channel: r.channel, conversationKey: r.conversationKey, taskId: r.taskId, lastInboundAt: r.lastInboundAt,
      deadline: new Date(due + SATISFACTION_SLACK_MS), text: SATISFACTION_QUESTION, template: null, replyButtons: SATISFACTION_BUTTONS, noticeKey: ref,
    });
  }
  return out;
}

/**
 * (ADR-067 S3) Open, autonomous cases of the channel that wait for the customer with nothing in flight (no outbound
 * pending, no handoff or consultation requested or active, no action running), whose last reply is 30 minutes to 3 h
 * old (past 2 h 30 the gate records it `dropped`) and that have no decision yet: once per case. A case with a quote issued
 * in the follow-up horizon (10 days) never gets it: the quote follow-up owns the contact slot (owner's board). On the
 * temporal clock (`r4_now()`), like the other contact sources.
 */
export function salesSatisfactionSource(pool: pg.Pool, channel: string = WHATSAPP_CHANNEL_ID): ContactSource {
  return {
    async due(limit) {
      const r = await pool.query<{ now: Date; task_id: string; channel: string; conversation_key: string; last_inbound_at: Date; replied_at: Date }>(
        `select r4_now() as now, t.task_id, b.channel, b.conversation_key, b.last_inbound_at, r.replied_at
           from channel_conversation_bindings b
           join agent_tasks t on t.task_id = b.task_id
           cross join lateral (select max(o.accepted_at) as replied_at from outbound_messages o
                                where o.task_id = t.task_id and o.origin in ('agent', 'operator') and o.accepted_at is not null) r
          where b.channel = $1 and b.autonomy = 'autonomous' and b.status = 'open' and b.last_inbound_at is not null
            and r.replied_at > b.last_inbound_at
            and r.replied_at <= r4_now() - interval '30 minutes' and r.replied_at > r4_now() - interval '180 minutes'
            and t.status = 'waiting'
            and exists (select 1 from task_waits w where w.task_id = t.task_id and w.status = 'waiting' and w.kind = 'WAIT_FOR_INPUT')
            and not exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.status in ('pending', 'dispatching', 'unknown'))
            and not exists (select 1 from human_requests h where h.task_id = t.task_id and h.status in ('requested', 'active'))
            and not exists (select 1 from action_executions e where e.task_id = t.task_id and e.status not in ('succeeded', 'rejected', 'failed'))
            and not exists (select 1 from sales.quote_v2_issued i where i.task_id = t.task_id and i.issued_at > r4_now() - interval '10 days')
            and not exists (select 1 from contact_decisions d where d.source_ref = 'sales.satisfaction:' || t.task_id::text)
          order by r.replied_at
          limit $2`,
        [channel, limit],
      );
      const now = r.rows[0]?.now ?? (await pool.query<{ now: Date }>('select r4_now() as now')).rows[0]!.now;
      return {
        now,
        candidates: planSatisfaction(r.rows.map((x) => ({ now: x.now, taskId: x.task_id, channel: x.channel, conversationKey: x.conversation_key, lastInboundAt: x.last_inbound_at, repliedAt: x.replied_at }))),
      };
    },
  };
}

/** The gate decides `first`'s candidates before `second`'s in the same sweep: what goes first takes the contact slot. */
export function contactSources(first: ContactSource, second: ContactSource): ContactSource {
  return {
    async due(limit) {
      const a = await first.due(limit);
      const b = await second.due(Math.max(0, limit - a.candidates.length));
      // The later read's time decides: the first source's candidates are still due then.
      return { now: b.now, candidates: [...a.candidates, ...b.candidates] };
    },
  };
}

/** R4_SALES_WHATSAPP_SATISFACTION: `enabled` | `disabled` (default). Anything else refuses (fail closed). */
export function loadWhatsAppSatisfaction(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = (env.R4_SALES_WHATSAPP_SATISFACTION ?? 'disabled').trim();
  if (value !== 'enabled' && value !== 'disabled') throw new Error('R4_SALES_WHATSAPP_SATISFACTION must be enabled or disabled');
  return value === 'enabled';
}
