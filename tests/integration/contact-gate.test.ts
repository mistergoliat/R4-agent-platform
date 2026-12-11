import { afterEach, describe, expect, it } from 'vitest';
import type { ModelRequest } from '@r4/model-gateway';
import { SALES_OPT_OUT, SALES_QUOTE_OPT_OUT_LINE, interestFollowUpText } from '@r4-sales/agent/production';
import { LiveOpsTestbed, say } from '../support/live-ops.js';
import { freezeTemporalClock } from '../support/temporal.js';

/**
 * ADR-055 C1 over PostgreSQL and the real gateway composition: opt-out words decided at ingress without the model,
 * and the quote follow-up sweep observed (decides and records, sends nothing).
 */
const CUSTOMER = '56944446666';
let bed: LiveOpsTestbed | null = null;
afterEach(async () => {
  await bed?.close();
  bed = null;
});
const start = async (mode: string | null = 'observe') => (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, ...(mode ? { env: { R4_PROD_CONTACT_MODE: mode } } : {}) }));
const outbound = (b: LiveOpsTestbed) => b.rows<{ origin: string; body: string | null; status: string }>('select origin, body, status from outbound_messages order by created_at');

describe('opt-out at ingress', () => {
  it('in a live case: recorded, the agent is not woken, the fixed confirmation goes out; the next message wakes it as usual', async () => {
    const b = await start();
    b.next(say('Hola, ¿en qué te ayudo?'));
    await b.customer(CUSTOMER, 'w1', 'hola');
    await b.runAgent();
    await b.deliver();
    const calls = b.model.requests.length;
    await b.customer(CUSTOMER, 'w2', '¡BAJA!');
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls);
    expect((await outbound(b)).at(-1)).toMatchObject({ origin: 'platform', body: SALES_OPT_OUT.confirmation, status: 'pending' });
    expect(await b.rows('select source from contact_opt_outs')).toEqual([{ source: 'contact_keyword' }]);
    expect(await b.rows<{ disposition: string }>(`select disposition from inbound_events where provider_event_id = 'w2'`)).toEqual([{ disposition: 'opt_out' }]);
    // The same event again is one input and one notice.
    await b.customer(CUSTOMER, 'w2', '¡BAJA!');
    expect((await outbound(b)).filter((o) => o.body === SALES_OPT_OUT.confirmation)).toHaveLength(1);
    b.next(say('Claro, te ayudo.'));
    await b.customer(CUSTOMER, 'w3', '¿tienen discos?');
    await b.runAgent();
    expect(b.model.requests.length).toBe(calls + 1);
  });

  it('opening a new case: the agent receives the frame instead of the words; without the contact mode nothing changes', async () => {
    const b = await start();
    let seen = '';
    b.next((request: ModelRequest) => ((seen = JSON.stringify(request)), say('Listo, no te escribiremos.')));
    await b.customer(CUSTOMER, 'w1', 'No me escriban');
    await b.runAgent();
    expect(seen).toContain('[r4:baja]');
    expect(seen).not.toContain('No me escriban');
    expect(await b.rows('select 1 from contact_opt_outs')).toHaveLength(1);
    await b.close();
    const off = await start(null);
    // (ADR-077) With the mode off the pack's own contact is off (no opt-out words, no source); only observed sources are swept.
    expect(await off.gateway.contact!.sweep()).toEqual({ sent: 0, observed: 0, stopped: 0, dropped: 0, failed: 0 });
    off.next(say('Hola.'));
    await off.customer(CUSTOMER, 'w1', 'BAJA');
    await off.runAgent();
    expect(await off.rows('select 1 from contact_opt_outs')).toHaveLength(0);
  });
});

describe('quote follow-up sweep (observe)', () => {
  // Tuesday 15:05 in Chile: S1 is due Wednesday from 09:05, inside hours.
  const LAST = new Date('2026-11-24T18:05:00.000Z');
  const H = 3_600_000;

  async function quoted(b: LiveOpsTestbed): Promise<string> {
    b.next(say('Te envío la cotización.'));
    await b.customer(CUSTOMER, 'w1', 'cotízame la barra', { timestamp: LAST.getTime() / 1000 });
    await b.runAgent();
    await b.deliver();
    const taskId = await b.taskOf(CUSTOMER);
    expect((await b.rows<{ at: Date }>('select last_inbound_at as at from channel_conversation_bindings where task_id = $1', [taskId]))[0]!.at).toEqual(LAST);
    await b.pool.query(`insert into sales.quote_v2_requests (execution_key, task_id, workspace_version, request, request_sha256) values ('k1', $1, 1, '{}', $2)`, [taskId, 'a'.repeat(64)]);
    await b.pool.query(
      `insert into sales.quote_v2_issued (execution_key, task_id, quote_id, quote_number, issued_at, valid_through_local_date, valid_until_exclusive, pdf_sha256, byte_length, document_verification)
       values ('k1', $1, '0199aaaa-0000-7000-8000-000000000001', 'PC-000900', $2, '2026-12-03', '2026-12-04T03:00:00Z', $3, 10, 'verified')`,
      [taskId, new Date(LAST.getTime() + 60_000), 'b'.repeat(64)],
    );
    return taskId;
  }
  const decisions = (b: LiveOpsTestbed) => b.rows<{ source_ref: string; mode: string; outcome: string; rule: string; text: string; template: unknown; outbound_id: string | null }>('select source_ref, mode, outcome, rule, text, template, outbound_id from contact_decisions order by decided_at');

  it('S1 at 19 h is decided once observed with its text and nothing is enqueued; S2 (the template) 3 days later', async () => {
    const b = await start();
    await quoted(b);
    const before = (await outbound(b)).length;
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 17 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 0 });
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 19 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 1, failed: 0 });
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 0 });
    expect(await decisions(b)).toEqual([expect.objectContaining({ source_ref: 'sales.quote-followup:0199aaaa-0000-7000-8000-000000000001:1', mode: 'observe', outcome: 'send', rule: 'allowed', outbound_id: null })]);
    expect((await decisions(b))[0]!.text).toContain('PC-000900');
    expect((await outbound(b)).length).toBe(before);
    // Saturday 10:05: 3 days after S1.
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + (19 + 72) * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 1 });
    expect((await decisions(b))[1]).toMatchObject({ source_ref: 'sales.quote-followup:0199aaaa-0000-7000-8000-000000000001:2', outcome: 'send', template: { name: 'seguimiento_cotizacion_v2', language: 'es', parameters: ['PC-000900'] } });
    expect((await outbound(b)).length).toBe(before);
  });

  it('an opted-out contact is stopped, once', async () => {
    const b = await start();
    const taskId = await quoted(b);
    await b.pool.query(`insert into contact_opt_outs (channel, conversation_key, source) select channel, conversation_key, 'operator' from channel_conversation_bindings where task_id = $1`, [taskId]);
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 19 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ stopped: 1 });
    expect((await decisions(b))[0]).toMatchObject({ outcome: 'stopped', rule: 'opt_out' });
    expect(await b.gateway.contact!.sweep()).toMatchObject({ stopped: 0 });
  });
});

describe('interest follow-up sweep (ADR-077 T3: observed only, even with the gate active)', () => {
  // Tuesday 15:05 in Chile: the follow-up is due Wednesday from 09:05, inside hours.
  const LAST = new Date('2026-11-24T18:05:00.000Z');
  const H = 3_600_000;
  const PRODUCT: [string, unknown] = ['catalog.get_product_context', { status: 'found', productKey: 'k1', facts: { name: 'Rack Uno' } }];
  const observe = (b: LiveOpsTestbed, taskId: string, n: number, [capabilityId, payload]: [string, unknown]) =>
    b.pool.query(
      `insert into observations (observation_id, task_id, agent_id, source_kind, capability_id, capability_version, invocation_id, outcome, payload, observed_at, provenance, correlation_id)
         values ($1, $2, 'sales', 'capability', $3, 1, $4, 'succeeded', $5::jsonb, $6, '{}'::jsonb, 'test')`,
      ['0199bbbb-0000-7000-8000-00000000000' + n, taskId, capabilityId, '0199cccc-0000-7000-8000-00000000000' + n, JSON.stringify(payload), LAST],
    );

  async function conversation(b: LiveOpsTestbed, reads: readonly [string, unknown][]): Promise<string> {
    b.next(say('Sí, tenemos racks.'));
    await b.customer(CUSTOMER, 'w1', '¿tienen racks?', { timestamp: LAST.getTime() / 1000 });
    await b.runAgent();
    await b.deliver();
    const taskId = await b.taskOf(CUSTOMER);
    for (const [i, r] of reads.entries()) await observe(b, taskId, i, r);
    return taskId;
  }
  const decisions = (b: LiveOpsTestbed) => b.rows<{ source_ref: string; mode: string; outcome: string; text: string; outbound_id: string | null }>('select source_ref, mode, outcome, text, outbound_id from contact_decisions order by decided_at, source_ref');

  it('a product seen and no quote: decided once at 19 h, recorded in observe with the reference text, nothing enqueued', async () => {
    const b = await start('active');
    const taskId = await conversation(b, [PRODUCT]);
    const before = (await outbound(b)).length;
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 17 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 0, sent: 0 });
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 19 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 1, sent: 0, failed: 0 });
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 0, sent: 0 });
    expect(await decisions(b)).toEqual([{ source_ref: 'sales.interest-followup:' + taskId, mode: 'observe', outcome: 'send', text: interestFollowUpText('frio', 'Rack Uno'), outbound_id: null }]);
    expect((await outbound(b)).length).toBe(before);
  });

  it('it needs no contact mode: with R4_PROD_CONTACT_MODE off the follow-up is still observed, and opt-out words stay off', async () => {
    const b = await start(null);
    const taskId = await conversation(b, [PRODUCT]);
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 19 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 1, sent: 0, failed: 0 });
    expect((await decisions(b)).map((d) => [d.source_ref, d.mode, d.outbound_id])).toEqual([['sales.interest-followup:' + taskId, 'observe', null]]);
    b.next(say('¿Algo más?'));
    await b.customer(CUSTOMER, 'w2', 'BAJA');
    await b.runAgent();
    expect(await b.rows('select 1 from contact_opt_outs')).toHaveLength(0);
  });

  it('no product seen: no decision; with a quote: only the quote sequence decides', async () => {
    const b = await start('active');
    const taskId = await conversation(b, []);
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 19 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ observed: 0, sent: 0 });
    expect(await decisions(b)).toEqual([]);
    await observe(b, taskId, 9, PRODUCT);
    await b.pool.query("insert into sales.quote_v2_requests (execution_key, task_id, workspace_version, request, request_sha256) values ('k1', $1, 1, '{}', $2)", [taskId, 'a'.repeat(64)]);
    await b.pool.query(
      "insert into sales.quote_v2_issued (execution_key, task_id, quote_id, quote_number, issued_at, valid_through_local_date, valid_until_exclusive, pdf_sha256, byte_length, document_verification) values ('k1', $1, '0199aaaa-0000-7000-8000-000000000001', 'PC-000900', $2, '2026-12-03', '2026-12-04T03:00:00Z', $3, 10, 'verified')",
      [taskId, new Date(LAST.getTime() + 60_000), 'b'.repeat(64)],
    );
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 1, observed: 0 });
    expect((await decisions(b)).map((d) => d.source_ref)).toEqual(['sales.quote-followup:0199aaaa-0000-7000-8000-000000000001:1']);
  });
});

describe('interest follow-up that sends (ADR-077 T4, R4_PROD_INTEREST_FOLLOWUP_MODE=active)', () => {
  // Tuesday 15:05 in Chile, ahead of the real clock (the turn's task writes must not go back in time): the follow-up
  // is due Wednesday from 09:05, inside hours.
  const LAST = new Date('2027-01-12T18:05:00.000Z');
  const H = 3_600_000;
  const T4 = { R4_PROD_CONTACT_MODE: 'active', R4_PROD_INTEREST_FOLLOWUP_MODE: 'active' };
  const PRODUCT: [string, unknown] = ['catalog.get_product_context', { status: 'found', productKey: 'k1', facts: { name: 'Rack Uno' } }];
  const startT4 = async (env: Record<string, string> = T4) => (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env }));
  const observe = (b: LiveOpsTestbed, taskId: string, n: number, [capabilityId, payload]: [string, unknown]) =>
    b.pool.query(
      `insert into observations (observation_id, task_id, agent_id, source_kind, capability_id, capability_version, invocation_id, outcome, payload, observed_at, provenance, correlation_id)
         values ($1, $2, 'sales', 'capability', $3, 1, $4, 'succeeded', $5::jsonb, $6, '{}'::jsonb, 'test')`,
      ['0199dddd-0000-7000-8000-00000000000' + n, taskId, capabilityId, '0199eeee-0000-7000-8000-00000000000' + n, JSON.stringify(payload), LAST],
    );
  async function conversation(b: LiveOpsTestbed, reads: readonly [string, unknown][] = [PRODUCT]): Promise<string> {
    b.next(say('Sí, tenemos racks.'));
    await b.customer(CUSTOMER, 'w1', '¿tienen racks?');
    await b.runAgent();
    await b.deliver();
    const taskId = await b.taskOf(CUSTOMER);
    await b.pool.query('update channel_conversation_bindings set last_inbound_at = $1', [LAST]);
    for (const [i, r] of reads.entries()) await observe(b, taskId, i, r);
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 19 * H));
    return taskId;
  }
  const decisions = (b: LiveOpsTestbed) => b.rows<{ mode: string; outcome: string; rule: string; text: string; outbound_id: string | null }>('select mode, outcome, rule, text, outbound_id from contact_decisions order by decided_at');
  const turnInputs = (b: LiveOpsTestbed) => b.rows<{ external_key: string; actor_kind: string }>(`select external_key, actor_kind from task_inputs where source_ref = 'r4:contact-turn'`);
  // The delivery gate reads the provider window on the real clock, behind LAST: the window is open for it.
  const deliverNow = (b: LiveOpsTestbed) => b.deliver();
  const REPLY = 'Hola, ¿te quedó alguna duda sobre el Rack Uno?';

  it('the agent writes it in its own turn; its reply is held, checked and sent with the opt-out line, once, also across a restart; the turn is a counted run', async () => {
    const b = await startT4();
    const taskId = await conversation(b);
    const runs = (await b.rows<{ n: number }>(`select count(*)::int as n from agent_runs where agent_id = 'sales'`))[0]!.n;
    expect(await b.gateway.contact!.sweep()).toEqual({ sent: 0, observed: 0, stopped: 0, dropped: 0, failed: 0 });
    expect(await turnInputs(b)).toEqual([{ external_key: 'sales.interest-followup:' + taskId, actor_kind: 'system' }]);
    expect(await decisions(b)).toEqual([]);
    let seen = '';
    b.next((request: ModelRequest) => ((seen = JSON.stringify(request)), say(REPLY)));
    await b.runAgent();
    expect(seen).toContain('[r4:seguimiento] El cliente vio Rack Uno');
    const sends = b.provider.sends.length;
    await deliverNow(b);
    expect(b.provider.sends.length).toBe(sends);
    expect(await b.rows(`select 1 from outbound_messages where task_id = $1 and origin = 'agent' and status = 'pending'`, [taskId])).toEqual([]);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 1, failed: 0 });
    const text = `${REPLY}\n${SALES_QUOTE_OPT_OUT_LINE}`;
    expect(await decisions(b)).toEqual([expect.objectContaining({ mode: 'active', outcome: 'send', rule: 'allowed', text })]);
    await deliverNow(b);
    expect(b.provider.sends.slice(sends).map((s) => s.text)).toEqual([text]);
    // Once: neither the next sweep nor a restarted gateway sends it again.
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, failed: 0 });
    await b.redeployGatewayEnv({});
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, failed: 0 });
    await deliverNow(b);
    expect(b.provider.sends.length).toBe(sends + 1);
    // Cost: one more run of the conversation's agent, with the tokens every spend reading sums.
    expect((await b.rows<{ n: number }>(`select count(*)::int as n from agent_runs where agent_id = 'sales'`))[0]!.n).toBe(runs + 1);
  });

  it('a reply with a price is not sent: the reference text goes instead', async () => {
    const b = await startT4();
    const taskId = await conversation(b);
    await b.gateway.contact!.sweep();
    b.next(say('El Rack Uno sale $399.990, ¿te lo dejo?'));
    await b.runAgent();
    await b.gateway.contact!.sweep();
    expect((await decisions(b))[0]).toMatchObject({ outcome: 'send', rule: 'reference', text: interestFollowUpText('frio', 'Rack Uno') });
    const sends = b.provider.sends.length;
    await deliverNow(b);
    expect(b.provider.sends.slice(sends).map((s) => s.text)).toEqual([interestFollowUpText('frio', 'Rack Uno')]);
    expect(await b.rows(`select origin from outbound_messages where task_id = $1 and origin = 'agent' and body is not null`, [taskId])).toEqual([]);
  });

  it('the model fails: no technical-failure notice, the reference text goes as soon as the failure is known', async () => {
    const b = await startT4();
    await conversation(b);
    await b.gateway.contact!.sweep();
    b.next({ type: 'provider_error', retryable: false, message: 'down' });
    await b.runAgent();
    const sends = b.provider.sends.length;
    await deliverNow(b);
    expect(b.provider.sends.length).toBe(sends);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 1, failed: 0 });
    expect((await decisions(b))[0]).toMatchObject({ outcome: 'send', rule: 'reference' });
    // It rides on the platform hold the failure left (ADR-041's slot), so it goes while no person took the conversation.
    expect(await b.rows(`select origin, human_request_id is not null as on_hold from outbound_messages where body = $1`, [interestFollowUpText('frio', 'Rack Uno')])).toEqual([{ origin: 'platform', on_hold: true }]);
    await deliverNow(b);
    expect(b.provider.sends.slice(sends).map((s) => s.text)).toEqual([interestFollowUpText('frio', 'Rack Uno')]);
  });

  it('the contact writes before it is resolved: nothing of the turn goes, the reason is recorded, the new message is answered as usual', async () => {
    const b = await startT4();
    await conversation(b);
    await b.gateway.contact!.sweep();
    b.next(say(REPLY));
    await b.runAgent();
    b.next(say('¡Genial! ¿Qué te gustaría saber?'));
    await b.customer(CUSTOMER, 'w2', 'hola, sí');
    await b.runAgent();
    const sends = b.provider.sends.length;
    await deliverNow(b);
    expect(b.provider.sends.slice(sends).map((s) => s.text)).toEqual(['¡Genial! ¿Qué te gustaría saber?']);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ dropped: 1, sent: 0 });
    expect((await decisions(b))[0]).toMatchObject({ outcome: 'dropped', rule: 'contact_wrote', outbound_id: null });
    await deliverNow(b);
    expect(b.provider.sends.length).toBe(sends + 1);
  });

  it('after-sales or a person in the case: never a turn, never a decision (fail closed)', async () => {
    const b = await startT4();
    await conversation(b, [PRODUCT, ['customer.get_purchase_history', { items: [] }]]);
    expect(await b.gateway.contact!.sweep()).toMatchObject({ sent: 0, observed: 0 });
    expect(await turnInputs(b)).toEqual([]);
    await b.close();
    const p = await startT4();
    const taskId = await conversation(p);
    await p.pool.query(
      `insert into human_requests (request_id, task_id, kind, status, human_ref, payload, created_at, updated_at, correlation_id)
       values ('0199ffff-0000-7000-8000-000000000001', $1, 'handoff', 'released', 'op-1', '{}'::jsonb, $2, $2, 'test')`,
      [taskId, LAST],
    );
    expect(await p.gateway.contact!.sweep()).toMatchObject({ sent: 0, observed: 0 });
    expect(await turnInputs(p)).toEqual([]);
    expect(await decisions(p)).toEqual([]);
  });

  it('outside the window or past 23 h 30: no turn and nothing sent, the reason recorded; an opt-out stops it before any model call', async () => {
    const b = await startT4();
    await conversation(b);
    await freezeTemporalClock(b.pool, new Date(LAST.getTime() + 23.75 * H));
    expect(await b.gateway.contact!.sweep()).toMatchObject({ dropped: 1 });
    expect((await decisions(b))[0]).toMatchObject({ outcome: 'dropped', rule: 'deadline' });
    expect(await turnInputs(b)).toEqual([]);
    await b.close();
    const o = await startT4();
    const taskId = await conversation(o);
    await o.pool.query(`insert into contact_opt_outs (channel, conversation_key, source) select channel, conversation_key, 'operator' from channel_conversation_bindings where task_id = $1`, [taskId]);
    const calls = o.model.requests.length;
    expect(await o.gateway.contact!.sweep()).toMatchObject({ stopped: 1 });
    expect(await turnInputs(o)).toEqual([]);
    expect(o.model.requests.length).toBe(calls);
  });

  it('flag off, or the contact gate off: exactly T3 (observed, no turn); an interest flag alone sends nothing', async () => {
    for (const env of [{ R4_PROD_CONTACT_MODE: 'active' }, { R4_PROD_INTEREST_FOLLOWUP_MODE: 'active' }, { R4_PROD_CONTACT_MODE: 'observe', R4_PROD_INTEREST_FOLLOWUP_MODE: 'active' }]) {
      const b = await startT4(env);
      await conversation(b);
      expect(await b.gateway.contact!.sweep(), JSON.stringify(env)).toMatchObject({ observed: 1, sent: 0, failed: 0 });
      expect(await turnInputs(b)).toEqual([]);
      expect((await decisions(b))[0]).toMatchObject({ mode: 'observe', text: interestFollowUpText('frio', 'Rack Uno'), outbound_id: null });
      await b.close();
      bed = null;
    }
  });
});
