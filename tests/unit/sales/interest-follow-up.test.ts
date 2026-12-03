import { describe, expect, it } from 'vitest';
import {
  FOLLOW_UP_MAX_CHARS, SALES_QUOTE_OPT_OUT_LINE, followUpMessageProblem, interestFollowUpFrame, interestFollowUpText, leadTemperature, planInterestFollowUps, seenProductName,
  type InterestFollowUpRow,
} from '@r4-sales/agent/production';

/** ADR-077: the temperature of a conversation and its follow-up when there was interest and no quote (observed only, T3). */
const H = 3_600_000;
const LAST = new Date('2026-12-01T15:00:00.000Z');
const read = (capabilityId: string, payload: unknown, outcome = 'succeeded') => ({ source: { kind: 'capability', capabilityId }, outcome, payload });
const applied = (capabilityId: string, payload: unknown) => ({ source: { kind: 'action', capabilityId }, outcome: 'succeeded', payload });
const product = (name: string) => read('catalog.get_product_context', { status: 'found', productKey: 'k', facts: { name } });
const PROPOSAL = applied('sales.workspace.update', { result: { selection: [{ productKey: 'k' }] } });
const SHIPPING = read('shipping.quote', { destination: { communeId: '13101' } });
const QUOTE = applied('quote.create', { result: {} });
const row = (hoursAfterLast: number, observations: unknown[], over: Partial<InterestFollowUpRow> = {}): InterestFollowUpRow => ({
  now: new Date(LAST.getTime() + hoursAfterLast * H), taskId: 'AAAAAAAA-0000-7000-8000-000000000001', channel: 'whatsapp', conversationKey: 'a'.repeat(64),
  bindingOpen: true, lastInboundAt: LAST, contactLastInboundAt: LAST, idleWaiting: true, observations: observations as InterestFollowUpRow['observations'], ...over,
});

describe('lead temperature', () => {
  it('each level from its smallest set of signals; it only goes up as signals are added', () => {
    expect(leadTemperature([])).toBeNull();
    expect(leadTemperature(['propuesta'])).toBeNull();
    expect(leadTemperature(['despacho'])).toBeNull();
    expect(leadTemperature(['traspaso'])).toBeNull();
    expect(leadTemperature(['producto'])).toBe('frio');
    expect(leadTemperature(['producto', 'traspaso'])).toBe('frio');
    expect(leadTemperature(['propuesta', 'producto'])).toBe('tibio');
    expect(leadTemperature(['despacho', 'producto'])).toBe('caliente');
    expect(leadTemperature(['propuesta', 'despacho', 'producto'])).toBe('caliente');
    expect(leadTemperature(['cotizacion'])).toBe('caliente');
  });
});

describe('the product the contact saw', () => {
  it('one name, as Catalog answered it; several, or none, is no name', () => {
    expect(seenProductName([product('Rack  Uno')] as never)).toBe('Rack Uno');
    expect(seenProductName([product('Rack'), product('Rack')] as never)).toBe('Rack');
    expect(seenProductName([product('Rack'), product('Banco')] as never)).toBeNull();
    expect(seenProductName([read('catalog.get_products_context', { products: [{ status: 'found', facts: { name: 'Rack' } }, { status: 'failed' }] })] as never)).toBe('Rack');
    expect(seenProductName([read('catalog.get_products_context', { products: [{ facts: { name: 'Rack' } }, { facts: { name: 'Banco' } }] })] as never)).toBeNull();
    // A read that failed, and a name written anywhere else, never count.
    expect(seenProductName([read('catalog.get_product_context', { facts: { name: 'Rack' } }, 'failed'), applied('sales.workspace.update', { facts: { name: 'Otro' } })] as never)).toBeNull();
  });
});

describe('reference text and frame', () => {
  it('a warm contact is offered the quote, a cold one an open door; never a price, always the opt-out line', () => {
    const warm = interestFollowUpText('tibio', 'Rack Uno');
    const cold = interestFollowUpText('frio', null);
    expect(warm).toBe(`Hola, ¿seguiste viendo Rack Uno? Si quieres, te preparo la cotización con el despacho a tu comuna y te la dejo lista.\n${SALES_QUOTE_OPT_OUT_LINE}`);
    expect(cold).toBe(`Hola, ¿te quedó alguna duda sobre lo que estuvimos viendo? Lo que necesites saber, me escribes por aquí.\n${SALES_QUOTE_OPT_OUT_LINE}`);
    expect(interestFollowUpText('caliente', 'Rack')).toContain('te preparo la cotización');
    for (const t of [warm, cold]) expect(followUpMessageProblem(t.split('\n')[0]!)).toBeNull();
  });

  it('the frame says what was seen, the one thing to ask and what is forbidden, with the reference as example', () => {
    const frame = interestFollowUpFrame('frio', 'Rack');
    expect(frame).toMatch(/^\[r4:seguimiento\] El cliente vio Rack y no volvió a escribir\./);
    expect(frame).toContain('UN solo mensaje');
    expect(frame).toContain('No menciones precios, stock, descuentos ni plazos');
    expect(frame).toContain('«Hola, ¿te quedó alguna duda sobre Rack? Lo que necesites saber, me escribes por aquí.»');
    expect(frame).not.toContain('BAJA');
    expect(interestFollowUpFrame('tibio', null)).toContain('El cliente vio varios productos');
  });
});

describe('check of a message the agent wrote', () => {
  it('one short message without amounts, discounts or stock promises passes; anything else names its problem', () => {
    expect(followUpMessageProblem('Hola, ¿seguiste viendo el Rack Uno? Si quieres te armo la cotización.')).toBeNull();
    expect(followUpMessageProblem('   ')).toBe('empty');
    expect(followUpMessageProblem('a'.repeat(FOLLOW_UP_MAX_CHARS + 1))).toBe('too_long');
    expect(followUpMessageProblem('Hola, ¿cómo estás?\n\n¿Seguiste viendo el rack?')).toBe('several_messages');
    for (const priced of ['El rack está a $399.990.', 'Sale 399.990 con despacho.', 'Te lo dejo en 400 mil.', 'Hoy tiene 10% de descuento.', 'Está en oferta esta semana.', 'El despacho es gratis.']) expect(followUpMessageProblem(priced)).toBe('price');
    for (const stocked of ['Todavía quedan pocas.', 'Lo tenemos en stock.', 'Hay 3 unidades.', 'Sigue disponible.']) expect(followUpMessageProblem(stocked)).toBe('stock');
  });
});

describe('interest follow-up plan', () => {
  it('from 18 h after the last message to before 24 h, deadline 23 h 30, one per conversation', () => {
    expect(planInterestFollowUps([row(17.9, [product('Rack')])])).toEqual([]);
    expect(planInterestFollowUps([row(24, [product('Rack')])])).toEqual([]);
    const [c] = planInterestFollowUps([row(18, [product('Rack')])]);
    expect(c).toEqual({
      sourceRef: 'sales.interest-followup:aaaaaaaa-0000-7000-8000-000000000001', noticeKey: 'sales.interest-followup:aaaaaaaa-0000-7000-8000-000000000001', purpose: 'seguimiento',
      channel: 'whatsapp', conversationKey: 'a'.repeat(64), taskId: 'AAAAAAAA-0000-7000-8000-000000000001', lastInboundAt: LAST, deadline: new Date(LAST.getTime() + 23.5 * H),
      text: interestFollowUpText('frio', 'Rack'), template: null,
    });
    expect(c!.noticeKey).toMatch(/^[a-z][a-z0-9._:-]{2,199}$/);
  });

  it('the text follows the temperature: cold asks, warm and hot without a quote offer it', () => {
    const text = (observations: unknown[]) => planInterestFollowUps([row(19, observations)])[0]?.text;
    expect(text([product('Rack')])).toBe(interestFollowUpText('frio', 'Rack'));
    expect(text([product('Rack'), PROPOSAL])).toBe(interestFollowUpText('tibio', 'Rack'));
    expect(text([product('Rack'), SHIPPING])).toBe(interestFollowUpText('caliente', 'Rack'));
    expect(text([product('Rack'), product('Banco')])).toBe(interestFollowUpText('frio', null));
  });

  it('none with a quote (its own sequence owns it), without a product seen, when the contact wrote again, or while the case is busy or closed', () => {
    expect(planInterestFollowUps([row(19, [product('Rack'), QUOTE])])).toEqual([]);
    expect(planInterestFollowUps([row(19, [product('Rack'), read('quote.preview', {})])])).toEqual([]);
    expect(planInterestFollowUps([row(19, [])])).toEqual([]);
    expect(planInterestFollowUps([row(19, [PROPOSAL, SHIPPING])])).toEqual([]);
    expect(planInterestFollowUps([row(19, [product('Rack')], { contactLastInboundAt: new Date(LAST.getTime() + H) })])).toEqual([]);
    expect(planInterestFollowUps([row(19, [product('Rack')], { idleWaiting: false })])).toEqual([]);
    expect(planInterestFollowUps([row(19, [product('Rack')], { bindingOpen: false })])).toEqual([]);
    expect(planInterestFollowUps([row(19, [product('Rack')], { lastInboundAt: null })])).toEqual([]);
    // It is one channel's source: the candidate carries the row's channel.
    expect(planInterestFollowUps([row(19, [product('Rack')], { channel: 'instagram' })])[0]).toMatchObject({ channel: 'instagram' });
  });
});
