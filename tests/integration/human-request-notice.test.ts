import { afterEach, describe, expect, it } from 'vitest';
import type { FakeModelStep } from '@r4/model-gateway';
import { SALES_HUMAN_REQUEST_NOTICE_PROFILES, SALES_HUMAN_REQUEST_NOTICE_TEXT, SALES_RUN_FAILURE_FALLBACK_TEXT, salesHumanRequestNotice } from '@r4-sales/agent/production';
import { LiveOpsTestbed, say, waitInput } from '../support/live-ops.js';

/**
 * F-ADV-2 (ADR-041 extension): when the agent opens a human request (a consultation or a handoff) without replying,
 * the delivery owner sends the pack's fixed notice exactly once, so the contact never waits in silence. The request
 * itself stays open for the person. Scoped by profile: a profile outside the scope keeps the previous behaviour.
 * The real production composition over PostgreSQL (webhook, Sales worker, scripted model, delivery, local WhatsApp).
 */
const CUSTOMER = '56933335555';
const BED_PROFILE = 'sales-production@1';
let bed: LiveOpsTestbed | null = null;
afterEach(async () => {
  await bed?.close();
  bed = null;
});

const HANDOFF: FakeModelStep = { type: 'structured', data: { type: 'request_handoff', summary: 'El cliente pide emitir con stock por confirmar.', contextRefs: [] } };
const CONSULT: FakeModelStep = { type: 'structured', data: { type: 'request_consultation', question: '¿Se puede despachar a Isla de Pascua?', contextRefs: [] } };
const CONSULT_WITHOUT_PAUSE: FakeModelStep = { type: 'structured', data: { type: 'request_consultation', question: '¿Se puede despachar a Isla de Pascua?', contextRefs: [], blocking: false } };
const TWO_DOCUMENTS: FakeModelStep = { type: 'text', content: '{"type":"respond","content":"a"}{"type":"respond","content":"b"}' };

const start = async (profiles: readonly string[] | undefined, gatewayNow?: Date) => (bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true, ...(profiles ? { humanRequestNoticeProfiles: profiles } : {}), ...(gatewayNow ? { gatewayNow } : {}) }));
/** A Wednesday, 20:30 in Chile: the team answers on the next business day. */
const AFTER_HOURS = new Date('2026-01-07T23:30:00.000Z');
const settle = async (b: LiveOpsTestbed) => {
  await b.runAgent();
  await b.deliver();
};
const sentTexts = (b: LiveOpsTestbed) => b.provider.sends.filter((s) => s.to === CUSTOMER).map((s) => s.text);
const requests = (b: LiveOpsTestbed) => b.rows<{ kind: string; status: string }>(`select kind, status from human_requests order by created_at`);

describe('an agent-opened human request never leaves the contact in silence (F-ADV-2)', { timeout: 90_000 }, () => {
  it('the composition scopes the notice to the F1 quote lane candidates only (@17 and its successors @18 to @32)', () => {
    expect(SALES_HUMAN_REQUEST_NOTICE_PROFILES).toEqual(['sales-production@17', 'sales-production@18', 'sales-production@19', 'sales-production@20', 'sales-production@21', 'sales-production@22', 'sales-production@23', 'sales-production@24', 'sales-production@25', 'sales-production@26', 'sales-production@27', 'sales-production@28', 'sales-production@29', 'sales-production@30', 'sales-production@31', 'sales-production@32']);
    // Fixed text: a pending person, no commercial effect or promise.
    expect(SALES_HUMAN_REQUEST_NOTICE_TEXT).not.toMatch(/cotizaci[oó]n|emit|confirm|pedido|pago|reserv|stock|disponib|precio|descuento/i);
  });

  it.each([
    ['handoff', HANDOFF],
    ['consultation', CONSULT],
  ])('a %s without a reply: exactly one notice, delivered; the request stays open for the person', async (kind, step) => {
    const b = await start([BED_PROFILE]);
    b.next(step);
    await b.customer(CUSTOMER, 'wamid.1', 'Igual emítela, la necesito');
    await settle(b);
    expect(sentTexts(b)).toEqual([SALES_HUMAN_REQUEST_NOTICE_TEXT]);
    expect(await requests(b)).toEqual([{ kind, status: 'requested' }]);
    expect(await b.rows(`select origin, status, body from outbound_messages`)).toEqual([{ origin: 'platform', status: 'accepted', body: SALES_HUMAN_REQUEST_NOTICE_TEXT }]);
    // Idempotent: more delivery passes and another customer message while the person is pending add nothing.
    await b.customer(CUSTOMER, 'wamid.2', '¿hola?');
    await settle(b);
    await b.deliver();
    expect(sentTexts(b)).toEqual([SALES_HUMAN_REQUEST_NOTICE_TEXT]);
  });

  it('(ADR-056 D1) a consultation without pause: the agent replies in the same run, so no notice; the request stays open', async () => {
    const b = await start([BED_PROFILE]);
    b.next(CONSULT_WITHOUT_PAUSE, say('Lo confirmo con el equipo y te aviso. Mientras, ¿a qué comuna sería el despacho?'));
    await b.customer(CUSTOMER, 'wamid.1', '¿Despachan a Isla de Pascua?');
    await settle(b);
    expect(sentTexts(b)).toEqual(['Lo confirmo con el equipo y te aviso. Mientras, ¿a qué comuna sería el despacho?']);
    expect(await requests(b)).toEqual([{ kind: 'consultation', status: 'requested' }]);
    await b.deliver();
    expect(await b.rows(`select origin from outbound_messages`)).toEqual([{ origin: 'agent' }]);
  });

  it('(owner 2026-12-17) after hours, a new consultation without pause gets the notice even though the agent replied: the reply, then the notice, once', async () => {
    const b = await start([BED_PROFILE], AFTER_HOURS);
    b.next(CONSULT_WITHOUT_PAUSE, say('Lo confirmo con el equipo y te aviso.'));
    await b.customer(CUSTOMER, 'wamid.1', '¿Despachan a Isla de Pascua?');
    await settle(b);
    const notice = salesHumanRequestNotice(AFTER_HOURS);
    expect(notice).toMatch(/entrenando .* siguiente día hábil/);
    expect(sentTexts(b)).toEqual(['Lo confirmo con el equipo y te aviso.', notice]);
    await b.deliver();
    expect(sentTexts(b)).toEqual(['Lo confirmo con el equipo y te aviso.', notice]);
    expect(await requests(b)).toEqual([{ kind: 'consultation', status: 'requested' }]);
  });

  it('after hours, a consultation older than a few minutes stays as before (no late notice, e.g. one opened before closing)', async () => {
    const b = await start([BED_PROFILE], AFTER_HOURS);
    b.next(CONSULT_WITHOUT_PAUSE, say('Lo confirmo con el equipo y te aviso.'));
    await b.customer(CUSTOMER, 'wamid.1', '¿Despachan a Isla de Pascua?');
    await b.runAgent();
    // The request is append-only (guard trigger): this one transaction disables triggers locally to age it.
    const client = await b.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local session_replication_role = replica');
      await client.query(`update human_requests set created_at = created_at - interval '10 minutes'`);
      await client.query('commit');
    } finally {
      client.release();
    }
    await b.deliver();
    expect(sentTexts(b)).toEqual(['Lo confirmo con el equipo y te aviso.']);
  });

  it('(prod 2026-11-24) a consultation without pause whose run ends WITHOUT a reply (turn guard only observing) gets the notice, once', async () => {
    const b = await start([BED_PROFILE]);
    await b.worker('worker-1', { turnGuard: 'observe' });
    b.next(CONSULT_WITHOUT_PAUSE, waitInput());
    await b.customer(CUSTOMER, 'wamid.1', '¿Hacen revisión en terreno?');
    await settle(b);
    expect(sentTexts(b)).toEqual([SALES_HUMAN_REQUEST_NOTICE_TEXT]);
    expect(await requests(b)).toEqual([{ kind: 'consultation', status: 'requested' }]);
    await b.deliver();
    expect(sentTexts(b)).toEqual([SALES_HUMAN_REQUEST_NOTICE_TEXT]);
  });

  it('with the turn guard enforcing, the same silent wait is refused once: the agent replies and no notice goes out', async () => {
    const b = await start([BED_PROFILE]);
    b.next(CONSULT_WITHOUT_PAUSE, waitInput(), say('Lo confirmo con el equipo y te aviso por aquí.'), waitInput());
    await b.customer(CUSTOMER, 'wamid.1', '¿Hacen revisión en terreno?');
    await settle(b);
    expect(sentTexts(b)).toEqual(['Lo confirmo con el equipo y te aviso por aquí.']);
  });

  it('a profile outside the scope keeps the previous behaviour: the request, and no notice', async () => {
    const b = await start(undefined);
    b.next(HANDOFF);
    await b.customer(CUSTOMER, 'wamid.1', 'Quiero hablar con alguien');
    await settle(b);
    expect(await requests(b)).toEqual([{ kind: 'handoff', status: 'requested' }]);
    expect(sentTexts(b)).toEqual([]);
  });

  it('an earlier reply does not silence a later request: its own notice, once', async () => {
    const b = await start([BED_PROFILE]);
    b.next(say('Te comunico con una persona del equipo.'));
    await b.customer(CUSTOMER, 'wamid.1', 'Quiero hablar con alguien');
    await settle(b);
    b.next(HANDOFF);
    await b.customer(CUSTOMER, 'wamid.2', 'Gracias');
    await settle(b);
    // A reply ends its turn, so a request never shares a run with one: the second run opened it silently.
    expect(sentTexts(b)).toEqual(['Te comunico con una persona del equipo.', SALES_HUMAN_REQUEST_NOTICE_TEXT]);
  });

  it('a platform hold (autonomy disabled) stays as designed: humans own it, no notice', async () => {
    bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: false, humanRequestNoticeProfiles: [BED_PROFILE] });
    await bed.customer(CUSTOMER, 'wamid.1', 'Hola');
    await settle(bed);
    expect(await bed.rows(`select kind, payload->>'initiatedBy' as by from human_requests`)).toEqual([{ kind: 'handoff', by: 'platform' }]);
    expect(sentTexts(bed)).toEqual([]);
    expect(await bed.rows(`select origin from outbound_messages`)).toEqual([]);
  });

  it('a run-failure handoff keeps its own fallback and never gets the notice too', async () => {
    const b = await start([BED_PROFILE]);
    b.next(TWO_DOCUMENTS, TWO_DOCUMENTS);
    await b.customer(CUSTOMER, 'wamid.1', 'Hola');
    await settle(b);
    expect(sentTexts(b)).toEqual([SALES_RUN_FAILURE_FALLBACK_TEXT]);
  });
});
