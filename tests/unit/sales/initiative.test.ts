import { describe, expect, it } from 'vitest';
import { chileDateIn, nextStepCapability } from '../../../agents/sales/src/capabilities/next-step.js';
import { acceptInitiativeReply, inHoldout, INITIATIVE_WAITS, loadInitiative, planInitiative, type InitiativeConfig, type InitiativeRow } from '../../../agents/sales/src/production/initiative.js';

/** ADR-086: what opens a turn of the agent's own, and what may leave it. Tuesday 2026-12-22, 12:00 in Chile. */
const NOW = new Date('2026-12-22T15:00:00.000Z');
const H = 3_600_000;
const ago = (h: number) => new Date(NOW.getTime() - h * H);
const read = { source: { kind: 'capability', capabilityId: 'catalog.get_product_context' }, outcome: 'succeeded', payload: { facts: { name: 'Rack X' } } };
const note = (dueOn: string) => ({ source: { kind: 'action', capabilityId: 'sales.next_step.set' }, outcome: 'succeeded', payload: { result: { step: 'mostrar el reemplazo', dueOn, waitsFor: 'stock' } } });
const row = (over: Partial<Omit<InitiativeRow, 'observations'>> & { observations?: unknown[] } = {}): InitiativeRow => ({
  now: NOW, taskId: 'T1', channel: 'web', conversationKey: 'a'.repeat(64), lastInboundAt: ago(20), contactLastInboundAt: ago(20), idleWaiting: true, presence: null, searched: false, personInvolved: false,
  teamAnsweredAt: null, lastContactAt: null, openTurn: null, decidedRefs: [], observations: [read], ...over,
} as unknown as InitiativeRow);
const config = (over: Partial<InitiativeConfig> = {}): InitiativeConfig => ({ mode: 'active', parts: new Set(['prepare', 'return', 'step', 'review']), holdoutPercent: 0, waits: INITIATIVE_WAITS, dailyTurns: 20, ...over });
const kinds = (rows: InitiativeRow[], c = config(), opened = 0) => planInitiative(rows, c, opened).map((x) => x.sourceRef.split(':')[2]);
const prepared = (h: number) => `sales.initiative:t1:prepara:${Math.floor(ago(h).getTime() / 1000)}`;

describe('initiative: what opens a turn', () => {
  it('a pause is prepared once and in silence; a day later the conversation is reviewed', () => {
    const [p] = planInitiative([row({ lastInboundAt: ago(1), contactLastInboundAt: ago(1) })], config(), 0);
    expect(p).toMatchObject({ purpose: 'preparacion', agent: { delivery: 'never' } });
    expect(kinds([row({ lastInboundAt: ago(1), contactLastInboundAt: ago(1), decidedRefs: [prepared(1)] })])).toEqual([]);
    expect(kinds([row({ lastInboundAt: ago(0.5), contactLastInboundAt: ago(0.5) })])).toEqual([]);
    expect(kinds([row()])).toEqual(['dia']);
    expect(planInitiative([row()], config(), 0)[0]!.agent!.delivery).toBe('optional');
    // «quiero cotizar una barra»: a search is interest, even with no product sheet read; a greeting is not.
    expect(kinds([row({ observations: [], searched: true })])).toEqual(['dia']);
    expect(kinds([row({ observations: [] })])).toEqual([]);
  });

  it('a noted step owns its date; the visitor coming back comes first', () => {
    const later = row({ observations: [read, note('2026-12-24')], decidedRefs: [prepared(20)] });
    expect(kinds([later])).toEqual([]);
    expect(kinds([row({ observations: [read, note('2026-12-22')] })])).toEqual(['dia']);
    expect(planInitiative([row({ observations: [read, note('2026-12-22')] })], config(), 0)[0]!.agent!.frame).toContain('mostrar el reemplazo');
    expect(kinds([{ ...later, presence: { state: 'present', at: ago(0.1) } }])).toEqual(['vuelta']);
    // It already wrote on its own and got no answer: the frame says so, and only then.
    const frame = (r: InitiativeRow) => planInitiative([r], config(), 0)[0]!.agent!.frame;
    expect(frame(row())).not.toContain('nunca para repetir la pregunta');
    expect(frame(row({ lastInboundAt: ago(100), contactLastInboundAt: ago(100), lastContactAt: ago(80) }))).toContain('nunca para repetir la pregunta');
    expect(kinds([{ ...later, presence: { state: 'present', at: ago(2) } }])).toEqual([]);
    expect(kinds([{ ...later, teamAnsweredAt: ago(1) }])).toEqual(['equipo']);
  });

  it('never: a person or an open consultation, after-sales, no product seen, a busy case, a newer case, a message in the last 3 days, a closed hour', () => {
    const done = { decidedRefs: [prepared(20)] };
    expect(kinds([row({ personInvolved: true })])).toEqual([]);
    expect(kinds([row({ observations: [read, { source: { kind: 'capability', capabilityId: 'customer.get_purchase_history' }, outcome: 'failed', payload: {} }] })])).toEqual([]);
    expect(kinds([row({ observations: [] })])).toEqual([]);
    expect(kinds([row({ idleWaiting: false })])).toEqual([]);
    expect(kinds([row({ contactLastInboundAt: ago(1) })])).toEqual([]);
    expect(kinds([row({ ...done, lastContactAt: ago(48) })])).toEqual([]);
    expect(kinds([row({ ...done, now: new Date('2026-12-23T01:00:00.000Z') })])).toEqual([]);
  });

  it('parts switch alone, the day has a ceiling, the closest to buying goes first, an open turn is always resolved', () => {
    expect(kinds([row()], config({ parts: new Set(['return']) }))).toEqual([]);
    const hot = row({ taskId: 'HOT', observations: [read, { source: { kind: 'capability', capabilityId: 'shipping.quote' }, outcome: 'succeeded', payload: { destination: { communeId: '1' } } }] });
    expect(planInitiative([row(), hot], config({ dailyTurns: 3 }), 2).map((c) => c.taskId)).toEqual(['HOT']);
    const openTurn = { ref: 'sales.initiative:t1:dia:2026-12-22', openedAt: ago(0.1), readCatalog: true };
    const [open] = planInitiative([row({ openTurn, idleWaiting: false })], config({ dailyTurns: 0 }), 9);
    expect(open!.sourceRef).toBe(openTurn.ref);
    // Never more than two turns at once: the same worker answers the customers who are writing.
    const many = Array.from({ length: 5 }, (_, i) => row({ taskId: `N${String(i)}` }));
    expect(planInitiative(many, config(), 0)).toHaveLength(2);
    expect(planInitiative([row({ openTurn }), ...many], config(), 0)).toHaveLength(2);
    expect(planInitiative([row({ openTurn }), row({ openTurn }), ...many], config(), 0)).toHaveLength(2);
    expect(open!.agent!.accept('El Rack X sigue disponible. ¿Lo vemos?')).toBe('El Rack X sigue disponible. ¿Lo vemos?');
  });
});

describe('initiative: what may leave a turn', () => {
  it('draft never delivers; the control group is withheld', () => {
    expect(planInitiative([row()], config({ mode: 'draft' }), 0)[0]!.agent!.delivery).toBe('never');
    expect(planInitiative([row({ conversationKey: '0'.repeat(64) })], config({ holdoutPercent: 10 }), 0)[0]!.withheld).toBe('control');
    expect(inHoldout('0'.repeat(64), 0)).toBe(false);
  });

  it('no amounts ever; availability only when the turn read the catalog', () => {
    expect(acceptInitiativeReply('Quedó en $99.990, ¿lo quieres?', true)).toBeNull();
    expect(acceptInitiativeReply('Tiene 10% de descuento', true)).toBeNull();
    expect(acceptInitiativeReply('Sigue disponible, ¿lo vemos?', false)).toBeNull();
  });

  it('the note: calendar days in Chile; the switch refuses wrong values', async () => {
    expect(chileDateIn(new Date('2026-12-23T02:00:00.000Z'), 1)).toBe('2026-12-23');
    const capability = nextStepCapability({ now: () => NOW });
    const set = (runId: string, executionKey: string) => capability.execute({ step: 'volver con el reemplazo', inDays: 2, waitsFor: 'stock' }, { executionKey, execution: { taskId: 'T1', runId } } as never);
    expect(await set('R1', 'a')).toMatchObject({ status: 'applied', result: { dueOn: '2026-12-24' } });
    // Once per turn; the same command again (a retry) is not a second note.
    expect(await set('R1', 'b')).toMatchObject({ status: 'rejected', code: 'already_noted' });
    expect(await set('R1', 'a')).toMatchObject({ status: 'applied' });
    expect(await set('R2', 'c')).toMatchObject({ status: 'applied' });
    expect(loadInitiative({})).toBeNull();
    expect(() => loadInitiative({ R4_WEB_INITIATIVE: 'on' })).toThrow();
    expect(() => loadInitiative({ R4_WEB_INITIATIVE: 'active', R4_WEB_INITIATIVE_PARTS: 'todo' })).toThrow();
    expect(loadInitiative({ R4_WEB_INITIATIVE: 'draft' })).toMatchObject({ mode: 'draft', dailyTurns: 20, holdoutPercent: 0, waits: INITIATIVE_WAITS });
    expect(loadInitiative({ R4_WEB_INITIATIVE: 'draft', R4_WEB_INITIATIVE_WAITS_MINUTES: '2,5,10' })!.waits).toEqual({ prepareMs: 120_000, returnMs: 300_000, reviewMs: 600_000 });
    for (const bad of ['2,5', '0,5,10', 'a,b,c', '1.5,2,3']) expect(() => loadInitiative({ R4_WEB_INITIATIVE: 'draft', R4_WEB_INITIATIVE_WAITS_MINUTES: bad })).toThrow(/prepare,return,review/);
  });
});
