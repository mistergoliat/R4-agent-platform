import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WhatsAppInboundAdapter, WhatsAppOutboundAdapter, loadWhatsAppCloudConfig, type WhatsAppCloudConfig } from '@r4-adapters/whatsapp-cloud';
import { FakeWhatsAppProvider, notification } from '@r4-adapters/whatsapp-cloud/testing';
import { ratingOfReplyId, replyButtonsProblem, type ContactSource } from '@r4/live-ops';
import {
  SATISFACTION_BUTTONS, SATISFACTION_QUESTION, contactSources, loadWhatsAppSatisfaction, planSatisfaction, satisfactionSourceRef, type SatisfactionRow,
} from '@r4-sales/agent/production';

/** ADR-067 S3: the WhatsApp side of «¿Cómo te atendimos?» (reply buttons out, a tap back as a rating) and its plan. */
const PHONE = '1098765432';
let provider: FakeWhatsAppProvider;
let config: WhatsAppCloudConfig;
beforeAll(async () => {
  provider = new FakeWhatsAppProvider({ accessToken: 'token-for-tests' });
  await provider.start();
  config = loadWhatsAppCloudConfig({
    R4_WHATSAPP_APP_SECRET: 'app-secret-for-tests', R4_WHATSAPP_VERIFY_TOKEN: 'verify-me', R4_WHATSAPP_ACCESS_TOKEN: 'token-for-tests', R4_WHATSAPP_PHONE_NUMBER_ID: PHONE, R4_WHATSAPP_GRAPH_BASE_URL: provider.baseUrl,
  }, { allowNetwork: false });
});
afterAll(() => provider.stop());

describe('the question goes as an interactive reply-button message (no template)', () => {
  it('sends the text as the body and the three buttons in order', async () => {
    const r = await new WhatsAppOutboundAdapter(config).submit(
      { outboundId: 'o1', idempotencyKey: 'r4-notice:x', accountRef: PHONE, recipientRef: '56911112222', text: SATISFACTION_QUESTION, attempt: 1, origin: 'platform', replyButtons: SATISFACTION_BUTTONS },
      { timeoutMs: 2000 },
    );
    expect(r).toMatchObject({ outcome: 'accepted' });
    expect(provider.sends.at(-1)).toMatchObject({
      to: '56911112222', text: SATISFACTION_QUESTION,
      buttons: [{ id: 'feedback:bien', title: 'Bien' }, { id: 'feedback:mas_o_menos', title: 'Más o menos' }, { id: 'feedback:mal', title: 'Mal' }],
    });
  });

  it('a plain text keeps the text message (no buttons)', async () => {
    await new WhatsAppOutboundAdapter(config).submit({ outboundId: 'o2', idempotencyKey: 'r4-out:y', accountRef: PHONE, recipientRef: '56911112222', text: 'Hola', attempt: 1 }, { timeoutMs: 2000 });
    expect(provider.sends.at(-1)!.buttons).toBeUndefined();
  });

  it('the buttons fit the channel rules (1 to 3, unique plain ids, titles up to 20 characters)', () => {
    expect(replyButtonsProblem(SATISFACTION_BUTTONS)).toBeNull();
    expect(replyButtonsProblem([])).not.toBeNull();
    expect(replyButtonsProblem([...SATISFACTION_BUTTONS, { id: 'feedback:x', title: 'X' }])).not.toBeNull();
    expect(replyButtonsProblem([{ id: 'a', title: 'Uno' }, { id: 'a', title: 'Dos' }])).not.toBeNull();
    expect(replyButtonsProblem([{ id: 'Bad Id', title: 'Uno' }])).not.toBeNull();
    expect(replyButtonsProblem([{ id: 'a', title: 'x'.repeat(21) }])).not.toBeNull();
  });
});

describe('a tap comes back as a rating, never as a message for the agent', () => {
  const tap = (id: string, buttonId: string) => ({ id, from: '56911112222', timestamp: 1_790_000_000, type: 'interactive', buttonReply: { id: buttonId, title: 'x', contextId: 'wamid.question' } });

  it('maps each rating button to a feedback event of the conversation; another button stays an unsupported message', () => {
    const parsed = new WhatsAppInboundAdapter(config).parse(notification(PHONE, {
      messages: [tap('wamid.t1', 'feedback:bien'), tap('wamid.t2', 'feedback:mas_o_menos'), tap('wamid.t3', 'feedback:mal'), tap('wamid.t4', 'feedback:otro'), tap('wamid.t5', 'x'), { id: 'wamid.t6', from: '56911112222', text: 'Mal' }],
    }));
    expect(parsed.feedback).toEqual([
      { accountRef: PHONE, conversationRef: '56911112222', eventId: 'wamid.t1', scope: 'conversation', value: 'bien', outboundId: null, comment: null, occurredAt: new Date(1_790_000_000_000).toISOString() },
      expect.objectContaining({ eventId: 'wamid.t2', value: 'mas_o_menos' }),
      expect.objectContaining({ eventId: 'wamid.t3', value: 'mal' }),
    ]);
    // Typing «Mal» is a message: only the button is a rating.
    expect(parsed.inbound.map((i) => [i.providerEventId, i.content])).toEqual([
      ['wamid.t4', { kind: 'unsupported', contentType: 'interactive' }],
      ['wamid.t5', { kind: 'unsupported', contentType: 'interactive' }],
      ['wamid.t6', { kind: 'text', text: 'Mal' }],
    ]);
  });

  it('reads only the three rating ids', () => {
    expect(['feedback:bien', 'feedback:mas_o_menos', 'feedback:mal', 'feedback:shown', 'feedback:up', 'feedback:mal ', 'x'].map(ratingOfReplyId)).toEqual(['bien', 'mas_o_menos', 'mal', null, null, null, null]);
  });
});

describe('the plan (pure)', () => {
  const REPLIED = new Date('2026-11-24T18:05:00.000Z');
  const row = (patch: Partial<SatisfactionRow> = {}): SatisfactionRow => ({
    now: new Date(REPLIED.getTime() + 31 * 60_000), taskId: '0199AAAA-0000-7000-8000-000000000001', channel: 'whatsapp', conversationKey: 'a'.repeat(64),
    lastInboundAt: new Date(REPLIED.getTime() - 60_000), repliedAt: REPLIED, ...patch,
  });

  it('due 30 minutes after the last reply, once per case (its source reference), with the buttons and a deadline 2 h later', () => {
    expect(planSatisfaction([row({ now: new Date(REPLIED.getTime() + 29 * 60_000) })])).toEqual([]);
    const [c] = planSatisfaction([row()]);
    expect(c).toMatchObject({
      sourceRef: 'sales.satisfaction:0199aaaa-0000-7000-8000-000000000001', noticeKey: satisfactionSourceRef('0199AAAA-0000-7000-8000-000000000001'), purpose: 'encuesta',
      text: SATISFACTION_QUESTION, template: null, replyButtons: SATISFACTION_BUTTONS, deadline: new Date(REPLIED.getTime() + 150 * 60_000),
    });
  });

  it('never when the customer wrote after the last reply', () => {
    expect(planSatisfaction([row({ lastInboundAt: new Date(REPLIED.getTime() + 60_000) })])).toEqual([]);
    expect(planSatisfaction([row({ lastInboundAt: REPLIED })])).toEqual([]);
  });

  it('the quote follow-ups are decided first, in the same sweep', async () => {
    const source = (refs: string[]): ContactSource => ({ due: (limit) => Promise.resolve({ now: REPLIED, candidates: refs.slice(0, limit).map((sourceRef) => ({ sourceRef }) as never) }) });
    const both = contactSources(source(['quote:1']), source(['satisfaction:1', 'satisfaction:2']));
    expect((await both.due(50)).candidates.map((c) => c.sourceRef)).toEqual(['quote:1', 'satisfaction:1', 'satisfaction:2']);
    expect((await both.due(2)).candidates.map((c) => c.sourceRef)).toEqual(['quote:1', 'satisfaction:1']);
  });

  it('R4_SALES_WHATSAPP_SATISFACTION: off by default, enabled or disabled only', () => {
    expect(loadWhatsAppSatisfaction({})).toBe(false);
    expect(loadWhatsAppSatisfaction({ R4_SALES_WHATSAPP_SATISFACTION: 'disabled' })).toBe(false);
    expect(loadWhatsAppSatisfaction({ R4_SALES_WHATSAPP_SATISFACTION: 'enabled' })).toBe(true);
    expect(() => loadWhatsAppSatisfaction({ R4_SALES_WHATSAPP_SATISFACTION: 'on' })).toThrow(/enabled or disabled/);
  });
});
