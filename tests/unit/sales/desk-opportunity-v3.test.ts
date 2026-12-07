import { describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '@r4/capability-runtime';
import { DESK_OPPORTUNITY_CAPABILITY_ID, DESK_TOPICS, deskOpportunityKey, deskOpportunityV2Capability, deskOpportunityV3Capability, type DeskOpportunityInputV3 } from '@r4-sales/agent';

/**
 * (ADR-078 D5) desk.opportunity.record@3: a consultation or a handoff carries its topic (closed list), any other record
 * carries none. The body is exactly what the sales desk's strict parser accepts for version 3 (any other key is refused).
 */
const TASK = '0190a0a0-0000-7000-8000-00000000d301';
const COMPLAINT: DeskOpportunityInputV3 = { trigger: 'traspaso', intent: 'postventa', segment: 'persona', complexity: 'estandar', productRefs: ['P823'], summary: 'Le llegó la barra doblada; pide que lo contacten.', topic: 'reclamo' };
const QUOTE: DeskOpportunityInputV3 = { trigger: 'cotizacion', intent: 'cotizacion', segment: 'persona', complexity: 'estandar', productRefs: ['P823'], summary: 'Cotizó mancuernas para su casa.' };

function setup() {
  const calls: RequestInit[] = [];
  const deps = {
    desk: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
    store: { conversationQuotes: () => Promise.resolve([]) },
    quotes: null,
    bindings: { bindingByTask: () => Promise.resolve({ channel: 'whatsapp', recipientRef: 'contact-ref-1' }) },
    profileChannel: 'whatsapp',
    channels: ['whatsapp', 'web', 'instagram', 'facebook'],
    observations: { listByTask: () => Promise.resolve([]) },
    fetch: (_url: string, init: RequestInit) => {
      calls.push(init);
      return Promise.resolve(new Response(JSON.stringify({ opportunityId: 'opp_1', created: true }), { status: 200 }));
    },
  };
  const capability = deskOpportunityV3Capability(deps);
  const run = (input: unknown) => capability.execute(capability.input.parse(input), { executionKey: 'x1', attempt: 1, signal: new AbortController().signal, execution: { taskId: TASK, correlationId: 'c1', agentId: 'sales', agentVersion: 32 } as never });
  const sent = (i = 0) => JSON.parse(calls[i]!.body as string) as Record<string, unknown> & { classification: Record<string, unknown> };
  return { capability, run, calls, sent, v2: deskOpportunityV2Capability(deps) };
}

describe('desk.opportunity.record@3', () => {
  it('is version 3 of the same capability, next to @2; the topic list is the owner-approved one', () => {
    const { capability, v2 } = setup();
    expect(capability.definition).toMatchObject({ capabilityId: DESK_OPPORTUNITY_CAPABILITY_ID, version: 3 });
    const registry = new CapabilityRegistry();
    registry.registerWrite(v2);
    registry.registerWrite(capability);
    expect(registry.list().map((c) => `${c.capabilityId}@${c.version}`).sort()).toEqual(['desk.opportunity.record@2', 'desk.opportunity.record@3']);
    expect([...DESK_TOPICS]).toEqual(['producto', 'precio', 'stock', 'despacho', 'retiro', 'pago', 'mayorista', 'estado_pedido', 'entrega', 'garantia', 'armado', 'mantencion', 'reclamo', 'otros']);
    expect(capability.definition.description).toContain('topic (ONLY with trigger consulta or traspaso');
    expect(v2.input.safeParse(COMPLAINT).success).toBe(false);
    expect(capability.input.safeParse({ ...COMPLAINT, topic: 'queja' }).success).toBe(false);
  });

  it('a consultation or handoff sends version 3 with classification.topic; exactly the keys the desk accepts', async () => {
    const { run, sent } = setup();
    expect(await run(COMPLAINT)).toMatchObject({ status: 'applied', result: { recorded: true } });
    const body = sent();
    expect(Object.keys(body).sort()).toEqual(['agent', 'channel', 'classification', 'contactRef', 'idempotencyKey', 'quote', 'signals', 'taskId', 'trigger', 'version']);
    expect(body).toMatchObject({ version: 3, trigger: 'traspaso', signals: ['traspaso'], quote: null, agent: { agentId: 'sales', agentVersion: 32 } });
    expect(body.classification).toEqual({ intent: 'postventa', segment: 'persona', complexity: 'estandar', productRefs: ['P823'], summary: COMPLAINT.summary, noIntentReason: null, topic: 'reclamo' });
  });

  it('any other trigger sends no topic key at all (version 3 still)', async () => {
    const { run, sent } = setup();
    expect(await run(QUOTE)).toMatchObject({ status: 'applied' });
    expect(sent().version).toBe(3);
    expect(Object.keys(sent().classification).sort()).toEqual(['complexity', 'intent', 'noIntentReason', 'productRefs', 'segment', 'summary']);
  });

  it('the topic is required with consulta and traspaso and refused with any other trigger, before sending anything', async () => {
    const { run, calls } = setup();
    expect(await run({ ...COMPLAINT, topic: undefined })).toMatchObject({ status: 'rejected', code: 'topic_required' });
    expect(await run({ ...COMPLAINT, trigger: 'consulta', topic: null })).toMatchObject({ status: 'rejected', code: 'topic_required' });
    expect(await run({ ...QUOTE, topic: 'precio' })).toMatchObject({ status: 'rejected', code: 'topic_not_allowed' });
    expect(await run({ ...QUOTE, trigger: 'conversacion', topic: 'otros' })).toMatchObject({ status: 'rejected', code: 'topic_not_allowed' });
    expect(calls).toHaveLength(0);
  });

  it('every topic of the list passes through unchanged (the pack never branches on it)', async () => {
    for (const topic of DESK_TOPICS) {
      const { run, sent } = setup();
      expect(await run({ ...COMPLAINT, trigger: 'consulta', topic })).toMatchObject({ status: 'applied' });
      expect(sent().classification.topic).toBe(topic);
    }
  });

  it('the topic is part of the idempotency key; a record without one keeps its @2 key', () => {
    const { topic: _t, ...withoutTopic } = COMPLAINT;
    expect(deskOpportunityKey(TASK, COMPLAINT, null)).not.toBe(deskOpportunityKey(TASK, withoutTopic, null));
    expect(deskOpportunityKey(TASK, { ...COMPLAINT, topic: 'garantia' }, null)).not.toBe(deskOpportunityKey(TASK, COMPLAINT, null));
    expect(deskOpportunityKey(TASK, QUOTE, null)).toBe(deskOpportunityKey(TASK, { ...QUOTE, topic: null }, null));
  });

  it('(ADR-082) a repeated handoff of the same topic is the same record: one key whatever its wording, and it never spends the record limit', async () => {
    const reworded = { ...COMPLAINT, intent: 'otra' as const, segment: 'desconocido' as const, summary: 'Calificó mal la atención.' };
    expect(deskOpportunityKey(TASK, reworded, null)).toBe(deskOpportunityKey(TASK, COMPLAINT, null));
    expect(deskOpportunityKey(TASK, { ...COMPLAINT, topic: 'garantia', summary: 'otra' }, null)).toBe(deskOpportunityKey(TASK, { ...COMPLAINT, topic: 'garantia' }, null));
    expect(deskOpportunityKey(TASK, { ...COMPLAINT, topic: 'garantia' }, null)).not.toBe(deskOpportunityKey(TASK, COMPLAINT, null));
    // A consultation keeps its wording in the key: two different questions are two records.
    expect(deskOpportunityKey(TASK, { ...COMPLAINT, trigger: 'consulta', summary: 'otra' }, null)).not.toBe(deskOpportunityKey(TASK, { ...COMPLAINT, trigger: 'consulta' }, null));
    const { run, sent, calls } = setup();
    for (let i = 0; i < 8; i += 1) expect(await run({ ...reworded, summary: `Calificó mal la atención (${i}).` })).toMatchObject({ status: 'applied' });
    expect(new Set(calls.map((_, i) => sent(i).idempotencyKey)).size).toBe(1);
    // The limit still counts distinct records: the complaint is one of them.
    for (let i = 0; i < 4; i += 1) expect(await run({ ...QUOTE, summary: `Cotizó ${i}.` })).toMatchObject({ status: 'applied' });
    expect(await run({ ...QUOTE, summary: 'Cotizó otra vez.' })).toMatchObject({ status: 'rejected' });
  });

  it('@2 is unchanged: version 2 body, no topic', async () => {
    const calls: RequestInit[] = [];
    const v2 = deskOpportunityV2Capability({ desk: { url: 'http://127.0.0.1:3201/x', key: 'k'.repeat(40) }, store: { conversationQuotes: () => Promise.resolve([]) }, quotes: null, bindings: { bindingByTask: () => Promise.resolve(null) }, profileChannel: 'whatsapp', channels: ['whatsapp'], observations: { listByTask: () => Promise.resolve([]) }, fetch: (_u, init) => (calls.push(init), Promise.resolve(new Response('{}', { status: 200 }))) });
    const { topic: _t, ...input } = COMPLAINT;
    await v2.execute(v2.input.parse(input), { executionKey: 'x', attempt: 1, signal: new AbortController().signal, execution: { taskId: TASK, correlationId: 'c', agentId: 'sales', agentVersion: 31 } as never });
    const body = JSON.parse(calls[0]!.body as string) as { version: number; classification: Record<string, unknown> };
    expect(body.version).toBe(2);
    expect('topic' in body.classification).toBe(false);
  });
});
