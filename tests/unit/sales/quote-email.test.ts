import { describe, expect, it } from 'vitest';
import { DomainError, type QuoteV2Delivery, type QuoteV2Service } from '@r4-adapters/domains';
import { quoteEmailCapability, QUOTE_EMAIL_CAPABILITY_ID } from '@r4-sales/agent';

/** (ADR-057 C4) quote.email@1: the platform, not the model, decides which quote and which address. */
const TASK = '0190a0a0-0000-7000-8000-00000000e001';
const QUOTE = { quoteId: '0f8e4a52-3c1b-4d6e-9b7a-2e5f1c8d9a10', quoteNumber: 'PC-000210' };
const delivery = (over: Partial<QuoteV2Delivery> = {}): QuoteV2Delivery => ({
  deliveryId: '7d2f9b1e-3a4c-4e8d-9f0a-6b5c2e1d8a90', quoteId: QUOTE.quoteId, channel: 'email', status: 'pending', recipientMasked: 'ca***@gmail.com',
  documentSha256: 'a'.repeat(64), requestedAt: '2026-11-24T12:00:00Z', sentAt: null, attempts: { count: 0, lastAttemptAt: null, lastErrorCode: null }, ...over,
});

function setup(options: { said?: string[]; fail?: DomainError; stuck?: boolean; ownerFails?: boolean; failedDeliveryFails?: boolean } = {}) {
  const calls: { quoteId: string; email: string; key: string }[] = [];
  const quotes = {
    requestEmailDelivery: (quoteId: string, request: { recipient: { email: string } }, key: string) => {
      calls.push({ quoteId, email: request.recipient.email, key });
      return options.fail ? Promise.reject(options.fail) : Promise.resolve({ replayed: false, delivery: delivery() });
    },
    // The owner sends a queued email right away: the next read says sent.
    getDelivery: () => Promise.resolve(delivery({ status: options.ownerFails ? 'failed' : options.stuck ? 'pending' : 'sent', sentAt: options.stuck || options.ownerFails ? null : '2026-11-24T12:00:01Z' })),
  } as unknown as QuoteV2Service;
  const thread = (options.said ?? ['Hola, quiero la cotización por correo', 'mi correo es Camila.Rojas@Gmail.com']).map((text, i) => ({ cursor: `${i}`, at: '2026-11-24T12:00:00Z', kind: 'contact' as const, text, refs: {}, delivery: null }));
  const capability = quoteEmailCapability({
    store: { conversationQuotes: (taskIds: readonly string[]) => Promise.resolve(taskIds[0] === TASK ? [QUOTE] : []) },
    quotes,
    waitMs: 1,
    ...(options.failedDeliveryFails ? { failedDeliveryFails: true } : {}),
    conversation: { thread: () => Promise.resolve([...thread, { cursor: 'x', at: '2026-11-24T12:00:01Z', kind: 'agent' as const, text: 'te la mando a otro@evil.com', refs: {}, delivery: null }]) },
  });
  const run = (input: { quoteNumber: string; email: string }) =>
    // As the runtime does: the input schema first (trims), then execute.
    capability.execute(capability.input.parse(input), { executionKey: 'k1', attempt: 1, signal: new AbortController().signal, execution: { taskId: TASK, correlationId: 'c1' } as never });
  return { capability, run, calls };
}

describe('quote.email@1 (ADR-057 C4)', () => {
  it('is a governed external communication with its own scope', () => {
    const { capability } = setup();
    expect(capability.definition).toMatchObject({ capabilityId: QUOTE_EMAIL_CAPABILITY_ID, version: 1, riskClass: 'EXTERNAL_COMMUNICATION', requiredScopes: ['quote.email'], idempotency: 'key_required' });
    expect(capability.recovery).toBe('idempotent_replay');
  });

  it('emails a quote issued here to the address the customer wrote; only the masked address comes back', async () => {
    const { run, calls } = setup();
    const result = await run({ quoteNumber: 'pc-000210', email: ' camila.rojas@gmail.com ' });
    expect(result).toMatchObject({ status: 'applied', result: { quoteNumber: 'PC-000210', status: 'sent', recipientMasked: 'ca***@gmail.com' } });
    expect(JSON.stringify(result)).not.toMatch(/camila\.rojas/);
    expect(calls).toEqual([{ quoteId: QUOTE.quoteId, email: 'camila.rojas@gmail.com', key: expect.stringMatching(/^r4-qe_[0-9a-f]{48}$/) }]);
  });

  it('waits briefly for the queued email; still queued after the wait, it says so (pending), never sent', async () => {
    const { run } = setup({ stuck: true });
    expect(await run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' })).toMatchObject({ status: 'applied', result: { status: 'pending' } });
  });

  it('the same quote and address always use the same owner key (a repeat replays, never a second email)', async () => {
    const { run, calls } = setup();
    await run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' });
    await run({ quoteNumber: 'PC-000210', email: 'CAMILA.ROJAS@gmail.com' });
    expect(calls[0]!.key).toBe(calls[1]!.key);
  });

  it.each([
    ['an address only the agent wrote', { quoteNumber: 'PC-000210', email: 'otro@evil.com' }, 'email_not_from_customer'],
    ['a quote not issued in this conversation', { quoteNumber: 'PC-000999', email: 'camila.rojas@gmail.com' }, 'quote_not_in_conversation'],
    ['two addresses at once', { quoteNumber: 'PC-000210', email: 'a@b.cl,camila.rojas@gmail.com' }, 'invalid_email'],
    ['not an address', { quoteNumber: 'PC-000210', email: 'camila' }, 'invalid_email'],
  ])('refuses %s, before anything is sent', async (_name, input, code) => {
    const { run, calls } = setup();
    expect(await run(input)).toMatchObject({ status: 'rejected', code });
    expect(calls).toEqual([]);
  });

  it('only the first two different addresses the customer wrote can receive quotes (never a spam relay)', async () => {
    const { run, calls } = setup({ said: ['mándala a Primero@Mail.cl.', 'mejor a segundo@mail.cl y a tercero@mail.cl', 'otra vez primero@mail.cl, y cuarto@mail.cl!'] });
    expect(await run({ quoteNumber: 'PC-000210', email: 'primero@mail.cl' })).toMatchObject({ status: 'applied' });
    expect(await run({ quoteNumber: 'PC-000210', email: 'segundo@mail.cl' })).toMatchObject({ status: 'applied' });
    for (const email of ['tercero@mail.cl', 'cuarto@mail.cl']) {
      expect(await run({ quoteNumber: 'PC-000210', email })).toMatchObject({ status: 'rejected', code: 'email_address_limit' });
    }
    expect(calls.map((c) => c.email)).toEqual(['primero@mail.cl', 'segundo@mail.cl']);
  });

  it('a part of an address the customer wrote is not an address the customer wrote', async () => {
    const { run, calls } = setup();
    expect(await run({ quoteNumber: 'PC-000210', email: 'rojas@gmail.com' })).toMatchObject({ status: 'rejected', code: 'email_not_from_customer' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['email provider off', new DomainError('temporarily_unavailable', 'email_provider_unavailable', 'x'), { status: 'failed', code: 'email_unavailable' }],
    ['kill switch', new DomainError('temporarily_unavailable', 'autonomy_disabled', 'x'), { status: 'failed', code: 'email_unavailable' }],
    ['quote expired', new DomainError('conflict', 'invalid_state_transition', 'x'), { status: 'failed', code: 'quote_not_issued' }],
    ['owner did not answer after sending', new DomainError('unknown_outcome', 'http_500', 'x'), { status: 'unknown' }],
  ])('maps the owner answer: %s', async (_name, fail, expected) => {
    const { run } = setup({ fail });
    expect(await run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' })).toMatchObject(expected);
  });
});

describe('quote.email@2 (ADR-079 F2, sales-web@31): a delivery the owner reports failed is a failure', () => {
  it('is version 2; a sent or pending delivery is applied exactly as @1', async () => {
    const { capability, run } = setup({ failedDeliveryFails: true });
    expect(capability.definition.version).toBe(2);
    expect(await run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' })).toMatchObject({ status: 'applied', result: { status: 'sent' } });
    expect(await setup({ failedDeliveryFails: true, stuck: true }).run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' })).toMatchObject({ status: 'applied', result: { status: 'pending' } });
  });

  it('failed at the owner: @2 fails (no receipt-backed success, so no «te la envié» reply), @1 still applies it with status failed', async () => {
    expect(await setup({ failedDeliveryFails: true, ownerFails: true }).run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' })).toMatchObject({ status: 'failed', code: 'email_failed' });
    expect(await setup({ ownerFails: true }).run({ quoteNumber: 'PC-000210', email: 'camila.rojas@gmail.com' })).toMatchObject({ status: 'applied', result: { status: 'failed' } });
  });
});
