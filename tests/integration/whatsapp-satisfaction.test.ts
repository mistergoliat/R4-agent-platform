import { afterEach, describe, expect, it } from 'vitest';
import { notification } from '@r4-adapters/whatsapp-cloud/testing';
import { SALES_FEEDBACK_REPLIES, SATISFACTION_QUESTION, composeSalesGateway } from '@r4-sales/agent/production';
import { loadProductionConfig } from '@r4/live-ops';
import { CANARY_PHONE_ID, LiveOpsTestbed, OPERATOR, say } from '../support/live-ops.js';
import { freezeTemporalClock } from '../support/temporal.js';

/**
 * ADR-067 S3 over PostgreSQL and the real WhatsApp gateway composition: «¿Cómo te atendimos?» 30 minutes after the
 * last reply through the contact gate (ADR-055), as reply buttons; a tap is a rating (never a message for Pesín); the
 * comment after «Más o menos» or «Mal» is kept with it.
 */
const CUSTOMER = '56944447777';
// A Tuesday 18:05 UTC (15:05 or 14:05 in Chile: inside service hours) at least a week ahead. The temporal clock is frozen
// there: a frozen clock behind the wall clock would date task updates before their creation.
const T0 = (() => {
  const d = new Date(Date.now() + 7 * 86_400_000);
  d.setUTCHours(18, 5, 0, 0);
  d.setUTCDate(d.getUTCDate() + ((9 - d.getUTCDay()) % 7));
  return d;
})();
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const ON = { R4_PROD_CONTACT_MODE: 'active', R4_SALES_WHATSAPP_SATISFACTION: 'enabled' };

let bed: LiveOpsTestbed | null = null;
afterEach(async () => {
  await bed?.close();
  bed = null;
});
const start = async (env: Record<string, string> = ON) => (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env }));

/**
 * A case where the customer wrote at T0 + `wroteAt` minutes (default − 60) and Pesín's reply was accepted at T0 − 35 min;
 * the temporal clock at T0.
 */
async function replied(b: LiveOpsTestbed, wroteAt = -60): Promise<string> {
  b.next(say('Sí, tenemos discos olímpicos.'));
  await b.customer(CUSTOMER, 'w1', '¿tienen discos?', { timestamp: seconds(wroteAt) });
  await b.runAgent();
  await b.deliver();
  const taskId = await b.taskOf(CUSTOMER);
  const accepted = await b.pool.query(
    `update outbound_messages set status = 'accepted', cancel_reason = null, provider_message_id = 'wamid.reply', dispatched_at = $2, accepted_at = $2 where task_id = $1 and origin = 'agent'`,
    [taskId, at(-35)],
  );
  expect(accepted.rowCount).toBe(1);
  await freezeTemporalClock(b.pool, T0);
  return taskId;
}
const decisions = (b: LiveOpsTestbed) => b.rows<{ source_ref: string; purpose: string; mode: string; outcome: string; rule: string; outbound_id: string | null }>(
  `select source_ref, purpose, mode, outcome, rule, outbound_id from contact_decisions where source_ref like 'sales.satisfaction:%' order by decided_at`,
);
const notices = (b: LiveOpsTestbed, taskId: string) => b.rows<{ body: string; reply_buttons: unknown; notice_key: string }>(
  `select body, reply_buttons, notice_key from outbound_messages where task_id = $1 and origin = 'platform' order by created_at, notice_key`, [taskId],
);
const tap = (b: LiveOpsTestbed, id: string, value: string, timestamp: number) =>
  b.webhook(notification(CANARY_PHONE_ID, { messages: [{ id, from: CUSTOMER, type: 'interactive', timestamp, buttonReply: { id: `feedback:${value}`, title: value } }] }));
const feedback = (b: LiveOpsTestbed) => b.rows<{ task_id: string; channel: string; scope: string; value: string; comment: string | null; event_id: string }>(
  'select task_id, channel, scope, value, comment, event_id from customer_feedback order by occurred_at, received_at',
);
/** Provider (epoch-seconds) time at T0 + `minutes`. */
const seconds = (minutes: number) => at(minutes).getTime() / 1000;

describe('the question', () => {
  it('due 30 minutes after the last reply: sent once as reply buttons; a duplicate tick, a later sweep or a restarted gateway never send it again', async () => {
    const b = await start();
    const taskId = await replied(b);
    await freezeTemporalClock(b.pool, at(-6));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0 });
    await freezeTemporalClock(b.pool, T0);
    const [one, two] = await Promise.all([b.gateway.contact!.sweep(), b.gateway.contact!.sweep()]);
    expect(one.sent + two.sent).toBe(1);
    expect(await decisions(b)).toEqual([{ source_ref: `sales.satisfaction:${taskId}`, purpose: 'encuesta', mode: 'active', outcome: 'send', rule: 'allowed', outbound_id: expect.any(String) }]);
    expect(await notices(b, taskId)).toEqual([{
      body: SATISFACTION_QUESTION, notice_key: `sales.satisfaction:${taskId}`,
      reply_buttons: [{ id: 'feedback:bien', title: 'Bien' }, { id: 'feedback:mas_o_menos', title: 'Más o menos' }, { id: 'feedback:mal', title: 'Mal' }],
    }]);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0 });
    await b.redeployGatewayEnv({});
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, failed: 0 });
    const before = b.provider.sends.length;
    await b.deliver();
    expect(b.provider.sends.slice(before)).toEqual([expect.objectContaining({ to: CUSTOMER, text: SATISFACTION_QUESTION, buttons: [{ id: 'feedback:bien', title: 'Bien' }, { id: 'feedback:mas_o_menos', title: 'Más o menos' }, { id: 'feedback:mal', title: 'Mal' }] })]);
  });

  it('not sent: the customer wrote again; a person took the case; a quote was issued (its follow-up goes first)', async () => {
    const b = await start();
    await replied(b);
    expect((await b.customer(CUSTOMER, 'w2', 'y también barras', { timestamp: seconds(-33) })).status).toBe(200);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, observed: 0 });
    await b.close();

    const c = (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env: ON }));
    const taken = await replied(c);
    await c.api.temporal.takeOver(taken, { responseKey: 'takeover-1', note: 'Un ejecutivo toma la conversación.' }, OPERATOR);
    expect(await c.gateway.contact!.sweep()).toMatchObject({ sent: 0 });
    expect(await decisions(c)).toEqual([]);
    await c.close();

    const d = (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env: ON }));
    const quoted = await replied(d);
    await d.pool.query(`insert into sales.quote_v2_requests (execution_key, task_id, workspace_version, request, request_sha256) values ('k1', $1, 1, '{}', $2)`, [quoted, 'a'.repeat(64)]);
    await d.pool.query(
      `insert into sales.quote_v2_issued (execution_key, task_id, quote_id, quote_number, issued_at, valid_through_local_date, valid_until_exclusive, pdf_sha256, byte_length, document_verification)
       values ('k1', $1, '0199aaaa-0000-7000-8000-000000000001', 'PC-000900', $2, '2026-12-03', '2026-12-04T03:00:00Z', $3, 10, 'verified')`,
      [quoted, at(-40), 'b'.repeat(64)],
    );
    expect(await d.gateway.contact!.sweep()).toMatchObject({ sent: 0 });
    expect(await decisions(d)).toEqual([]);
  });

  it('the gate decides: the contact cap holds it until it is dropped; an opted-out customer and a closed 24 h window stop it', async () => {
    const b = await start();
    const taskId = await replied(b);
    const [binding] = await b.rows<{ channel: string; conversation_key: string }>('select channel, conversation_key from channel_conversation_bindings where task_id = $1', [taskId]);
    await b.pool.query(
      `insert into contact_decisions (source_ref, purpose, channel, conversation_key, task_id, mode, outcome, rule, rules_version, text, decided_at)
       values ('test:earlier', 'seguimiento', $1, $2, $3, 'active', 'send', 'allowed', 'sales-contact@1', 'antes', $4)`,
      [binding!.channel, binding!.conversation_key, taskId, at(-24 * 60)],
    );
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, dropped: 0 });
    expect(await decisions(b)).toEqual([]);
    await freezeTemporalClock(b.pool, at(120));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, dropped: 1 });
    expect(await decisions(b)).toEqual([expect.objectContaining({ outcome: 'dropped', rule: 'gap', outbound_id: null })]);
    expect(await notices(b, taskId)).toEqual([]);
    await b.close();

    const c = (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env: ON }));
    const optedOut = await replied(c);
    await c.pool.query(`insert into contact_opt_outs (channel, conversation_key, source) select channel, conversation_key, 'operator' from channel_conversation_bindings where task_id = $1`, [optedOut]);
    expect(await c.gateway.contact!.sweep()).toMatchObject({ stopped: 1, sent: 0 });
    expect(await decisions(c)).toEqual([expect.objectContaining({ outcome: 'stopped', rule: 'opt_out' })]);
    await c.close();

    const d = (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env: ON }));
    // The customer last wrote 25 h ago (a person answered later): the free-text window is closed.
    const late = await replied(d, -25 * 60);
    expect(await d.gateway.contact!.sweep()).toMatchObject({ stopped: 1, sent: 0 });
    expect(await decisions(d)).toEqual([expect.objectContaining({ outcome: 'stopped', rule: 'channel', outbound_id: null })]);
    expect(await notices(d, late)).toEqual([]);
  });

  it('with the gate in observe it is decided and recorded, never enqueued; with the flag off (or without the gate) nothing changes', async () => {
    const b = await start({ R4_PROD_CONTACT_MODE: 'observe', R4_SALES_WHATSAPP_SATISFACTION: 'enabled' });
    const taskId = await replied(b);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 1, sent: 0 });
    expect(await decisions(b)).toEqual([expect.objectContaining({ mode: 'observe', outcome: 'send', outbound_id: null })]);
    expect(await notices(b, taskId)).toEqual([]);
    await b.close();

    const c = (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env: { R4_PROD_CONTACT_MODE: 'active' } }));
    const off = await replied(c);
    expect(await c.gateway.contact!.sweep()).toMatchObject({ sent: 0, observed: 0 });
    expect(await decisions(c)).toEqual([]);
    // A rating tap (never sent with the flag off) is only recorded, with no answer.
    expect((await tap(c, 'wamid.off', 'mal', seconds(5))).body).toMatchObject({ feedback: 1 });
    expect(await notices(c, off)).toEqual([]);

    const compose = (env: Record<string, string>) => {
      const all = { ...c.env, ...env };
      return composeSalesGateway({ pool: c.pool, production: loadProductionConfig(all), env: all }).describe.satisfaction;
    };
    expect(compose({})).toBe('off');
    expect(compose({ R4_SALES_WHATSAPP_SATISFACTION: 'disabled' })).toBe('off');
    expect(compose({ R4_SALES_WHATSAPP_SATISFACTION: 'enabled' })).toBe('active');
    // Without the gate the flag is ignored, never refused (turning the gate off stays a one-variable rollback).
    expect(compose({ R4_SALES_WHATSAPP_SATISFACTION: 'enabled', R4_PROD_CONTACT_MODE: 'off' })).toBe('ignored: needs R4_PROD_CONTACT_MODE');
  });
});

describe('the answer', () => {
  it('«Mal»: a rating, never a message for Pesín; the next text is its comment (kept, acknowledged, Pesín not woken); then Pesín answers again', async () => {
    const b = await start();
    const taskId = await replied(b);
    const calls = b.model.requests.length;
    const inputs = async () => (await b.rows('select 1 from task_inputs where task_id = $1', [taskId])).length;
    const inputsBefore = await inputs();
    const t = seconds(5);
    expect((await tap(b, 'wamid.tap1', 'mal', t)).body).toMatchObject({ feedback: 1, ingested: 0 });
    // A re-delivery of the tap is the same rating and the same answer.
    expect((await tap(b, 'wamid.tap1', 'mal', t)).body).toMatchObject({ feedback: 0 });
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls);
    expect(await inputs()).toBe(inputsBefore);
    expect(await feedback(b)).toEqual([{ task_id: taskId, channel: 'whatsapp', scope: 'conversation', value: 'mal', comment: null, event_id: 'wamid.tap1' }]);
    expect((await notices(b, taskId)).map((n) => [n.body, n.reply_buttons])).toEqual([[SALES_FEEDBACK_REPLIES.askComment, null]]);

    await b.customer(CUSTOMER, 'w-comment', '  Se demoraron mucho en responder  ', { timestamp: t + 40 });
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls);
    expect((await feedback(b)).at(-1)).toEqual({ task_id: taskId, channel: 'whatsapp', scope: 'conversation', value: 'mal', comment: 'Se demoraron mucho en responder', event_id: 'w-comment' });
    expect(await b.rows(`select disposition from inbound_events where provider_event_id = 'w-comment'`)).toEqual([{ disposition: 'feedback_comment' }]);
    expect((await notices(b, taskId)).map((n) => n.body)).toEqual([SALES_FEEDBACK_REPLIES.askComment, SALES_FEEDBACK_REPLIES.commentThanks]);
    // The same message again: one comment, one acknowledgement.
    await b.customer(CUSTOMER, 'w-comment', '  Se demoraron mucho en responder  ', { timestamp: t + 40 });
    expect((await feedback(b)).filter((f) => f.comment)).toHaveLength(1);
    expect(await notices(b, taskId)).toHaveLength(2);

    b.next(say('Claro, ¿qué necesitas?'));
    await b.customer(CUSTOMER, 'w-next', 'una consulta más', { timestamp: t + 80 });
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls + 1);
    expect(await b.rows(`select disposition from inbound_events where provider_event_id = 'w-next'`)).toEqual([{ disposition: 'autonomous' }]);
  });

  it('«Más o menos» past the comment window: the text is a message for Pesín, not a comment', async () => {
    const b = await start();
    const taskId = await replied(b);
    const t = seconds(5);
    await tap(b, 'wamid.tap2', 'mas_o_menos', t);
    expect((await notices(b, taskId)).map((n) => n.body)).toEqual([SALES_FEEDBACK_REPLIES.askComment]);
    const calls = b.model.requests.length;
    b.next(say('Te ayudo.'));
    await b.customer(CUSTOMER, 'w-late', 'quiero cotizar', { timestamp: t + SALES_FEEDBACK_REPLIES.commentWindowMs / 1000 + 1 });
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls + 1);
    expect((await feedback(b)).map((f) => [f.value, f.comment])).toEqual([['mas_o_menos', null]]);
  });

  it('«Bien»: a short thanks; the next text goes to Pesín as usual', async () => {
    const b = await start();
    const taskId = await replied(b);
    const t = seconds(5);
    await tap(b, 'wamid.tap3', 'bien', t);
    expect((await notices(b, taskId)).map((n) => n.body)).toEqual([SALES_FEEDBACK_REPLIES.thanks]);
    const calls = b.model.requests.length;
    b.next(say('¡Gracias a ti!'));
    await b.customer(CUSTOMER, 'w-after', 'gracias', { timestamp: t + 30 });
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls + 1);
    expect((await feedback(b)).map((f) => [f.value, f.comment])).toEqual([['bien', null]]);
  });
});
