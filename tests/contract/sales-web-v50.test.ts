import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_MAX_CHARS, LOAD_SKILL_CAPABILITY_ID, skillInstructions, type Observation, type SkillSet } from '@r4/contracts';
import { loadedSkills, type SkillSetReader } from '@r4/context-compiler';
import { createSilentLogger } from '@r4/observability';
import { loadProductionConfig, profileFingerprint, profileLabel, type ProductionStore } from '@r4/live-ops';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import * as production from '@r4-sales/agent/production';
import {
  SALES_BAD_RATING_HEADER,
  SALES_F1_CANARY_LIMITS,
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V49,
  SALES_WEB_PROFILE_V50,
  allLoaded,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  loadSalesWebSkills,
  readSkillFile,
  salesActionPolicyFor,
  salesAgentOf,
  skillChanges,
  withSkills,
} from '@r4-sales/agent/production';

/** (ADR-085) sales-web@50 = sales-web@49 whose rules are skills, and the pack's first set = the text of @49 by topic. */
const prodEnv = (profile: string) => ({ R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false' });
const noStore = { readControls: () => Promise.reject(new Error('unused')), thread: () => Promise.reject(new Error('unused')) } as unknown as ProductionStore;
const http = <T extends object>(port: T) => Object.assign(Object.create(port) as T, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const options = (profile: string, skillSets?: SkillSetReader) => ({
  pool: { query: () => Promise.reject(new Error('no db')) } as never, store: noStore, production: loadProductionConfig(prodEnv(profile)),
  modelProvider: { providerId: 'none', invoke: () => Promise.reject(new Error('unused')) }, logger: createSilentLogger(),
  catalog: Object.assign(new FixtureCatalog() as CatalogPort, { bindingKind: 'http' }), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
  quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
  deskIngest: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
  taskObservations: { listByTask: () => Promise.resolve([]) },
  storeKnowledge: () => Promise.resolve([]),
  storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
  incoming: { master: { current: () => Promise.reject(new Error('unused')) }, presale: null, presaleStoreUrl: null } as never,
  ...(skillSets ? { skillSets } : {}),
});
const composed = (profile: string, skillSets?: SkillSetReader) => composeSalesProductionWorker(options(profile, skillSets)).bindings;
const ids = (profile: string) => composed(profile).capabilities.list().map((c) => `${c.capabilityId}@${String(c.version)}`).sort();
const candidate = (version: number) => readFileSync(new URL(`../../agents/sales/candidates/sales-web.v${String(version)}.candidate.json`, import.meta.url), 'utf8');
const set: SkillSet = loadSalesWebSkills();
const lines = (text: string) => text.split('\n').filter((l) => l !== '');
const loaded = (texts: string[], used: string[] = []) => loadedSkills(set, { texts, observations: used.map((capabilityId) => ({ source: { kind: 'capability', capabilityId }, payload: null }) as Pick<Observation, 'source' | 'payload'>) }).map((s) => s.id);

describe('sales-web@50: sales-web@49 whose rules are skills', () => {
  it('the profile of @49 plus skills.load, in every label-keyed control of @49; not a canary profile', () => {
    const { version: _a, description: _b, capabilities: next, ...rest } = SALES_WEB_PROFILE_V50;
    const { version: _c, description: _d, capabilities: prev, ...before } = SALES_WEB_PROFILE_V49;
    expect(rest).toEqual(before);
    expect(next).toEqual([...prev, { capabilityId: LOAD_SKILL_CAPABILITY_ID, domain: 'sales-workspace', effect: 'read' }]);
    expect(profileFingerprint(SALES_WEB_PROFILE_V50)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V49));
    expect(salesAgentOf(SALES_WEB_PROFILE_V50)).toEqual({ agentId: 'sales-web', version: 50 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V50)).toBe(salesActionPolicyFor(SALES_WEB_PROFILE_V49));
    const labelSets = Object.entries(production).filter((e): e is [string, ReadonlySet<string>] => e[1] instanceof Set && [...e[1]].every((v) => typeof v === 'string' && v.includes('@')));
    expect(labelSets.length).toBeGreaterThan(15);
    for (const [name, labels] of labelSets) expect(labels.has('sales-web@50'), name).toBe(labels.has('sales-web@49'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@50');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@50');
  });

  it('composes the capabilities and sources of @49 plus skills.load; the sets only when the deployment gives them', () => {
    expect(ids('sales-web@50')).toEqual([...ids('sales-web@49'), `${LOAD_SKILL_CAPABILITY_ID}@1`].sort());
    expect(composed('sales-web@50').contextSources!.map((s) => s.id)).toEqual(composed('sales-web@49').contextSources!.map((s) => s.id));
    const reader: SkillSetReader = { current: () => Promise.resolve(null) };
    expect(composed('sales-web@50').skills).toBeUndefined();
    expect(composed('sales-web@50', reader).skills).toBe(reader);
    expect(composed('sales-web@49', reader).skills).toBeUndefined();
  });

  it('definition v49 is unchanged (it is registered in QA), and v50 = v49 plus the name of its set and the scope', () => {
    expect(createHash('sha256').update(JSON.stringify(JSON.parse(candidate(49)))).digest('hex')).toBe('a33d7527cbf1180c76467b45978ff8c60b68977f9a9acd367af313426acd5c6c');
    const { version: _va, description: _da, capabilityScopes: sa, skills: ka, ...ra } = loadSalesWebAgentDefinition(49);
    const { version: _vb, description: _db, capabilityScopes: sb, skills: kb, ...rb } = loadSalesWebAgentDefinition(50);
    expect(rb).toEqual(ra);
    expect(sb).toEqual([...sa, 'skills.read']);
    expect([ka, kb]).toEqual([[], ['sales-web']]);
  });
});

describe("the pack's first skill set", () => {
  it('has every line of @49 exactly once; only titles are new', () => {
    const titles = ['Limits', 'Availability', 'Catalog', 'Delivery and pickup', 'What the customer states', 'Consulting the team', 'Platform turns', 'Formal quote', 'Volume or special prices'];
    const before = lines(loadSalesWebAgentDefinition(49).instructions).filter((l) => l !== 'Capabilities').sort();
    const after = set.skills.flatMap((s) => lines(s.text));
    expect(after.filter((l) => !titles.includes(l)).sort()).toEqual(before);
    expect(after.filter((l) => titles.includes(l))).toHaveLength(titles.length);
  });

  it('five skills load on demand and leave a shorter text in every call; all loaded, it still fits', () => {
    expect(set.skills.filter((s) => s.load === 'on_demand').map((s) => s.id)).toEqual(['cotizacion', 'gimnasio', 'postventa', 'precios-especiales', 'mala-valoracion']);
    expect(skillInstructions(set).length).toBeLessThan(31_000);
    const all = skillInstructions(allLoaded(set));
    expect(all.length).toBeLessThanOrEqual(AGENT_INSTRUCTIONS_MAX_CHARS);
    expect(all).not.toContain('Skills\n');
  });

  it.each([
    ['hola, ¿tienen bancos planos?', []],
    ['¿me puedes hacer una cotización?', ['cotizacion']],
    ['Armar mi gimnasio en casa', ['gimnasio']],
    ['¿cuándo me llega mi pedido?', ['postventa']],
    ['compré una trotadora hace un mes y no llega', ['postventa']],
    ['se me quebró el rodillo', ['postventa']],
    ['¿hacen descuento si llevo 20?', ['precios-especiales']],
    ['somos distribuidores', ['precios-especiales']],
    ['necesito 30 discos bumper para un box', ['precios-especiales']],
    ['estoy equipando mi garage para entrenar', ['gimnasio']],
    // The rating's rules send the agent to the after-sales ones, so both load.
    [`${SALES_BAD_RATING_HEADER} El cliente valoró esta conversación como «Mal»`, ['postventa', 'mala-valoracion']],
  ])('«%s» loads %j', (text, expected) => expect(loaded([text])).toEqual(expected));

  it('a quote or a gym in progress keeps its rules whatever the customer writes', () => {
    expect(loaded(['dale'], ['quote.preview'])).toEqual(['cotizacion']);
    expect(loaded(['Garage'], ['catalog.build_step'])).toEqual(['gimnasio']);
  });

  it('a correction replaces one skill in its place, and a new one goes at the end', () => {
    const next = withSkills(set, [{ ...set.skills[3]!, text: 'Availability\n- New rule.' }, { id: 'tallas', title: 'Tallas', load: 'on_demand', when: 'Pregunta por una talla.', words: ['talla'], text: 'Sizes\n- One.' }]);
    expect(next.skills.map((s) => s.id)).toEqual([...set.skills.map((s) => s.id), 'tallas']);
    expect(skillChanges(set, next)).toEqual({ added: ['tallas'], removed: [], changed: ['disponibilidad'] });
  });
});

describe('the advice and closing skills and a correction of cotizacion, to add to the set (sales-web-asesoria.skills.json)', () => {
  const added = readSkillFile(JSON.parse(readFileSync(new URL('../../agents/sales/skills/sales-web-asesoria.skills.json', import.meta.url), 'utf8')));
  const next = withSkills(set, added);
  const load = (text: string) => loadedSkills(next, { texts: [text], observations: [] }).map((s) => s.id);

  it('four skills on demand: every call only grows by their line in the index', () => {
    expect(skillChanges(set, next)).toEqual({ added: ['tallas', 'guia-por-categoria', 'objeciones', 'cierre'], removed: [], changed: ['cotizacion'] });
    expect(added.every((s) => s.load === 'on_demand')).toBe(true);
    expect(skillInstructions(next).length - skillInstructions(set).length).toBe(added.reduce((n, s) => (s.id === 'cotizacion' ? n : n + `\n- ${s.id}: ${s.when}`.length), 0));
  });

  it('the correction of cotizacion is one line: the same quote asked again is resent at once', () => {
    const [before, after] = [set, next].map((from) => from.skills.find((s) => s.id === 'cotizacion')!);
    expect({ ...after, text: before!.text }).toEqual(before);
    const changed = lines(after!.text).filter((l) => !lines(before!.text).includes(l));
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain('send that quoteNumber again with quote.email to the address they already wrote, without asking for it again');
  });

  it.each([
    ['cómo sé mi talla de cinturón', ['tallas']],
    ['Ayúdame a elegir', ['guia-por-categoria']],
    ['quiero algo para regalarle a un amigo', ['guia-por-categoria']],
    ['tengo una barra de 2,5 cm, ¿me sirven los discos olímpicos?', ['guia-por-categoria']],
    ['¿qué diferencia hay entre estos dos?', ['guia-por-categoria']],
    ['es muy caro el envío', ['objeciones']],
    ['ya, lo voy a pensar', ['objeciones']],
    ['ok, la voy a comprar', ['cierre']],
    ['no me deja pagar', ['cierre']],
    // A lower price elsewhere: no discounts (special prices) and how to answer the doubt.
    ['lo vi más barato en otra tienda', ['precios-especiales', 'objeciones']],
    ['hola, ¿tienen bancos planos?', []],
    ['soy Carolina, ¿a qué hora abren?', []],
  ])('«%s» loads %j', (text, expected) => expect(load(text)).toEqual(expected));
});
