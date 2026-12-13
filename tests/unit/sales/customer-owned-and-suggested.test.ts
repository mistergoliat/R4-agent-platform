import { describe, expect, it } from 'vitest';
import { CUSTOMER_HISTORY_TIMEOUT_MAX_MS, CustomerHistoryHttpClient, OWNED_PRODUCTS_ROUTE, loadCustomerHistoryConfig, type CustomerHistoryFetch } from '@r4-adapters/customer-history-http';
import { OWNED_AND_SUGGESTED_SCOPE, ownedAndSuggestedCapability, ownedAndSuggestedOutput, type OwnedAndSuggestedDeps, type OwnedAndSuggestedOutcome } from '@r4-sales/agent';

/**
 * (ADR-083) customer.owned_and_suggested@1 against a fake Customer Profile and a fake opportunity engine, through the
 * real HTTP client and the real handler. Every value here is invented.
 */
const PROFILE = 'http://127.0.0.1:4101';
const ENGINE = 'http://127.0.0.1:4102';
const PROFILE_TOKEN = 'p'.repeat(40);
const ENGINE_TOKEN = 'e'.repeat(40);
const ENV = { R4_CUSTOMER_PROFILE_BASE_URL: PROFILE, R4_CUSTOMER_PROFILE_BEARER_TOKEN: PROFILE_TOKEN, R4_OPPORTUNITY_ENGINE_BASE_URL: ENGINE, R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: ENGINE_TOKEN };
const RECIPIENT = '56900000001';

type Answer = { status: number; body: unknown } | 'hang' | 'down';
const ok = (body: unknown): Answer => ({ status: 200, body });

/** What the fakes answer beyond the contract (person, keys, amounts, score, campaign) must never reach the model. */
const FOUND = ok({
  status: 'found',
  customerRef: 'ps:4821',
  customer: { firstName: 'Ana', email: 'ana@example.com', rut: '11111111-1', phone: '+56900000001' },
  owned: [
    { productKey: 'P867', name: 'Barra olímpica 20 kg', quantity: 1, lastPurchasedOn: '2026-03', amountPaid: 129_990 },
    { productKey: 'P300', name: '  Banco\n plano  ', quantity: 2, lastPurchasedOn: '2025-11', totalClp: 69_990 },
    { productKey: 'not a key', name: 'Armado a domicilio', quantity: 1, lastPurchasedOn: '2025-11' },
    { productKey: 'P1', name: '', quantity: 1, lastPurchasedOn: '2025-10' },
    { productKey: 'P2', name: 'Sin fecha válida', quantity: 1, lastPurchasedOn: '2025-10-03' },
  ],
});
const opportunity = (rank: number, targetProductKey: string, targetName: string, anchorName = 'Barra olímpica 20 kg', label = 'Discos sugeridos') => ({
  targetProductKey, targetName, basis: 'SIGNED_COMPLEMENT', relation: { area: 'bpc:a', label }, anchor: { productKey: 'P867', name: anchorName, lastOrderedAt: '2026-03-14T12:00:00Z' },
  rank, score: 0.71, campaignKey: 'complemento-barra', explanation: 'Compró una barra por $129.990',
});
const OPPORTUNITIES = ok({
  runId: 'run-77',
  asOf: '2026-12-01T06:00:00Z',
  opportunities: [
    opportunity(3, 'P14', 'Disco olímpico 10 kg'),
    opportunity(1, 'P12', 'Disco olímpico 20 kg'),
    opportunity(2, 'P13', 'Disco olímpico 15 kg'),
    opportunity(4, 'P12', 'Disco olímpico 20 kg'), // the same product again: once
    opportunity(5, 'P20', 'Seguros de barra', 'Barra olímpica 20 kg', 'Accesorios sugeridos'),
    opportunity(6, 'P21', 'Soporte de barra'),
    opportunity(7, 'P22', 'Funda de barra'), // the sixth distinct one: over the limit
    { ...opportunity(0, 'P99', 'Sin relación'), relation: {} }, // malformed: dropped
  ],
});
/** Nothing the fakes know beyond the allowlist: the reference, the person, the keys, the amounts, the score, the campaign. */
const LEAK = /ps:|sap:|4821|Ana|example\.com|11111111|56900000001|129|69[._]?990|0\.71|complemento-barra|Compró|bpc:a|run-77|quantity|rank|score|basis|asOf|lastOrderedAt/;

function services(profile: Answer, engine: Answer = ok({ runId: 'run-77', asOf: '2026-12-01T06:00:00Z', opportunities: [] })) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: string | undefined; redirect: string }[] = [];
  const fetch: CustomerHistoryFetch = (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body, redirect: init.redirect });
    const answer = url.startsWith(PROFILE) ? profile : engine;
    if (answer === 'down') return Promise.reject(new TypeError('fetch failed'));
    if (answer === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason as Error)));
    return Promise.resolve({ status: answer.status, text: () => Promise.resolve(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)) });
  };
  return { calls, fetch };
}

type Binding = Awaited<ReturnType<OwnedAndSuggestedDeps['bindings']['bindingByTask']>>;
const open: Binding = { channel: 'whatsapp', recipientRef: RECIPIENT, status: 'open' };

async function run(fake: ReturnType<typeof services>, options: { env?: Record<string, string>; binding?: Binding; history?: OwnedAndSuggestedDeps['history']; onOutcome?: OwnedAndSuggestedDeps['onOutcome'] } = {}) {
  const outcomes: OwnedAndSuggestedOutcome[] = [];
  const history = 'history' in options ? options.history! : new CustomerHistoryHttpClient({ config: loadCustomerHistoryConfig(options.env ?? ENV, { allowNetwork: false }), fetch: fake.fetch });
  const capability = ownedAndSuggestedCapability({
    bindings: { bindingByTask: (taskId) => Promise.resolve(taskId === 't-1' ? ('binding' in options ? options.binding! : open) : null) },
    channel: 'whatsapp',
    history,
    onOutcome: options.onOutcome ?? ((event) => outcomes.push(event)),
  });
  const raw = await capability.handler(capability.input.parse({}), { signal: new AbortController().signal, execution: { taskId: 't-1', correlationId: 'c' } } as never);
  return { output: ownedAndSuggestedOutput.parse(raw), outcomes, calls: fake.calls, capability };
}
const outcomeOf = (r: Awaited<ReturnType<typeof run>>) => r.outcomes.map(({ durationMs: _d, ...rest }) => rest);

describe('customer.owned_and_suggested@1 (ADR-083)', () => {
  it('found with suggestions: owned by allowlist, suggestions by rank, once each, at most 5, with their why', async () => {
    const r = await run(services(FOUND, OPPORTUNITIES));
    expect(r.output).toEqual({
      history: 'found',
      owned: [
        { productKey: 'P867', name: 'Barra olímpica 20 kg', lastPurchasedOn: '2026-03' },
        { productKey: 'P300', name: 'Banco plano', lastPurchasedOn: '2025-11' },
        { productKey: null, name: 'Armado a domicilio', lastPurchasedOn: '2025-11' },
      ],
      suggestions: [
        { productKey: 'P12', name: 'Disco olímpico 20 kg', why: 'Discos sugeridos para tu Barra olímpica 20 kg' },
        { productKey: 'P13', name: 'Disco olímpico 15 kg', why: 'Discos sugeridos para tu Barra olímpica 20 kg' },
        { productKey: 'P14', name: 'Disco olímpico 10 kg', why: 'Discos sugeridos para tu Barra olímpica 20 kg' },
        { productKey: 'P20', name: 'Seguros de barra', why: 'Accesorios sugeridos para tu Barra olímpica 20 kg' },
        { productKey: 'P21', name: 'Soporte de barra', why: 'Discos sugeridos para tu Barra olímpica 20 kg' },
      ],
    });
    expect(outcomeOf(r)).toEqual([{ outcome: 'found', reason: null, owned: 3, suggestions: 5 }]);
  });

  it('asks Customer Profile by the phone of the conversation, then the engine by the reference; each with its own token, no redirect followed', async () => {
    const r = await run(services(FOUND, OPPORTUNITIES));
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${PROFILE}${OWNED_PRODUCTS_ROUTE}`, `GET ${ENGINE}/internal/v1/customers/ps%3A4821/opportunities`]);
    expect(r.calls[0]!.body).toBe('{"phone":"+56900000001"}');
    expect(r.calls[0]!.headers.authorization).toBe(`Bearer ${PROFILE_TOKEN}`);
    expect(r.calls[1]!.headers.authorization).toBe(`Bearer ${ENGINE_TOKEN}`);
    expect(r.calls[1]!.body).toBeUndefined();
    expect(r.calls.every((c) => c.redirect === 'manual')).toBe(true);
  });

  it('what the model and the metrics see carries no reference, key, person, amount, score or campaign', async () => {
    const r = await run(services(FOUND, OPPORTUNITIES));
    expect(JSON.stringify(r.output)).not.toMatch(LEAK);
    expect(JSON.stringify(r.outcomes)).not.toMatch(LEAK);
    // The output schema is closed: nothing can be added to it later without changing the contract.
    expect(ownedAndSuggestedOutput.safeParse({ ...r.output, customerRef: 'ps:4821' }).success).toBe(false);
    expect(ownedAndSuggestedOutput.safeParse({ history: 'found', owned: [{ productKey: 'P1', name: 'x', lastPurchasedOn: '2026-03', amountPaid: 1 }], suggestions: [] }).success).toBe(false);
    expect(ownedAndSuggestedOutput.safeParse({ history: 'none', reason: 'not_found' }).success).toBe(false);
  });

  it('takes no input: the model cannot name a phone or a customer', async () => {
    const { capability } = await run(services(FOUND));
    expect(capability.input.safeParse({}).success).toBe(true);
    for (const input of [{ phone: '+56900000002' }, { customerRef: 'ps:1' }, { rut: '11111111-1' }]) expect(capability.input.safeParse(input).success).toBe(false);
    expect(capability.definition).toMatchObject({ capabilityId: 'customer.owned_and_suggested', version: 1, riskClass: 'READ', requiredScopes: [OWNED_AND_SUGGESTED_SCOPE] });
  });

  it.each<[string, Answer | null, string]>([
    ['answers 503', { status: 503, body: 'down' }, 'http_503'],
    ['is unreachable', 'down', 'unreachable'],
    ['does not answer in time', 'hang', 'timeout'],
    ['answers something else', ok('<html>'), 'invalid_response'],
    ['answers without a list', ok({ runId: 'run-77' }), 'invalid_response'],
    ['is not configured', null, 'not_configured'],
  ])('found, but the opportunity engine %s: the owned products with no suggestions', async (_name, engine, reason) => {
    const env = engine === null ? { R4_CUSTOMER_PROFILE_BASE_URL: PROFILE, R4_CUSTOMER_PROFILE_BEARER_TOKEN: PROFILE_TOKEN } : { ...ENV, R4_OPPORTUNITY_ENGINE_TIMEOUT_MS: '200' };
    const r = await run(services(FOUND, engine ?? 'down'), { env });
    expect(r.output).toMatchObject({ history: 'found', suggestions: [] });
    expect(r.output.history === 'found' && r.output.owned.map((p) => p.productKey)).toEqual(['P867', 'P300', null]);
    expect(outcomeOf(r)).toEqual([{ outcome: 'found', reason, owned: 3, suggestions: 0 }]);
    expect(r.calls).toHaveLength(engine === null ? 1 : 2);
  });

  it.each(['not_found', 'ambiguous'] as const)('%s: no history for the model, the real outcome for the metrics, the engine never asked', async (status) => {
    const r = await run(services(ok({ status })));
    expect(r.output).toEqual({ history: 'none' });
    expect(outcomeOf(r)).toEqual([{ outcome: status, reason: null, owned: 0, suggestions: 0 }]);
    expect(r.calls).toHaveLength(1);
  });

  it.each<[string, Answer, string]>([
    ['does not answer in time', 'hang', 'timeout'],
    ['is unreachable', 'down', 'unreachable'],
    ['answers 500', { status: 500, body: '{}' }, 'http_500'],
    ['redirects', { status: 302, body: '' }, 'http_302'],
    ['refuses the token', { status: 401, body: '{}' }, 'http_401'],
    ['answers something else', ok('not json'), 'invalid_response'],
    ['answers an unknown status', ok({ status: 'merged' }), 'invalid_response'],
    ['answers too much', ok(JSON.stringify({ status: 'not_found', pad: 'x'.repeat(300_000) })), 'invalid_response'],
    ['answers a reference that is not one', ok({ status: 'found', customerRef: 'ps:1/../../admin', owned: [] }), 'invalid_response'],
    ['answers a reference with a query in it', ok({ status: 'found', customerRef: 'ps:1?all=1', owned: [] }), 'invalid_response'],
    ['answers a reference without its source', ok({ status: 'found', customerRef: '4821', owned: [] }), 'invalid_response'],
    ['answers no reference', ok({ status: 'found', owned: [] }), 'invalid_response'],
  ])('Customer Profile %s: no history, unavailable for the metrics, the engine never asked', async (_name, profile, reason) => {
    const r = await run(services(profile, OPPORTUNITIES), { env: { ...ENV, R4_CUSTOMER_OWNED_TIMEOUT_MS: '200' } });
    expect(r.output).toEqual({ history: 'none' });
    expect(outcomeOf(r)).toEqual([{ outcome: 'unavailable', reason, owned: 0, suggestions: 0 }]);
    expect(r.calls).toHaveLength(1);
  });

  it('not configured (no variables, or no client): no history, no call', async () => {
    const unset = await run(services(FOUND, OPPORTUNITIES), { env: {} });
    expect(unset.output).toEqual({ history: 'none' });
    expect(outcomeOf(unset)).toEqual([{ outcome: 'unavailable', reason: 'not_configured', owned: 0, suggestions: 0 }]);
    expect(unset.calls).toHaveLength(0);
    const absent = await run(services(FOUND), { history: null });
    expect(absent.output).toEqual({ history: 'none' });
    expect(outcomeOf(absent)).toEqual([{ outcome: 'unavailable', reason: 'not_configured', owned: 0, suggestions: 0 }]);
  });

  it.each<[string, Binding]>([
    ['no conversation binding', null],
    ['a closed binding', { ...open, status: 'closed' }],
    ['another channel (its recipient is not a verified phone)', { ...open, channel: 'web' }],
    ['a number from another country', { ...open, recipientRef: '5491100000000' }],
    ['a recipient that is not a number', { ...open, recipientRef: '56900000001x' }],
  ])('%s: no history and nobody is asked', async (_name, binding) => {
    const r = await run(services(FOUND, OPPORTUNITIES), { binding });
    expect(r.output).toEqual({ history: 'none' });
    expect(outcomeOf(r)).toEqual([{ outcome: 'unavailable', reason: 'no_verified_phone', owned: 0, suggestions: 0 }]);
    expect(r.calls).toHaveLength(0);
  });

  it('a customer on file with nothing owned has no history; a client that throws, or metrics that throw, never fail the read', async () => {
    const empty = await run(services(ok({ status: 'found', customerRef: 'sap:11111111K', owned: [] }), OPPORTUNITIES));
    expect(empty.output).toEqual({ history: 'none' });
    expect(empty.calls[1]!.url).toBe(`${ENGINE}/internal/v1/customers/sap%3A11111111K/opportunities`);
    const thrown = await run(services(FOUND), { history: { ownedAndSuggested: () => Promise.reject(new Error('boom')) } });
    expect(thrown.output).toEqual({ history: 'none' });
    expect(outcomeOf(thrown)).toEqual([{ outcome: 'unavailable', reason: 'error', owned: 0, suggestions: 0 }]);
    const noisy = await run(services(FOUND, OPPORTUNITIES), { onOutcome: () => { throw new Error('metrics down'); } });
    expect(noisy.output).toMatchObject({ history: 'found' });
  });
});

describe('customer history configuration (ADR-083)', () => {
  const load = (env: Record<string, string>, allowNetwork = false) => loadCustomerHistoryConfig(env, { allowNetwork });

  it('each service is optional; the timeout defaults to its maximum, 2.5 s', () => {
    expect(load({})).toEqual({ profile: null, opportunities: null });
    expect(CUSTOMER_HISTORY_TIMEOUT_MAX_MS).toBe(2_500);
    expect(load(ENV)).toEqual({ profile: { baseUrl: PROFILE, bearerToken: PROFILE_TOKEN, timeoutMs: 2_500 }, opportunities: { baseUrl: ENGINE, bearerToken: ENGINE_TOKEN, timeoutMs: 2_500 } });
    expect(load({ ...ENV, R4_CUSTOMER_OWNED_TIMEOUT_MS: '800', R4_OPPORTUNITY_ENGINE_TIMEOUT_MS: '200' })).toMatchObject({ profile: { timeoutMs: 800 }, opportunities: { timeoutMs: 200 } });
    expect(load({ ...ENV, R4_CUSTOMER_PROFILE_BASE_URL: 'https://profile.example.test/' }, true).profile).toMatchObject({ baseUrl: 'https://profile.example.test' });
  });

  it.each<[string, Record<string, string>, boolean, RegExp]>([
    ['a URL without its token', { R4_CUSTOMER_PROFILE_BASE_URL: PROFILE }, false, /go together/],
    ['a token without its URL', { R4_OPPORTUNITY_ENGINE_BEARER_TOKEN: ENGINE_TOKEN }, false, /go together/],
    ['not a URL', { ...ENV, R4_CUSTOMER_PROFILE_BASE_URL: 'profile' }, false, /is not a URL/],
    ['credentials in the URL', { ...ENV, R4_CUSTOMER_PROFILE_BASE_URL: 'http://user:pass@127.0.0.1:4101' }, false, /must not carry credentials/],
    ['a non-local URL without the network opt-in', { ...ENV, R4_OPPORTUNITY_ENGINE_BASE_URL: 'https://engine.example.test' }, false, /refusing a non-local/],
    ['a non-local URL without https', { ...ENV, R4_OPPORTUNITY_ENGINE_BASE_URL: 'http://engine.example.test' }, true, /must use https/],
    ['a token that is not one', { ...ENV, R4_CUSTOMER_PROFILE_BEARER_TOKEN: 'short' }, false, /not a plausible token/],
    ['a timeout over 2.5 s', { ...ENV, R4_CUSTOMER_OWNED_TIMEOUT_MS: '2501' }, false, /between 200 and 2500/],
    ['a timeout under 200 ms', { ...ENV, R4_OPPORTUNITY_ENGINE_TIMEOUT_MS: '199' }, false, /between 200 and 2500/],
    ['a timeout that is not a number', { ...ENV, R4_OPPORTUNITY_ENGINE_TIMEOUT_MS: '1s' }, false, /between 200 and 2500/],
  ])('refuses %s, and the error never carries a token', (_name, env, allowNetwork, message) => {
    let error: unknown;
    try {
      load(env, allowNetwork);
    } catch (e) {
      error = e;
    }
    expect(String(error)).toMatch(message);
    expect(String(error)).not.toContain(PROFILE_TOKEN);
    expect(String(error)).not.toContain(ENGINE_TOKEN);
  });
});
