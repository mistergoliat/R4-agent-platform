import { afterEach, describe, expect, it } from 'vitest';
import type { ModelRequest } from '@r4/model-gateway';
import { initiativeResults, initiativeTotals } from '../../agents/sales/src/production/initiative-learning.js';
import { LiveOpsTestbed, say, waitInput } from '../support/live-ops.js';
import { freezeTemporalClock } from '../support/temporal.js';

/** ADR-086 over PostgreSQL and the real gateway and worker: what opens a turn of the agent's own, and what leaves it. */
const CUSTOMER = '56944447777';
// Tuesday 15:05 in Chile, ahead of the real clock (the turn's writes must not go back in time).
const LAST = new Date('2027-01-12T18:05:00.000Z');
const H = 3_600_000;
const at = (h: number) => new Date(LAST.getTime() + h * H);
let bed: LiveOpsTestbed | null = null;
afterEach(async () => {
  await bed?.close();
  bed = null;
});

async function conversation(env: Record<string, string> = {}): Promise<{ b: LiveOpsTestbed; taskId: string }> {
  const b = (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, env: { R4_PROD_CONTACT_MODE: 'active', R4_WEB_INITIATIVE: 'active', ...env } }));
  b.next(say('Sí, tenemos racks.'));
  await b.customer(CUSTOMER, 'w1', '¿tienen racks?');
  await b.runAgent();
  await b.deliver();
  const taskId = await b.taskOf(CUSTOMER);
  await b.pool.query('update channel_conversation_bindings set last_inbound_at = $1', [LAST]);
  await b.pool.query(
    `insert into observations (observation_id, task_id, agent_id, source_kind, capability_id, capability_version, invocation_id, outcome, payload, observed_at, provenance, correlation_id)
       values ('0199dddd-0000-7000-8000-000000000001', $1, 'sales', 'capability', 'catalog.get_product_context', 1, '0199eeee-0000-7000-8000-000000000001', 'succeeded', '{"facts":{"name":"Rack Uno"}}'::jsonb, $2, '{}'::jsonb, 'test')`,
    [taskId, LAST],
  );
  return { b, taskId };
}
const sweepAt = async (b: LiveOpsTestbed, h: number) => {
  await freezeTemporalClock(b.pool, at(h));
  return b.gateway.contact!.sweep();
};
const present = (b: LiveOpsTestbed, h: number) => b.pool.query(`update channel_conversation_bindings set presence = 'present', presence_at = $1`, [at(h)]);
const decisions = (b: LiveOpsTestbed) => b.rows<{ kind: string; outcome: string; rule: string; text: string }>(`select split_part(source_ref, ':', 3) as kind, outcome, rule, text from contact_decisions where mode = 'active' order by decided_at, source_ref`);
const turns = async (b: LiveOpsTestbed) => (await b.rows<{ kind: string }>(`select split_part(external_key, ':', 3) as kind from task_inputs where source_ref = 'r4:contact-turn' order by received_at`)).map((r) => r.kind);

describe('ADR-086: the agent takes the initiative', () => {
  it('a pause is prepared in silence; the visitor comes back and one checked message goes out, once', async () => {
    const { b } = await conversation();
    await sweepAt(b, 1);
    expect(await turns(b)).toEqual(['prepara']);
    let seen = '';
    b.next((request: ModelRequest) => ((seen = JSON.stringify(request)), say('Esto no debe salir.')));
    await b.runAgent();
    expect(seen).toContain('[r4:prepara]');
    const sends = b.provider.sends.length;
    await b.deliver();
    expect(await sweepAt(b, 1.02)).toMatchObject({ dropped: 1, sent: 0, failed: 0 });
    expect(await decisions(b)).toEqual([{ kind: 'prepara', outcome: 'dropped', rule: 'held', text: 'Esto no debe salir.' }]);

    await present(b, 18.4);
    await sweepAt(b, 18.5);
    expect(await turns(b)).toEqual(['prepara', 'vuelta']);
    b.next((request: ModelRequest) => ((seen = JSON.stringify(request)), say('Hola de nuevo. ¿Te ayudo a comparar el Rack Uno con otro?')));
    await b.runAgent();
    expect(seen).toContain('volvió a la tienda');
    expect(await sweepAt(b, 18.52)).toMatchObject({ sent: 1, failed: 0 });
    await b.deliver();
    expect(b.provider.sends.slice(sends).map((s) => s.text)).toEqual(['Hola de nuevo. ¿Te ayudo a comparar el Rack Uno con otro?']);
    // Part 5: what came of it. The silent preparation is no contact; a later message counts as an answer.
    const channel = (await b.rows<{ channel: string }>('select channel from channel_conversation_bindings'))[0]!.channel;
    expect(initiativeTotals(await initiativeResults(b.pool, channel, 14))).toEqual({ contactado: { conversations: 1, replied: 0, quoted: 0, optedOut: 0 } });
    // The frequency rule: nothing the next day, not even a model call.
    await sweepAt(b, 43);
    expect(await turns(b)).toEqual(['prepara', 'vuelta']);
    await b.pool.query('update channel_conversation_bindings set last_inbound_at = $1', [at(43.1)]);
    expect(initiativeTotals(await initiativeResults(b.pool, channel, 14)).contactado).toMatchObject({ replied: 1 });
  });

  it('silence is a valid answer: nothing goes out and the reason stays', async () => {
    const { b } = await conversation({ R4_WEB_INITIATIVE_PARTS: 'review' });
    await sweepAt(b, 20);
    expect(await turns(b)).toEqual(['dia']);
    b.next(waitInput());
    b.next(waitInput());
    await b.runAgent();
    const sends = b.provider.sends.length;
    expect(await sweepAt(b, 20.02)).toMatchObject({ dropped: 1, sent: 0, failed: 0 });
    expect(await decisions(b)).toEqual([{ kind: 'dia', outcome: 'dropped', rule: 'declined', text: 'waiting for the customer' }]);
    await b.deliver();
    expect(b.provider.sends.length).toBe(sends);
  });

  it('draft writes and never sends; the control group opens no turn; an opt-out stops it', async () => {
    const { b } = await conversation({ R4_WEB_INITIATIVE: 'draft', R4_WEB_INITIATIVE_PARTS: 'review' });
    await sweepAt(b, 20);
    b.next(say('¿Seguimos viendo el Rack Uno?'));
    await b.runAgent();
    await sweepAt(b, 20.02);
    expect(await decisions(b)).toEqual([{ kind: 'dia', outcome: 'dropped', rule: 'held', text: '¿Seguimos viendo el Rack Uno?' }]);
    await b.close();

    const control = (await conversation({ R4_WEB_INITIATIVE_PARTS: 'review', R4_WEB_INITIATIVE_HOLDOUT_PERCENT: '90' })).b;
    await sweepAt(control, 20);
    const key = (await control.rows<{ k: string }>('select conversation_key as k from channel_conversation_bindings'))[0]!.k;
    const held = Number.parseInt(key.slice(0, 8), 16) % 100 < 90;
    expect(await turns(control)).toEqual(held ? [] : ['dia']);
    expect((await decisions(control)).map((d) => d.rule)).toEqual(held ? ['control'] : []);
  });

  it('it consults the team while it prepares: quiet while the question is open, a turn of its own once it is answered', async () => {
    const { b } = await conversation({ R4_WEB_INITIATIVE_PARTS: 'prepare' });
    await sweepAt(b, 1);
    b.next({ type: 'structured', data: { type: 'request_consultation', question: '¿Se puede anclar el Rack Uno a tabiquería?', contextRefs: [], blocking: false } }, waitInput());
    await b.runAgent();
    await sweepAt(b, 1.02);
    expect((await decisions(b)).map((d) => d.rule)).toEqual(['held']);
    await sweepAt(b, 1.5);
    expect(await turns(b)).toEqual(['prepara']);
    const [question] = await b.rows<{ request_id: string }>(`select request_id from human_requests where kind = 'consultation' and status = 'requested'`);
    await b.api.temporal.respondHuman(question!.request_id, { responseKey: 'a1', outcome: 'answer', content: 'Sí, con pernos de expansión.' }, { humanRef: 'op-1', scopes: ['consultation.answer'], correlationId: 'test' });
    // The answer wakes the agent; nobody is waiting, so what it writes then stays held.
    b.next(say('Me confirmaron que sí.'));
    await b.runAgent();
    const sends = b.provider.sends.length;
    await b.deliver();
    expect(b.provider.sends.length).toBe(sends);
    let seen = '';
    await sweepAt(b, 1.6);
    expect(await turns(b)).toEqual(['prepara', 'equipo']);
    b.next((request: ModelRequest) => ((seen = JSON.stringify(request)), say('El equipo me confirmó que el Rack Uno se puede anclar a tabiquería. ¿Quieres que lo veamos?')));
    await b.runAgent();
    expect(seen).toContain('El equipo respondió la consulta');
    expect(await sweepAt(b, 1.62)).toMatchObject({ sent: 1, failed: 0 });
    await b.deliver();
    expect(b.provider.sends.slice(sends).map((x) => x.text)).toEqual(['El equipo me confirmó que el Rack Uno se puede anclar a tabiquería. ¿Quieres que lo veamos?']);
  });

  it('a failed turn is retried once and calls nobody; the customer is never told', async () => {
    const { b } = await conversation({ R4_WEB_INITIATIVE_PARTS: 'review' });
    await sweepAt(b, 20);
    b.next({ type: 'provider_error', retryable: false, message: 'down' });
    await b.runAgent();
    const open = () => b.rows(`select 1 from human_requests where status in ('requested', 'active')`);
    expect(await open()).toHaveLength(1);
    const sends = b.provider.sends.length;
    await sweepAt(b, 20.01);
    expect(await open()).toEqual([]);
    expect(await decisions(b)).toEqual([]);
    b.next(say('¿Te quedó alguna duda con el Rack Uno?'));
    await b.runAgent();
    expect(await sweepAt(b, 20.03)).toMatchObject({ sent: 1, failed: 0 });
    await b.deliver();
    expect(b.provider.sends.slice(sends).map((x) => x.text)).toEqual(['¿Te quedó alguna duda con el Rack Uno?']);
  });
});
