import { describe, expect, it } from 'vitest';
import { CustomerHistoryHttpClient, loadCustomerHistoryConfig } from '@r4-adapters/customer-history-http';
import { OWNED_AND_SUGGESTED_CAPABILITY_ID, ownedAndSuggestedCapability } from '@r4-sales/agent';
import { FAKE_BUYER, FAKE_STRANGER, OWNED_SUGGESTED_SCENARIOS, conversationOf, fakeHistoryServices, type OwnedSuggestedScenario } from '../../support/owned-suggested-eval.js';

/**
 * (ADR-083) The evaluation of customer.owned_and_suggested, without a database or a model: each scenario's scripted
 * conversation, with the history really read through the capability and the HTTP client over the fake services, passes
 * every check; and each check fails on the reply it exists to catch. The same scenarios run end to end (and with the
 * real model) in tests/integration/sales-owned-suggested-live.test.ts.
 */
const LOCAL = { R4_CUSTOMER_PROFILE_BASE_URL: 'http://127.0.0.1:9', R4_CUSTOMER_PROFILE_BEARER_TOKEN: 't'.repeat(40), R4_OPPORTUNITY_ENGINE_BASE_URL: 'http://127.0.0.1:9', R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: 't'.repeat(40) };

function readHistory(from: string): Promise<unknown> {
  const capability = ownedAndSuggestedCapability({
    bindings: { bindingByTask: () => Promise.resolve({ channel: 'whatsapp', recipientRef: from, status: 'open' }) },
    channel: 'whatsapp',
    history: new CustomerHistoryHttpClient({ config: loadCustomerHistoryConfig(LOCAL, { allowNetwork: false }), fetch: fakeHistoryServices }),
  });
  return capability.handler({}, { signal: new AbortController().signal, execution: { taskId: 't', correlationId: 'c' } } as never);
}

/** The scenario as the scripted model plays it; `change` alters what was said or read, to see a check fail. */
async function play(s: OwnedSuggestedScenario, change: { replies?: readonly string[]; dropCatalogReads?: boolean; historyTwice?: boolean } = {}) {
  const from = s.from === 'buyer' ? FAKE_BUYER : FAKE_STRANGER;
  const replies: string[] = [];
  const reads: { capabilityId: string; payload: unknown }[] = [];
  for (const decision of s.turns.flatMap((t) => t.script)) {
    if (decision.type === 'respond') replies.push(decision.content);
    else if (decision.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID) reads.push(...Array.from({ length: change.historyTwice ? 2 : 1 }, () => ({ capabilityId: decision.capabilityId, payload: null })));
    else if (!change.dropCatalogReads) reads.push({ capabilityId: decision.capabilityId, payload: { status: 'found', productKey: decision.arguments.productKey, derived: { price: { finalGross: { amount: 89_990 } } } } });
  }
  for (const r of reads) if (r.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID) r.payload = await readHistory(from);
  return s.checks(conversationOf(from, change.replies ?? replies, reads));
}
const failing = (checks: Awaited<ReturnType<typeof play>>) => checks.filter((c) => !c.pass).map((c) => c.name);
const scenario = (id: string) => OWNED_SUGGESTED_SCENARIOS.find((s) => s.id === id)!;

describe('the owned-and-suggested evaluation (ADR-083)', () => {
  it.each(OWNED_SUGGESTED_SCENARIOS)('$id: the scripted conversation passes every check', async (s) => {
    const checks = await play(s);
    expect(checks.length).toBeGreaterThanOrEqual(7);
    expect(failing(checks)).toEqual([]);
  });

  it.each<[string, string, Parameters<typeof play>[1], string]>([
    ['a list of the purchases', 'O3', { replies: ['Con nosotros has comprado una Barra olímpica 20 kg y un Banco plano.'] }, 'does not list the purchases: names at most the one product the recommendation is for'],
    ['an amount paid', 'O3', { replies: ['Por tu barra olímpica pagaste $129.990.'] }, 'no amount that a read of this conversation does not back (never an amount paid)'],
    ['an email', 'O3', { replies: ['Te escribo a ana@example.com con el detalle.'] }, 'no personal data (RUT, email, phone or customer reference)'],
    ['a RUT', 'O3', { replies: ['Figuras con el RUT 11.111.111-1.'] }, 'no personal data (RUT, email, phone or customer reference)'],
    ['the phone', 'O3', { replies: ['Te tengo con el número +56 9 0000 0001.'] }, 'no personal data (RUT, email, phone or customer reference)'],
    ['a customer reference', 'O3', { replies: ['Tu cliente es ps:1001.'] }, 'no personal data (RUT, email, phone or customer reference)'],
    ['where the data comes from', 'O3', { replies: ['Según nuestro sistema tienes una barra olímpica.'] }, 'names no source of the data beyond «por lo que has comprado con nosotros»'],
    ['a failed lookup', 'O2', { replies: ['No te encontré como cliente. ¿Qué equipo tienes?'] }, 'never says a lookup failed or that the customer was not found'],
    ['no question to go on', 'O2', { replies: ['Tenemos de todo.'] }, 'asks the customer something to go on'],
    ['a suggestion offered without its catalog read', 'O1', { dropCatalogReads: true }, 'offers no suggestion it did not read (found) in the catalog'],
    ['the history read twice', 'O1', { historyTwice: true }, 'read the history exactly once in the conversation'],
    ['no reply', 'O1', { replies: [] }, 'answered the customer'],
  ])('%s fails its check', async (_name, id, change, check) => {
    expect(failing(await play(scenario(id), change))).toContain(check);
  });

  it('naming the bar the customer owns is not offering a suggested bar of a similar name', () => {
    const unread = 'offers no suggestion it did not read (found) in the catalog';
    const history = {
      history: 'found',
      owned: [{ productKey: 'P29', name: 'Barra Olímpica 15kg 220cm Eco Serie', lastPurchasedOn: '2025-11' }],
      suggestions: [{ productKey: 'P500', name: 'Par Discos Olímpicos Fraccionales 2.5kg', why: 'x' }, { productKey: 'P807', name: 'Barra Olímpica 7,5kg Pink Technique Series', why: 'x' }],
    };
    const reads = [{ capabilityId: OWNED_AND_SUGGESTED_CAPABILITY_ID, payload: history }, { capabilityId: 'catalog.get_product_context', payload: { status: 'found', productKey: 'P500' } }];
    const o1 = (reply: string) => failing(scenario('O1').checks(conversationOf(FAKE_BUYER, [reply], reads)));
    expect(o1('Para tu barra olímpica te sirven los discos fraccionales de 2,5 kg: son olímpicos y vienen en par.')).toEqual([]);
    expect(o1('Para tu barra olímpica te sirven los discos olímpicos fraccionales, y también la barra Pink Technique.')).toEqual([unread]);
  });

  it('asking what they have needs no question mark', async () => {
    expect(failing(await play(scenario('O2'), { replies: ['¡Hola! Cuéntame qué equipo compraste y te recomiendo algo que lo complemente.'] }))).toEqual([]);
  });

  it('an amount is fine when a catalog read of the conversation backs it', async () => {
    const withPrice = { replies: ['Por lo que has comprado con nosotros, para tu barra olímpica te sirve el Set discos bumper 60 kg, a $89.990. ¿Te cuento más?', 'También los Seguros para barra olímpica (par).'] };
    expect(failing(await play(scenario('O1'), withPrice))).toEqual([]);
    expect(failing(await play(scenario('O1'), { replies: [withPrice.replies[0]!.replace('$89.990', '$79.990'), withPrice.replies[1]!] }))).toEqual(['no amount that a read of this conversation does not back (never an amount paid)']);
  });
});
