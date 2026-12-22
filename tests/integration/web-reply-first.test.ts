import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayPlatform, type GatewayPlatform } from '@r4/channel-gateway';
import { FakeModelProvider, type FakeModelStep, type ModelRequest } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresObservationStore, PostgresProductionStore, type Pool } from '@r4/persistence-postgres';
import { loadProductionConfig } from '@r4/live-ops';
import { createWorkerPlatform, type WorkerPlatform } from '@r4/worker';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { signWebBody } from '@r4-adapters/web';
import { migrateSales } from '@r4-sales/agent';
import { SALES_F1_CANARY_LIMITS, composeSalesProductionWorker, composeSalesWebGateway, runProductionBootstrap } from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';
import { contextOf } from '../support/decisions.js';
import { observationsOf } from '../support/worker.js';

/**
 * ADR-079 F2, sales-web@31 end to end over a disposable database: the real web gateway and the real Sales production
 * worker composition (fixture owners, desk captured in memory, a scripted model). Each case counts the model calls of
 * a turn and checks what the edge received: records after the reply without another call, the offer sent exactly as
 * Sales renders it, quote.create + quote.email in one decision ($from), a reply that goes out only if the human request
 * was registered, and the open product read before the first model call.
 */
const SECRET = 'w'.repeat(40);
const EMAIL = 'cliente.prueba@example.com';
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };

let db: TestDatabase;
let pool: Pool;
let gateway: GatewayPlatform;
let worker: WorkerPlatform;
let edge: Server;
let owner: FixtureQuoteV2Service;
let seq = 0;
const delivered: Array<{ conversationRef: string; text: string }> = [];
const desk: Array<Record<string, unknown>> = [];
/** The scripted model: each turn queues its decisions; every request is kept. */
const queue: Array<(request: ModelRequest) => FakeModelStep> = [];
const requests: ModelRequest[] = [];

const structured = (data: unknown): FakeModelStep => ({ type: 'structured', data });
const respond = (content: string, then?: unknown[]) => structured({ type: 'respond', content, ...(then ? { then } : {}) });
const act = (capabilityId: string, args: Record<string, unknown>) => ({ capabilityId, arguments: args });
const record = (trigger: string, intent: string, summary: string) => act('desk.opportunity.record', { trigger, intent, segment: 'persona', complexity: 'estandar', productRefs: ['BAR-OLY20'], summary });
const previewOf = (request: ModelRequest) => contextOf(request).observations.find((o) => o.capabilityId === 'quote.preview' && o.outcome === 'succeeded')!;
/** quote.create as v31 says: that previewId, citing the quote.preview observation (the policy requires evidence for quote.create). */
const create = (request: ModelRequest) => ({ ...act('quote.create', { previewId: (previewOf(request).payload as { previewId: string }).previewId }), evidenceRefs: [previewOf(request).observationId] });

/** One visitor message on conversation `ref`, the scripted decisions of its turn, the worker and delivery run to idle. */
async function turn(ref: string, text: string, script: Array<(request: ModelRequest) => FakeModelStep>, context?: unknown) {
  queue.push(...script);
  const before = requests.length;
  const eventId = `evt-${ref}-${(seq += 1)}`;
  const body = JSON.stringify({ events: [{ type: 'message', eventId, accountRef: 'shop-test', conversationRef: ref, occurredAt: new Date().toISOString(), text, ...(context ? { context } : {}) }] });
  const ts = String(Date.now());
  const posted = await gateway.app.inject({ method: 'POST', url: '/v1/channels/web/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-r4-web-timestamp': ts, 'x-r4-web-signature': signWebBody(SECRET, ts, body) } });
  expect(posted.statusCode).toBe(200);
  for (let i = 0; i < 60; i += 1) {
    const r = await worker.worker.runOnce();
    await gateway.delivery.tick();
    if (r.kind === 'idle') break;
  }
  await gateway.delivery.tick();
  expect(queue, 'every scripted decision was asked for').toHaveLength(0);
  const taskId = (await pool.query<{ task_id: string }>('select task_id from inbound_events where provider_event_id = $1', [eventId])).rows[0]!.task_id;
  return { taskId, calls: requests.slice(before), replies: delivered.filter((d) => d.conversationRef === ref).map((d) => d.text) };
}

/** The task's steps in order: [decision type, outcome, origin, error code]. */
async function steps(taskId: string) {
  return (await pool.query<{ decision_type: string | null; outcome: string; origin: string; error_code: string | null }>(
    'select decision_type, outcome, origin, error_code from agent_run_steps where task_id = $1 order by created_at, iteration', [taskId],
  )).rows.map((r) => [r.decision_type, r.outcome, r.origin, r.error_code]);
}

beforeAll(async () => {
  edge = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (req.url === '/r4/v1/working') return void res.writeHead(204).end();
      delivered.push({ conversationRef: String(body.conversationRef), text: String(body.text) });
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: `edge-${delivered.length}` }));
    });
  });
  await new Promise<void>((resolve) => edge.listen(0, '127.0.0.1', resolve));
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  const env = {
    R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: 'sales-web@31', R4_PROD_ROLLOUT_PERCENT: '100', R4_PROD_IDENTITY_HASH_KEY: 'k'.repeat(40),
    R4_PROD_ALLOW_NETWORK: 'false', R4_PROD_HOLD_RECHECK_MS: '10', R4_DATABASE_URL: db.url,
    R4_WEB_ACCOUNT_REF: 'shop-test', R4_WEB_SHARED_SECRET: SECRET, R4_WEB_EDGE_URL: `http://127.0.0.1:${(edge.address() as { port: number }).port}`,
  };
  const lines: string[] = [];
  expect(await runProductionBootstrap(env, { out: (l) => lines.push(l), err: (l) => lines.push(l) }), lines.join('\n')).toBe(0);
  const production = loadProductionConfig(env);
  gateway = await createGatewayPlatform(
    { databaseUrl: db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', dbPoolMax: 4, gatewayId: 'web-gateway-079', dispatch: false, resumeAfterMs: 1000, workingSignal: false },
    composeSalesWebGateway({ pool, production, env }).bindings,
    { logger: createSilentLogger() },
  );
  await new PostgresProductionStore(pool).setControl({ scope: 'global', autonomyEnabled: true, reason: 'test', changedBy: 'test', correlationId: 'test' });
  const model = new FakeModelProvider((request) => {
    requests.push(request);
    const next = queue.shift();
    return next ? next(request) : respond('(unscripted model call)');
  });
  // The web page names products by the store's key (P105); the fixture catalog knows that product as BAR-OLY20.
  const base = new FixtureCatalog();
  const catalog: CatalogPort & { bindingKind: 'http' } = {
    bindingKind: 'http',
    search: (...a) => base.search(...a),
    getProductContext: (key, o) => base.getProductContext(key === 'P105' ? 'BAR-OLY20' : key, o),
    getItemContext: (...a) => base.getItemContext(...a),
  };
  // The fixture owner queues an email and never sends it: here it is sent at once (the capability then answers sent).
  owner = new FixtureQuoteV2Service();
  const getDelivery = owner.getDelivery.bind(owner);
  const quotes = Object.assign(owner, { bindingKind: 'http' as const, getDelivery: async (...a: Parameters<QuoteV2Service['getDelivery']>) => ({ ...(await getDelivery(...a)), status: 'sent' as const }) });
  const composition = composeSalesProductionWorker({
    pool, store: new PostgresProductionStore(pool), production, modelProvider: model, logger: createSilentLogger(),
    catalog, catalogDiscover: discover, shipping: Object.assign(new FixtureShipping() as ShippingService, { bindingKind: 'http' }),
    quotes, autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
    deskIngest: { url: 'http://127.0.0.1:9/desk', key: 'k'.repeat(40), fetch: (_u, init) => { desk.push(JSON.parse(init.body as string) as Record<string, unknown>); return Promise.resolve(new Response(JSON.stringify({ opportunityId: `opp_${desk.length}` }), { status: 200 })); } },
    taskObservations: new PostgresObservationStore(pool), storeKnowledge: () => Promise.resolve([]), storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
    replyNotices: { setNoticeAddress: () => Promise.resolve(true) },
  });
  worker = await createWorkerPlatform(
    {
      databaseUrl: db.url, logLevel: 'silent', dbPoolMax: 3, workerId: 'web-worker-079', leaseDurationMs: 120_000, heartbeatIntervalMs: 10_000, pollIntervalMs: 20, maxRunRecoveries: 3, maxRunFailureRecoveries: 1,
      execution: { maxIterations: 20, maxModelCalls: 20, maxReadCapabilityCalls: 20, maxRunDurationMs: 120_000, modelCallTimeoutMs: 60_000, maxWriteActions: 10 },
      context: { budget: { mode: 'unbounded' } },
    },
    composition.bindings,
    { logger: createSilentLogger() },
  );
}, 120_000);

afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await gateway?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await db?.drop().catch(() => undefined);
  await new Promise((resolve) => edge?.close(resolve));
});

describe('ADR-079 F2 (1): internal records in the then of the reply', () => {
  it('the reply goes out from one model call; the workspace update and the desk record run after it, governed, and the turn closes', async () => {
    const desks = desk.length;
    const { taskId, calls, replies } = await turn('rf-then-0001', 'Hola, busco una barra olímpica para mi casa', [
      () => respond('Te recomiendo la barra olímpica de 20 kg.', [act('sales.workspace.update', { operations: [{ op: 'add_item', productId: 'BAR-OLY20', quantity: 1 }] }), record('conversacion', 'compra', 'Busca una barra olímpica para su casa.')]),
    ]);
    expect(calls).toHaveLength(1);
    expect(replies).toEqual(['Te recomiendo la barra olímpica de 20 kg.']);
    expect(await steps(taskId)).toEqual([
      ['respond', 'recorded', 'model', null],
      ['propose_action', 'observed', 'platform', null],
      ['propose_action', 'observed', 'platform', null],
      ['wait', 'recorded', 'platform', null],
    ]);
    const actions = (await observationsOf(pool, taskId)).filter((o) => o.source.kind === 'action');
    expect(actions.map((o) => [o.source.capabilityId, o.outcome, o.source.kind === 'action' && o.source.receiptId !== null])).toEqual([['sales.workspace.update', 'succeeded', true], ['desk.opportunity.record', 'succeeded', true]]);
    expect(desk.slice(desks).map((d) => d.trigger)).toEqual(['conversacion']);
  });
});

describe('ADR-079 F2 (2, 3): the offer with replyWith; quote.create + quote.email in one decision', () => {
  const REF = 'rf-quote-0001';
  let offer = '';

  it('the offer is quote.preview\'s offerMessage, byte for byte, sent without a model call after the read', async () => {
    const { taskId, calls, replies } = await turn(REF, `Quiero cotizar una barra olímpica, sin despacho. Mi correo es ${EMAIL}`, [
      () => structured({ type: 'propose_action', capabilityId: 'sales.workspace.update', arguments: { operations: [{ op: 'add_item', productId: 'BAR-OLY20', quantity: 1 }, { op: 'exclude_shipping' }] } }),
      () => structured({ type: 'read_capability', capabilityId: 'quote.preview', arguments: {}, replyWith: 'offerMessage' }),
    ]);
    expect(calls).toHaveLength(2);
    const preview = (await observationsOf(pool, taskId)).find((o) => o.source.kind === 'capability' && o.source.capabilityId === 'quote.preview')!;
    const payload = preview.payload as { offerMessage: string; presentation: { offerMessage: string } };
    offer = payload.offerMessage;
    expect(offer).toBe(payload.presentation.offerMessage);
    expect(replies).toEqual([offer]);
    expect((await steps(taskId)).slice(-3)).toEqual([['read_capability', 'observed', 'model', null], ['respond', 'recorded', 'platform', null], ['wait', 'recorded', 'platform', null]]);
  });

  it('«sí, dale»: quote.create then quote.email ($from = the issued quoteNumber) in one model call, then the reply with the record in then', async () => {
    const issued = owner.quotes.length;
    const desks = desk.length;
    const { taskId, calls, replies } = await turn(REF, 'sí, dale', [
      (request) => structured({ type: 'propose_action', actions: [create(request), act('quote.email', { quoteNumber: { $from: 0, field: 'quoteNumber' }, email: EMAIL })] }),
      () => respond('Listo, te envié la cotización a tu correo.', [record('cotizacion', 'cotizacion', 'Cotizó una barra olímpica, sin despacho.')]),
    ]);
    expect(calls).toHaveLength(2);
    expect(owner.quotes).toHaveLength(issued + 1);
    expect(owner.deliveredTo).toEqual([EMAIL]);
    const actions = (await observationsOf(pool, taskId)).filter((o) => o.source.kind === 'action');
    const created = actions.find((o) => o.source.capabilityId === 'quote.create')!;
    const emailed = actions.find((o) => o.source.capabilityId === 'quote.email')!;
    const quoteNumber = (created.payload as { result: { quoteNumber: string } }).result.quoteNumber;
    expect(emailed).toMatchObject({ outcome: 'succeeded', payload: { result: { quoteNumber, status: 'sent' } } });
    expect(replies.at(-1)).toBe('Listo, te envié la cotización a tu correo.');
    expect(replies).toContain(offer);
    expect(desk.slice(desks).map((d) => d.trigger)).toEqual(['cotizacion']);
  });
});

describe('the offer the customer has just accepted is not sent again', () => {
  const REF = 'rf-quote-0003';
  const again = () => structured({ type: 'read_capability', capabilityId: 'quote.preview', arguments: {}, replyWith: 'offerMessage' });

  it('a question may be followed by the same offer; on «sí» a new read with replyWith sends nothing, the model is asked and issues', async () => {
    const first = await turn(REF, `Quiero cotizar una barra olímpica, sin despacho. Mi correo es ${EMAIL}`, [
      () => structured({ type: 'propose_action', capabilityId: 'sales.workspace.update', arguments: { operations: [{ op: 'add_item', productId: 'BAR-OLY20', quantity: 1 }, { op: 'exclude_shipping' }] } }),
      again,
    ]);
    const offer = first.replies[0]!;
    expect((await turn(REF, '¿eso incluye IVA?', [again])).replies).toEqual([offer, offer]);
    const issued = owner.quotes.length;
    const { calls, replies } = await turn(REF, 'sí', [
      again,
      (request) => {
        const reads = contextOf(request).observations.filter((o) => o.capabilityId === 'quote.preview').map((o) => o.payload as { offerMessage?: string; offerAlreadyAnswered?: string });
        expect(reads.filter((p) => p.offerAlreadyAnswered !== undefined && p.offerMessage === undefined)).toHaveLength(1);
        return structured({ type: 'propose_action', ...create(request) });
      },
      () => respond('Listo, tu cotización quedó emitida.'),
    ]);
    expect(calls).toHaveLength(3);
    expect(replies).toEqual([offer, offer, 'Listo, tu cotización quedó emitida.']);
    expect(owner.quotes).toHaveLength(issued + 1);
  });
});

describe('ADR-079 F2 (2): a changed offer is still refused at issuance; the sequence stops there', () => {
  it('the visitor answered a text that is not the offer: quote.create offer_not_presented, quote.email skipped, nothing issued or sent', async () => {
    const REF = 'rf-quote-0002';
    await turn(REF, `Cotízame una barra olímpica, sin despacho, a ${EMAIL}`, [
      () => structured({ type: 'propose_action', capabilityId: 'sales.workspace.update', arguments: { operations: [{ op: 'add_item', productId: 'BAR-OLY20', quantity: 1 }, { op: 'exclude_shipping' }] } }),
      () => structured({ type: 'read_capability', capabilityId: 'quote.preview', arguments: {} }),
      () => respond('Tu cotización: una barra olímpica, total $1. ¿La emito?'),
    ]);
    const [issued, sent] = [owner.quotes.length, owner.deliveredTo.length];
    const { taskId, calls, replies } = await turn(REF, 'sí, emítela', [
      (request) => structured({ type: 'propose_action', actions: [create(request), act('quote.email', { quoteNumber: { $from: 0, field: 'quoteNumber' }, email: EMAIL })], replyOnSuccess: 'Listo, te la envié a tu correo.' }),
      () => respond('Antes de emitirla te muestro la oferta exacta.'),
    ]);
    expect(calls).toHaveLength(2);
    expect([owner.quotes.length, owner.deliveredTo.length]).toEqual([issued, sent]);
    const tail = (await steps(taskId)).slice(-5);
    expect(tail.slice(0, 3)).toEqual([['propose_action', 'recorded', 'model', null], ['propose_action', 'observed', 'platform', null], ['propose_action', 'refused', 'platform', 'sequence_skipped']]);
    const created = (await observationsOf(pool, taskId)).filter((o) => o.source.kind === 'action' && o.source.capabilityId === 'quote.create').at(-1)!;
    expect(created.error).toMatchObject({ code: 'action_rejected', details: { domainCode: 'offer_not_presented' } });
    expect(replies.at(-1)).toBe('Antes de emitirla te muestro la oferta exacta.');
    expect(replies).not.toContain('Listo, te la envié a tu correo.');
  });
});

describe('ADR-079 F2 (4): a human request with replyOnSuccess', () => {
  it('a consultation registered: its text is the reply, one model call', async () => {
    const { taskId, calls, replies } = await turn('rf-human-0001', '¿La barra sirve para un rack de 2 pulgadas?', [
      () => structured({ type: 'request_consultation', question: '¿La barra olímpica de 20 kg sirve para un rack de 2 pulgadas?', contextRefs: [], blocking: false, options: ['Sí', 'No', 'Depende del rack'], replyOnSuccess: 'Lo confirmo con el equipo y te aviso por aquí.' }),
    ]);
    expect(calls).toHaveLength(1);
    expect(replies).toEqual(['Lo confirmo con el equipo y te aviso por aquí.']);
    expect((await pool.query('select kind, status from human_requests where task_id = $1', [taskId])).rows).toEqual([{ kind: 'consultation', status: 'requested' }]);
  });

  it('a handoff the platform refuses: no «te paso» goes out; the model decides again with the refusal', async () => {
    const { taskId, calls, replies } = await turn('rf-human-0002', 'Quiero hablar con una persona', [
      () => structured({ type: 'request_handoff', summary: 'Pide una persona', contextRefs: [randomUUID()], replyOnSuccess: 'Te paso con una persona del equipo.' }),
      () => respond('Te dejo el contacto del equipo.\n[[contacto]]'),
    ]);
    expect(calls).toHaveLength(2);
    expect(replies).toEqual(['Te dejo el contacto del equipo.\n[[contacto]]']);
    // Refused by the decision parser (an evidence reference that is not an observation of this task): an invalid decision.
    expect((await steps(taskId))[0]).toEqual([null, 'invalid', 'model', 'unknown_evidence']);
    expect((await pool.query('select 1 from human_requests where task_id = $1', [taskId])).rowCount).toBe(0);
  });

  it('a handoff registered: its reply is recorded with it (one model call) and the task is with humans', async () => {
    const { taskId, calls } = await turn('rf-human-0003', 'Quiero hablar con una persona, por favor', [
      () => structured({ type: 'request_handoff', summary: 'Pide una persona', contextRefs: [], replyOnSuccess: 'Te paso con una persona del equipo.' }),
    ]);
    expect(calls).toHaveLength(1);
    expect(await steps(taskId)).toEqual([['request_handoff', 'recorded', 'model', null], ['respond', 'recorded', 'platform', null]]);
    expect((await pool.query('select kind, status from human_requests where task_id = $1', [taskId])).rows).toEqual([{ kind: 'handoff', status: 'requested' }]);
  });

  // KNOWN DEFECT (reported, not fixed in F2; the web definition never hands off): the delivery owner cancels every agent
  // output of a task with an open handoff (decideDispatch: humanOwned → superseded_by_operator), the handoff's own
  // replyOnSuccess included, so only the platform's handoff notice reaches the contact. Must be settled before F3.
  it.fails('a handoff registered: the «te paso» text reaches the contact', async () => {
    const { taskId } = await turn('rf-human-0004', 'Necesito hablar con alguien del equipo', [
      () => structured({ type: 'request_handoff', summary: 'Pide una persona', contextRefs: [], replyOnSuccess: 'Te paso con una persona del equipo.' }),
    ]);
    expect((await pool.query('select status, cancel_reason from outbound_messages where task_id = $1 and origin = $2', [taskId, 'agent'])).rows).toEqual([{ status: 'accepted', cancel_reason: null }]);
  });
});

describe('ADR-079 F2 (5): the open product read before the first model call', () => {
  const REF = 'rf-page-0001';
  const productReads = async (taskId: string) => (await observationsOf(pool, taskId)).filter((o) => o.source.kind === 'capability' && o.source.capabilityId === 'catalog.get_product_context');

  it('on a product page the input carries the page context and the platform reads that product before the model is asked', async () => {
    let seen: string[] = [];
    const { taskId, calls, replies } = await turn(REF, '¿Cuánto pesa esta barra?', [
      (request) => {
        seen = contextOf(request).observations.filter((o) => o.outcome === 'succeeded').map((o) => o.capabilityId);
        return respond('Pesa 20 kg.');
      },
    ], { page: 'product', productId: 105, productAttributeId: 0 });
    expect(calls).toHaveLength(1);
    expect(seen).toEqual(['catalog.get_product_context']);
    expect(replies).toEqual(['Pesa 20 kg.']);
    expect((await pool.query('select context from task_inputs where task_id = $1', [taskId])).rows).toEqual([{ context: { page: 'product', productKey: 'P105' } }]);
    expect((await steps(taskId))[0]).toEqual(['read_capability', 'observed', 'platform', null]);
    expect((await productReads(taskId)).map((o) => o.outcome)).toEqual(['succeeded']);
  });

  it('without a product page there is no input context and nothing is prepared', async () => {
    const before = (await pool.query<{ task_id: string }>('select task_id from inbound_events where provider_event_id like $1 limit 1', [`evt-${REF}-%`])).rows[0]!.task_id;
    const reads = (await productReads(before)).length;
    const { taskId, calls } = await turn(REF, '¿Y tienen discos?', [() => respond('Sí, tenemos discos.')], { page: 'cart' });
    expect(taskId).toBe(before);
    expect(calls).toHaveLength(1);
    expect((await productReads(taskId)).length).toBe(reads);
    expect((await pool.query<{ context: unknown }>('select context from task_inputs where task_id = $1 order by received_at', [taskId])).rows.at(-1)).toEqual({ context: null });
    expect((await pool.query('select input_context from inbound_events where task_id = $1 and input_context is not null', [taskId])).rowCount).toBe(0);
  });
});
