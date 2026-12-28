import { afterEach, describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { ReplyNoticeSendError, ReplyNoticeSweep, acceptNoticeAddress, type ReplyNotifier } from '@r4/live-ops';
import { PostgresReplyNotices } from '@r4/persistence-postgres';
import { LiveOpsTestbed, keyOf, say } from '../support/live-ops.js';
import { drain, testScheduler } from '../support/temporal.js';

/**
 * ADR-081 D3 (N1): the «someone replied» notice over PostgreSQL. The sweep is channel-generic, so the testbed's
 * WhatsApp conversation stands in for a web one: presence, notice address, operator messages and the one notice per absence.
 */
const CONTACT = '56944446666';
let bed: LiveOpsTestbed | null = null;
afterEach(async () => {
  await bed?.close();
  bed = null;
});

type Sent = { noticeId: string; to: string; authorName: string | null; conversationRef: string };
function notifier(outcome: 'sent' | ReplyNoticeSendError = 'sent'): ReplyNotifier & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    send(n) {
      sent.push({ ...n });
      return outcome === 'sent' ? Promise.resolve({ providerRef: `msg-${sent.length}` }) : Promise.reject(outcome);
    },
  };
}

async function conversation(): Promise<{ b: LiveOpsTestbed; taskId: string; notices: PostgresReplyNotices }> {
  const b = (bed = await LiveOpsTestbed.start({ allowlist: [CONTACT], autonomy: true }));
  b.next(say('Hola, ¿en qué te ayudo?'));
  await b.customer(CONTACT, 'wamid.rn-1', 'Me llegó una barra doblada, mi correo es Ana.P@Mail.cl.');
  await b.runAgent();
  await b.deliver();
  return { b, taskId: await b.taskOf(CONTACT), notices: new PostgresReplyNotices(b.pool) };
}
const away = (b: LiveOpsTestbed, at: Date) => b.store.recordPresence(keyOf(CONTACT), 'away', at.toISOString());
const present = (b: LiveOpsTestbed, at: Date) => b.store.recordPresence(keyOf(CONTACT), 'present', at.toISOString());
let replies = 0;
const operatorWrites = async (b: LiveOpsTestbed, taskId: string, text = 'Hola, soy Ana de postventa.') => {
  const r = await b.api.app.inject({ method: 'POST', url: `/v1/tasks/${taskId}/operator-messages`, payload: { responseKey: `r${++replies}`, text } });
  expect(r.statusCode).toBe(201);
};
const sweep = (b: LiveOpsTestbed, n: ReplyNotifier, delayMs = 0) => new ReplyNoticeSweep({ store: new PostgresReplyNotices(b.pool), notifier: n, channel: 'whatsapp', delayMs, logger: createSilentLogger() }).sweep();
const noticeRows = (b: LiveOpsTestbed) => b.rows<{ status: string; address: string; error_code: string | null }>('select status, address, error_code from reply_notices order by created_at');

/** The contact asks something the agent leaves with the team (without pause); it lasts `openMs`. */
async function question(openMs = 3_600_000) {
  const { b, taskId, notices } = await conversation();
  await notices.setNoticeAddress(taskId, 'ana.p@mail.cl');
  b.next(
    () => ({ type: 'structured' as const, data: { type: 'request_consultation', question: '¿Se puede cambiar la barra?', contextRefs: [], blocking: false, expiresAt: new Date(Date.now() + openMs).toISOString() } }),
    say('Lo consulto con el equipo y te aviso.'),
  );
  await b.customer(CONTACT, 'wamid.rn-q', '¿Me la pueden cambiar?');
  await b.runAgent();
  await b.deliver();
  const [asked] = await b.rows<{ request_id: string; status: string }>('select request_id, status from human_requests');
  expect(asked!.status).toBe('requested');
  const answer = async () => expect((await b.api.app.inject({ method: 'POST', url: `/v1/human-requests/${asked!.request_id}/respond`, payload: { responseKey: 'a1', outcome: 'answer', content: 'Sí, con la boleta.' } })).statusCode).toBeLessThan(300);
  const agentWrites = async (text: string) => {
    b.next(say(text));
    await b.runAgent();
    await b.deliver();
  };
  return { b, taskId, answer, agentWrites };
}
const NONE = { sent: 0, failed: 0, unknown: 0 };
const ONE = { sent: 1, failed: 0, unknown: 0 };

describe('reply notice (ADR-081 D3)', { timeout: 90_000 }, () => {
  it('(owner 2026-12-23) the agent passing on the answer of the team to a contact who left: one notice, with no name', async () => {
    const { b, answer, agentWrites } = await question();
    const n = notifier();
    await away(b, new Date());
    await answer();
    expect(await sweep(b, n)).toEqual(NONE); // nothing to read yet
    await agentWrites('Sí, te la cambiamos con la boleta.');
    expect(await sweep(b, n)).toEqual(ONE);
    expect(n.sent[0]).toMatchObject({ to: 'ana.p@mail.cl', authorName: null, conversationRef: CONTACT });
    expect(await sweep(b, n)).toEqual(NONE);
  });

  it('(owner 2026-12-23) nobody answered in time and the agent says so to a contact who left: one notice', async () => {
    const { b, agentWrites } = await question(4_000);
    const n = notifier();
    await away(b, new Date());
    const { scheduler } = testScheduler(b.pool);
    await expect.poll(() => drain(scheduler), { timeout: 15_000, interval: 250 }).toBeGreaterThanOrEqual(1);
    expect((await b.rows('select status from human_requests'))[0]).toEqual({ status: 'expired' });
    expect(await sweep(b, n)).toEqual(NONE);
    await agentWrites('El equipo no alcanzó a responder. ¿Te ayudo con otra cosa?');
    expect(await sweep(b, n)).toEqual(ONE);
  });

  it('any other message of the agent sends none: an ordinary reply, or one after an answer the contact was there to read', async () => {
    const { b, answer, agentWrites } = await question();
    const n = notifier();
    await answer();
    await agentWrites('Sí, te la cambiamos con la boleta.');
    await b.customer(CONTACT, 'wamid.rn-o', '¿Y cuánto pesa?');
    await away(b, new Date());
    await agentWrites('Pesa 20 kg.');
    expect(await b.rows('select origin from outbound_messages where origin <> $1', ['agent'])).toEqual([]);
    expect(await sweep(b, n)).toEqual(NONE);
  });

  it('accepts only an address the contact wrote in the conversation', async () => {
    const { b, taskId } = await conversation();
    const thread = await b.store.thread(taskId);
    expect(acceptNoticeAddress(thread, 'ana.p@mail.cl')).toEqual({ ok: true, address: 'ana.p@mail.cl' });
    expect(acceptNoticeAddress(thread, ' ANA.P@mail.cl ')).toEqual({ ok: true, address: 'ana.p@mail.cl' });
    expect(acceptNoticeAddress(thread, 'otra@mail.cl')).toEqual({ ok: false, code: 'address_not_from_contact' });
    expect(acceptNoticeAddress(thread, 'no es un correo')).toEqual({ ok: false, code: 'invalid_address' });
    // The agent's own text never counts, even when it carries an address.
    expect(acceptNoticeAddress([...thread, { kind: 'agent', text: 'escríbenos a ventas@tienda.cl' }] as typeof thread, 'ventas@tienda.cl').ok).toBe(false);
  });

  it('one notice per absence: none while present, none without an address, one however many messages, another after coming back', async () => {
    const { b, taskId, notices } = await conversation();
    const n = notifier();
    await away(b, new Date(Date.now() - 60_000));
    await operatorWrites(b, taskId);
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 0 }); // no notice address yet

    expect(await notices.setNoticeAddress(taskId, 'ana.p@mail.cl')).toBe(true);
    await operatorWrites(b, taskId, 'Ya revisamos tu pedido.');
    expect(await sweep(b, n)).toEqual({ sent: 1, failed: 0, unknown: 0 });
    expect(n.sent).toHaveLength(1);
    expect(n.sent[0]).toMatchObject({ to: 'ana.p@mail.cl', conversationRef: CONTACT });
    await operatorWrites(b, taskId, 'Otra cosa más.');
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 0 });

    // Back, then away again: a new absence, and a new message in it, is a new notice.
    const later = async () => (await new Promise((r) => setTimeout(r, 20)), new Date());
    await present(b, await later());
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 0 });
    await away(b, await later());
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 0 }); // nothing written since leaving
    await operatorWrites(b, taskId, '¿Sigues ahí?');
    expect(await sweep(b, n)).toEqual({ sent: 1, failed: 0, unknown: 0 });
    expect((await noticeRows(b)).map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('waits the delay after the first message, and a message written before leaving never counts', async () => {
    const { b, taskId, notices } = await conversation();
    await notices.setNoticeAddress(taskId, 'ana.p@mail.cl');
    await operatorWrites(b, taskId);
    await away(b, new Date(Date.now() + 1_000)); // left after the message: they could read it
    const n = notifier();
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 0 });
    await new Promise((r) => setTimeout(r, 1_100));
    await operatorWrites(b, taskId, 'Te escribo de nuevo.');
    expect(await sweep(b, n, 60_000)).toEqual({ sent: 0, failed: 0, unknown: 0 }); // too recent
    expect(await sweep(b, n)).toEqual({ sent: 1, failed: 0, unknown: 0 });
  });

  it('an uncertain or failed send is recorded and never retried; a crash mid-send becomes unknown', async () => {
    const { b, taskId, notices } = await conversation();
    await notices.setNoticeAddress(taskId, 'ana.p@mail.cl');
    await away(b, new Date(Date.now() - 60_000));
    await operatorWrites(b, taskId);
    const n = notifier(new ReplyNoticeSendError('gmail_503', 'unknown'));
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 1 });
    expect(await sweep(b, n)).toEqual({ sent: 0, failed: 0, unknown: 0 });
    expect(n.sent).toHaveLength(1);
    expect(await noticeRows(b)).toEqual([{ status: 'unknown', address: 'ana.p@mail.cl', error_code: 'gmail_503' }]);

    // A claim left 'sending' by a crash: expired to unknown, never sent.
    await b.pool.query(`update reply_notices set status = 'sending', finished_at = null, created_at = clock_timestamp() - interval '1 hour'`);
    expect(await notices.expireSendingReplyNotices(600_000)).toBe(1);
    expect((await noticeRows(b))[0]).toMatchObject({ status: 'unknown', error_code: 'interrupted' });
  });

  it('two sweeps at once send one notice', async () => {
    const { b, taskId, notices } = await conversation();
    await notices.setNoticeAddress(taskId, 'ana.p@mail.cl');
    await away(b, new Date(Date.now() - 60_000));
    await operatorWrites(b, taskId);
    const n = notifier();
    const [x, y] = await Promise.all([sweep(b, n), sweep(b, n)]);
    expect(x.sent + y.sent).toBe(1);
    expect(n.sent).toHaveLength(1);
  });
});
