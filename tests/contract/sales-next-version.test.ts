import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { loadProductionConfig, profileFingerprint, profileLabel, type ProductionProfile, type ProductionStore } from '@r4/live-ops';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { QUOTE_EMAIL_REQUIRED, SIGNED_UPGRADE_NOTE, loadSalesAgentDefinition, productContextOutput, quoteCreateV5Capability } from '@r4-sales/agent';
import type { GraphFile } from '../../agents/sales/src/capabilities/catalog-build-step.js';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import {
  SALES_AUTONOMOUS_QUOTE_PROFILES,
  SALES_COHORT_LANE_PROFILES,
  SALES_CONFIRMED_INTENT_PROFILES,
  SALES_DESK_SIGNALS_PROFILES,
  SALES_DETERMINISTIC_OFFER_PROFILES,
  SALES_F1_CANARY_LIMITS,
  SALES_F1_SHIPPING_PROFILES,
  SALES_HUMAN_REQUEST_NOTICE_PROFILES,
  SALES_INTENT_ACCEPTANCE_PROFILES,
  SALES_LANE_PROFILES,
  SALES_META_PROFILES,
  SALES_NEXT_VERSION_PROFILES,
  SALES_NON_PAUSING_CONSULTATION_PROFILES,
  SALES_PRODUCTION_PROFILES,
  SALES_PRODUCTION_PROFILE_V31,
  SALES_PRODUCTION_PROFILE_V31_GATE,
  SALES_PRODUCTION_PROFILE_V32,
  SALES_PRODUCTION_PROFILE_V32_GATE,
  SALES_QUOTE_DOCUMENT_PROFILES,
  SALES_QUOTE_RECOVERY_PROFILES,
  SALES_STOCK_COUNT_PROFILES,
  SALES_STORE_KNOWLEDGE_PROFILES,
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V26,
  SALES_WEB_PROFILE_V27,
  SALES_WEB_QUOTE_PROFILES,
  composeSalesProductionWorker,
  isQuoteLaneProfile,
  loadSalesWebAgentDefinition,
  readsStoreGraph,
  salesActionPolicyFor,
  salesAgentOf,
  selectedSalesProductionProfile,
} from '@r4-sales/agent/production';

/**
 * (ADR-078 N3, owner authorization 2026-12-05) The next Pesín versions: sales-production@32 (← @31) and sales-web@27
 * (← @26). Each is its base plus exactly ADR-078: the lane gains the build reads over the signed store graph; both read
 * the signed higher model, record desk.opportunity.record@3 (topic) and run a definition that only adds the ADR-078
 * blocks and the topic. The bases compose exactly as before, so a rollback is a version switch.
 */
const env = (profile: string) => loadProductionConfig({ R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false' });
const noStore = { readControls: () => Promise.reject(new Error('unused')), thread: () => Promise.reject(new Error('unused')) } as unknown as ProductionStore;
const http = <T extends object>(port: T) => Object.assign(Object.create(port) as T, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
/** A signed graph (fixture products): BENCH-FLAT's signed higher model is BENCH-FID. */
const SIGNED: GraphFile = {
  products: { 'BENCH-FLAT': { n: 'Banco plano', act: true, price: 69_990, kind: 'BENCH' }, 'BENCH-FID': { n: 'Banco ajustable FID', act: true, price: 139_990, kind: 'BENCH' } },
  view: { 'BENCH-FLAT': { 'up:a': ['BENCH-FID'] }, 'BENCH-FID': { 'up:b': ['BENCH-FLAT'] } },
  labels: {},
};
const signedGraph = { get: () => SIGNED };
const options = (profile: string) => ({
  pool: { query: () => Promise.reject(new Error('no db')) } as never, store: noStore, production: env(profile),
  modelProvider: { providerId: 'none', invoke: () => Promise.reject(new Error('unused')) }, logger: createSilentLogger(),
  catalog: Object.assign(new FixtureCatalog() as CatalogPort, { bindingKind: 'http' }), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
  quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
  deskIngest: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
  taskObservations: { listByTask: () => Promise.resolve([]) },
  storeKnowledge: () => Promise.resolve([]),
  storeGraph: signedGraph,
});
const composed = (profile: string) => composeSalesProductionWorker(options(profile));
const ids = (profile: string) => composed(profile).bindings.capabilities.list().map((c) => `${c.capabilityId}@${c.version}`).sort();
const sources = (profile: string) => (composed(profile).bindings.contextSources ?? []).map((s) => s.id);

let previousGraph: string | undefined;
beforeAll(() => {
  // The bases (web) still accept the exported file; the new versions never do.
  previousGraph = process.env.R4_EXP_GRAPH_FILE;
  const file = join(mkdtempSync(join(tmpdir(), 'r4-graph-')), 'graph.json');
  writeFileSync(file, JSON.stringify({ products: {}, view: {} }));
  process.env.R4_EXP_GRAPH_FILE = file;
});
afterAll(() => {
  if (previousGraph === undefined) delete process.env.R4_EXP_GRAPH_FILE;
  else process.env.R4_EXP_GRAPH_FILE = previousGraph;
});

type Definition = { instructions: string; version: number; description?: string | undefined };
const LANE_BLOCKS = ['Building a home gym (text only)', 'Higher model', 'Complaints', 'Offers'];
const WEB_BLOCKS = ['Higher model', 'Complaints', 'Offers'];
const cases: readonly { next: ProductionProfile; prev: ProductionProfile; label: string; prevLabel: string; agent: { agentId: string; version: number }; prevDef: () => Definition; nextDef: () => Definition; added: string[]; blocks: string[] }[] = [
  { next: SALES_PRODUCTION_PROFILE_V32, prev: SALES_PRODUCTION_PROFILE_V31, label: 'sales-production@32', prevLabel: 'sales-production@31', agent: { agentId: 'sales', version: 32 }, prevDef: () => loadSalesAgentDefinition(31), nextDef: () => loadSalesAgentDefinition(32), added: ['catalog.build_step@1', 'catalog.replacements@1'], blocks: LANE_BLOCKS },
  { next: SALES_WEB_PROFILE_V27, prev: SALES_WEB_PROFILE_V26, label: 'sales-web@27', prevLabel: 'sales-web@26', agent: { agentId: 'sales-web', version: 27 }, prevDef: () => loadSalesWebAgentDefinition(26), nextDef: () => loadSalesWebAgentDefinition(27), added: [], blocks: WEB_BLOCKS },
];

it('the next-version profiles are exactly sales-production@32 and sales-web@27 (and its successors sales-web@28, @29)', () => {
  expect([...SALES_NEXT_VERSION_PROFILES].sort()).toEqual(['sales-production@32', 'sales-web@27', 'sales-web@28', 'sales-web@29', 'sales-web@30', 'sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);
});

describe.each(cases)('$label: $prevLabel plus ADR-078', ({ next, prev, label, prevLabel, agent, prevDef, nextDef, added, blocks }) => {
  it('same domains and channel; capabilities = the base plus exactly the build reads (lane); its own version and fingerprint', () => {
    const { version: _a, description: _b, capabilities: capsNext, ...restNext } = next;
    const { version: _c, description: _d, capabilities: capsPrev, ...restPrev } = prev;
    expect(restNext).toEqual(restPrev);
    expect(capsNext.slice(0, capsPrev.length)).toEqual(capsPrev);
    expect(capsNext.slice(capsPrev.length).map((c) => c.capabilityId)).toEqual(added.map((a) => a.split('@')[0]));
    expect(profileFingerprint(next)).not.toBe(profileFingerprint(prev));
    expect(salesAgentOf(next)).toEqual(agent);
    expect(readsStoreGraph(next)).toBe(true);
  });

  it('composes the base plus the build reads, with desk.opportunity.record@3 instead of @2; same policy and context sources', () => {
    const expected = [...ids(prevLabel).filter((c) => c !== 'desk.opportunity.record@2'), 'desk.opportunity.record@3', ...added].sort();
    expect(ids(label)).toEqual(expected);
    expect(ids(prevLabel)).toContain('desk.opportunity.record@2');
    expect(salesActionPolicyFor(next)).toBe(salesActionPolicyFor(prev));
    expect(sources(label)).toEqual(sources(prevLabel));
  });

  it('refuses to compose without the signed store graph (no graph, or only the exported file): fails closed', () => {
    const { storeGraph: _g, ...without } = options(label);
    expect(() => composeSalesProductionWorker(without)).toThrow(new RegExp(`${label} reads the signed store graph but none was loaded`));
    expect(() => composeSalesProductionWorker({ ...without, storeGraph: process.env.R4_EXP_GRAPH_FILE! })).toThrow(/reads the signed store graph but none was loaded/);
    // The base never needs the signed graph.
    expect(() => composeSalesProductionWorker({ ...without, production: env(prevLabel) })).not.toThrow();
  });

  it('a product read carries derived.signedUpgrade only with a signed up relation; the base never does', async () => {
    const read = async (profile: string, productKey: string) => {
      const cap = composed(profile).bindings.capabilities.resolve('catalog.get_product_context')!;
      expect(cap.definition.description.endsWith(SIGNED_UPGRADE_NOTE), profile).toBe(profile === label);
      return productContextOutput.parse(await (cap as unknown as { handler: (i: unknown, c: unknown) => Promise<unknown> }).handler({ productKey }, { signal: new AbortController().signal, execution: { taskId: 't', correlationId: 'c' } }));
    };
    const up = await read(label, 'BENCH-FLAT');
    expect(up.status === 'found' && up.derived.signedUpgrade).toEqual({ productKey: 'BENCH-FID' });
    const none = await read(label, 'BENCH-FID');
    expect(none.status === 'found' && 'signedUpgrade' in none.derived).toBe(false);
    const base = await read(prevLabel, 'BENCH-FLAT');
    expect(base.status === 'found' && 'signedUpgrade' in base.derived).toBe(false);
  });

  it('inherits every label-keyed control of the base (the synthetic canary list excepted: @32 needs the signed graph)', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES];
    for (const set of sets) expect(set.has(label), [...set].join(',')).toBe(set.has(prevLabel));
    const lists = [SALES_HUMAN_REQUEST_NOTICE_PROFILES, SALES_COHORT_LANE_PROFILES, SALES_LANE_PROFILES.map(profileLabel), SALES_PRODUCTION_PROFILES.map(profileLabel), SALES_WEB_PROFILES.map(profileLabel), SALES_META_PROFILES.map(profileLabel)];
    for (const list of lists) expect(list.includes(label)).toBe(list.includes(prevLabel));
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain(label);
    expect(isQuoteLaneProfile(next)).toBe(isQuoteLaneProfile(prev));
  });

  it('definition: only the ADR-078 blocks after their anchors, and the topic in the desk rule (plus version and description)', () => {
    const a = prevDef();
    const b = nextDef();
    const before = a.instructions.split('\n\n');
    const after = b.instructions.split('\n\n');
    const isNew = (p: string) => blocks.some((h) => p.startsWith(`${h}\n`));
    expect(after.filter(isNew).map((p) => p.split('\n')[0])).toEqual(blocks);
    for (const h of blocks) expect(a.instructions, h).not.toContain(`\n\n${h}\n`);
    const kept = after.filter((p) => !isNew(p));
    expect(kept).toHaveLength(before.length);
    const desk = before.findIndex((p) => p.startsWith('Sales opportunities (internal)'));
    // On the web, the formal-quote rule also asks for the email with the delivery question (owner 2026-12-05).
    const quoteEmail = ' Ask for the email in the same message as the delivery question, and never present the offer or call quote.create before the visitor has written an email address in this conversation: this chat shows no PDF, so the platform refuses to issue a quote nobody would receive (email_required).';
    expect(b.instructions.includes(quoteEmail)).toBe(label === 'sales-web@27');
    kept.forEach((p, i) => { if (i !== desk) expect(p.replace(quoteEmail, '')).toBe(before[i]); });
    // The desk rule only gains the topic (and, on the web, the complaint among its handoff moments).
    const topic = / topic: only with trigger consulta or traspaso, and then always, from the closed list: [^.]*\./;
    expect(kept[desk]).toMatch(topic);
    expect(kept[desk]!.replace(topic, '').replace(' when you pass a complaint to after-sales (trigger=traspaso, topic=reclamo);', '')).toBe(before[desk]);
    for (const t of ['producto', 'precio', 'stock', 'despacho', 'retiro', 'pago', 'mayorista', 'estado_pedido', 'entrega', 'garantia', 'armado', 'mantencion', 'reclamo', 'otros']) expect(kept[desk]).toContain(t);
    const { instructions: _a, version: _b, description: _c, ...restNext } = b;
    const { instructions: _d, version: _e, description: _f, ...restPrev } = a;
    expect(restNext).toEqual(restPrev);
    expect(b.version).toBe(agent.version);
  });

  it('the blocks state the ADR-078 rules (no fixed customer texts)', () => {
    const text = nextDef().instructions;
    for (const rule of ['derived.signedUpgrade', 'at most once per conversation', 'before quoting it', 'the concrete difference both products\' data show', 'never that it is better or premium in general', 'never bring it up again', 'Without derived.signedUpgrade there is no higher model',
      'A question about warranty, returns or exchanges without a problem of their own is not a complaint', 'never promise a refund, an exchange, a return, a date or any compensation', 'topic=reclamo',
      'both prices as the catalog gives them', 'Never grant, invent or promise a discount of your own']) expect(text, rule).toContain(rule);
    // The base's rule stays: a higher model is an option, not a push to buy more.
    if (label === 'sales-production@32') expect(text).toContain('Ayuda a elegir bien, no a comprar más.');
  });
});

describe('sales-production@32: the text-only build and the complaint handoff on WhatsApp', () => {
  it('builds with catalog.build_step within the stated budget, at most three options as text, complements on what was chosen', () => {
    const block = loadSalesAgentDefinition(32).instructions.split('\n\n').find((p) => p.startsWith('Building a home gym (text only)'))!;
    for (const rule of ['no cards or buttons', 'budgetMaxClp = the customer\'s stated budget', 'at most three of the options', 'each with its name and price', 'never go above the budget', 'Complements only on what the customer already chose', 'catalog.replacements']) expect(block, rule).toContain(rule);
    expect(block).not.toMatch(/\[\[/);
  });

  it('a complaint is recorded and handed off (request_handoff); the web never hands off and asks for the purchase email instead', () => {
    const lane = loadSalesAgentDefinition(32).instructions;
    expect(lane).toContain('Record it with desk.opportunity.record (trigger=traspaso, topic=reclamo) and then use request_handoff');
    const web = loadSalesWebAgentDefinition(27).instructions;
    for (const rule of ['ask for the email they bought with, and the order number if they have it', 'Never check that email, never confirm or show order data from it', 'the after-sales contact from the signed store knowledge', 'Still never use request_handoff on this website']) expect(web, rule).toContain(rule);
  });

  it("@31's gate (except its registration and authorization) plus the desk @3, the signed graph, the L3, the @32 registration and the authorization", () => {
    const inherited = SALES_PRODUCTION_PROFILE_V31_GATE.filter((g) => g.id !== 'profile-31-registered' && g.id !== 'explicit-authorization');
    expect(SALES_PRODUCTION_PROFILE_V32_GATE.map((g) => g.id)).toEqual([...inherited.map((g) => g.id), 'desk-accepts-record-v3', 'signed-graph-loaded', 'next-version-l3', 'profile-32-registered', 'explicit-authorization']);
    expect(SALES_PRODUCTION_PROFILE_V32_GATE.every((g) => g.blocking)).toBe(true);
    expect(SALES_PRODUCTION_PROFILE_V32_GATE.at(-1)!.requirement).toMatch(/by exact SHA; @31 kept as rollback/);
  });

  it('lane only, never a production profile; first in the cohort lanes, @31 its rollback', () => {
    expect(() => selectedSalesProductionProfile(env('sales-production@32').config)).toThrow(/not a Sales production profile/);
    expect(selectedSalesProductionProfile(env('sales-production@32').config, { lane: true })).toBe(SALES_PRODUCTION_PROFILE_V32);
    expect(SALES_COHORT_LANE_PROFILES.slice(0, 2)).toEqual(['sales-production@32', 'sales-production@31']);
    expect(readsStoreGraph(SALES_PRODUCTION_PROFILE_V31)).toBe(false);
  });
});

describe('sales-web@27: no formal quote without the visitor\'s email (owner 2026-12-05)', () => {
  // Only the email gate runs here: with an address, the next step (the kill switch, engaged) answers instead.
  const capability = (requireCustomerEmail: boolean, texts: readonly string[]) => quoteCreateV5Capability({
    store: { quoteV2Request: () => Promise.resolve(null) } as never,
    quotes: {} as never,
    catalog: {} as never,
    shipping: {} as never,
    limits: SALES_F1_CANARY_LIMITS,
    conversation: { thread: () => Promise.resolve(texts.map((text) => ({ kind: 'contact', text }))) } as never,
    admission: { admit: () => Promise.resolve({ admitted: false, reason: 'test' }) },
    requireCustomerEmail,
  });
  const run = (requireCustomerEmail: boolean, texts: readonly string[]) =>
    capability(requireCustomerEmail, texts).execute({ previewId: 'p' }, { executionKey: 'k', attempt: 1, execution: { taskId: 't' } } as never);

  it('refuses before anything is decided when the visitor wrote no email; passes the gate once they did', async () => {
    expect(await run(true, ['quiero la cotización', 'con despacho a Ñuñoa', 'sí'])).toMatchObject({ status: 'failed', code: QUOTE_EMAIL_REQUIRED });
    expect(await run(true, ['sí, a ana.perez@gmail.com.'])).toMatchObject({ code: 'autonomy_disabled' });
    expect(await run(false, ['sí'])).toMatchObject({ code: 'autonomy_disabled' });
  });

  it('only sales-web@27 and its successors @28 and @29 require it', () => {
    expect([...SALES_WEB_EMAIL_REQUIRED_PROFILES]).toEqual(['sales-web@27', 'sales-web@28', 'sales-web@29', 'sales-web@30', 'sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);
  });
});
