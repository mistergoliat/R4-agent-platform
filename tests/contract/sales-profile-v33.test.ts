import { describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { loadProductionConfig, profileFingerprint, profileLabel, type ProductionProfile, type ProductionStore } from '@r4/live-ops';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import type { CustomerHistory } from '@r4-adapters/customer-history-http';
import { CUSTOMER_HISTORY_DOMAIN, OWNED_AND_SUGGESTED_CAPABILITY_ID, OWNED_AND_SUGGESTED_SCOPE, loadSalesAgentDefinition, ownedAndSuggestedOutput } from '@r4-sales/agent';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import * as production from '@r4-sales/agent/production';
import {
  SALES_COHORT_LANE_PROFILES,
  SALES_F1_CANARY_LIMITS,
  SALES_LANE_PROFILES,
  SALES_META_PROFILES,
  SALES_PRODUCTION_PROFILES,
  SALES_PRODUCTION_PROFILE_V32,
  SALES_PRODUCTION_PROFILE_V32_GATE,
  SALES_PRODUCTION_PROFILE_V33,
  SALES_PRODUCTION_PROFILE_V33_GATE,
  SALES_WEB_PROFILES,
  composeSalesProductionWorker,
  isQuoteLaneProfile,
  loadSalesMetaAgentDefinition,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
  salesMetaAgentOf,
  salesWebAgentVersion,
  selectedSalesProductionProfile,
  type SalesProductionWorkerOptions,
} from '@r4-sales/agent/production';

/**
 * (ADR-083) sales-production@33 = sales-production@32 plus customer.owned_and_suggested@1 on its own REAL domain, pinned to
 * definition v33 (v32 plus the «Lo que el cliente ya tiene» block). WhatsApp only: no web or Meta version grants it.
 * A lane candidate: registered, selectable only as a lane, active nowhere. Invented data only.
 */
const V33 = 'sales-production@33';
const V32 = 'sales-production@32';
const env = (profile: string) => loadProductionConfig({ R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false' });
const http = <T extends object>(port: T) => Object.assign(Object.create(port) as T, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
/** The conversation's trusted binding: an open WhatsApp conversation with an invented number. */
const store = {
  readControls: () => Promise.reject(new Error('unused')),
  thread: () => Promise.reject(new Error('unused')),
  bindingByTask: () => Promise.resolve({ channel: 'whatsapp', recipientRef: '56900000001', status: 'open' }),
} as unknown as ProductionStore;
const options = (profile: string): SalesProductionWorkerOptions => ({
  pool: { query: () => Promise.reject(new Error('no db')) } as never, store, production: env(profile),
  modelProvider: { providerId: 'none', invoke: () => Promise.reject(new Error('unused')) }, logger: createSilentLogger(),
  catalog: Object.assign(new FixtureCatalog() as CatalogPort, { bindingKind: 'http' }), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
  quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
  deskIngest: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
  taskObservations: { listByTask: () => Promise.resolve([]) },
  storeKnowledge: () => Promise.resolve([]),
  storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
});
const composed = (profile: string, extra: Partial<SalesProductionWorkerOptions> = {}) => composeSalesProductionWorker({ ...options(profile), ...extra });
const ids = (profile: string) => composed(profile).bindings.capabilities.list().map((c) => `${c.capabilityId}@${c.version}`).sort();
const sources = (profile: string) => (composed(profile).bindings.contextSources ?? []).map((s) => s.id);
const grants = (profile: ProductionProfile) => profile.capabilities.some((c) => c.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID) || CUSTOMER_HISTORY_DOMAIN in profile.domains;

describe('sales-production@33: sales-production@32 plus what the customer already has (ADR-083)', () => {
  it('the same profile as @32 plus one read on its own REAL domain; the customer domain stays UNAVAILABLE', () => {
    const { version: _a, description: _b, capabilities: caps33, domains: domains33, ...rest33 } = SALES_PRODUCTION_PROFILE_V33;
    const { version: _c, description: _d, capabilities: caps32, domains: domains32, ...rest32 } = SALES_PRODUCTION_PROFILE_V32;
    expect(rest33).toEqual(rest32);
    expect(SALES_PRODUCTION_PROFILE_V33.channel.id).toBe('whatsapp');
    expect(caps33.slice(0, caps32.length)).toEqual(caps32);
    expect(caps33.slice(caps32.length)).toEqual([{ capabilityId: 'customer.owned_and_suggested', domain: 'customer-history', effect: 'read' }]);
    const { [CUSTOMER_HISTORY_DOMAIN]: history, ...others } = domains33;
    expect(others).toEqual(domains32);
    expect(history).toMatchObject({ status: 'REAL', contractRef: expect.stringContaining('ADR-083') as string });
    expect(domains33.customer?.status).toBe('UNAVAILABLE');
    expect(profileFingerprint(SALES_PRODUCTION_PROFILE_V33)).not.toBe(profileFingerprint(SALES_PRODUCTION_PROFILE_V32));
    expect(salesAgentOf(SALES_PRODUCTION_PROFILE_V33)).toEqual({ agentId: 'sales', version: 33 });
    expect(SALES_PRODUCTION_PROFILE_V32.capabilities.some((c) => c.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID)).toBe(false);
  });

  it("composes exactly @32's capabilities plus customer.owned_and_suggested@1; same action policy and context sources", () => {
    expect(ids(V33)).toEqual([...ids(V32), 'customer.owned_and_suggested@1'].sort());
    expect(salesActionPolicyFor(SALES_PRODUCTION_PROFILE_V33)).toBe(salesActionPolicyFor(SALES_PRODUCTION_PROFILE_V32));
    expect(sources(V33)).toEqual(sources(V32));
    const report = composed(V33).report;
    expect(report.domains[CUSTOMER_HISTORY_DOMAIN]).toBe('REAL');
    expect(report.capabilities.find((c) => c.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID)).toMatchObject({ available: true });
    // A read: it is not a governed write of the profile.
    expect(Object.values(report.writes).flat()).not.toContain(OWNED_AND_SUGGESTED_CAPABILITY_ID);
  });

  it('composed: without the services it answers that there is no history; with them it reads by the phone of the conversation binding', async () => {
    const run = async (extra: Partial<SalesProductionWorkerOptions>) => {
      const capability = composed(V33, extra).bindings.capabilities.resolve(OWNED_AND_SUGGESTED_CAPABILITY_ID)!;
      expect(capability.definition.requiredScopes).toEqual([OWNED_AND_SUGGESTED_SCOPE]);
      return ownedAndSuggestedOutput.parse(await (capability as unknown as { handler: (i: unknown, c: unknown) => Promise<unknown> }).handler({}, { signal: new AbortController().signal, execution: { taskId: 't', correlationId: 'c' } }));
    };
    expect(await run({})).toEqual({ history: 'none' });
    const asked: string[] = [];
    const found: CustomerHistory = {
      status: 'found',
      owned: [{ productKey: 'BAR-OLY20', name: 'Barra olímpica 20 kg', lastPurchasedOn: '2026-03' }],
      suggestions: [{ productKey: 'PLT-BUMP-60', name: 'Set discos bumper 60 kg', relationLabel: 'Discos sugeridos', anchorName: 'Barra olímpica 20 kg' }],
      suggestionsFailure: null,
    };
    expect(await run({ customerHistory: { ownedAndSuggested: (phone) => (asked.push(phone), Promise.resolve(found)) } })).toEqual({
      history: 'found',
      owned: [{ productKey: 'BAR-OLY20', name: 'Barra olímpica 20 kg', lastPurchasedOn: '2026-03' }],
      suggestions: [{ productKey: 'PLT-BUMP-60', name: 'Set discos bumper 60 kg', why: 'Discos sugeridos para tu Barra olímpica 20 kg' }],
    });
    expect(asked).toEqual(['+56900000001']);
  });

  it('WhatsApp only: no web, Meta, production, canary or earlier lane version grants it, composes it or is told about it', () => {
    const others = [...SALES_WEB_PROFILES, ...SALES_META_PROFILES, ...SALES_PRODUCTION_PROFILES, ...SALES_LANE_PROFILES, ...CANARY_PROFILES].filter((p) => p !== SALES_PRODUCTION_PROFILE_V33);
    expect(others.length).toBeGreaterThan(60);
    expect(others.filter(grants).map(profileLabel)).toEqual([]);
    expect(grants(SALES_PRODUCTION_PROFILE_V33)).toBe(true);
    expect(ids('sales-web@30')).not.toContain('customer.owned_and_suggested@1');
    expect(ids(V32)).not.toContain('customer.owned_and_suggested@1');
    const told = (d: { instructions: string; capabilityScopes: readonly string[] }) => d.capabilityScopes.includes(OWNED_AND_SUGGESTED_SCOPE) || d.instructions.includes(OWNED_AND_SUGGESTED_CAPABILITY_ID);
    for (const p of SALES_WEB_PROFILES) expect(told(loadSalesWebAgentDefinition(salesWebAgentVersion(p)!)), profileLabel(p)).toBe(false);
    for (const p of SALES_META_PROFILES) {
      const agent = salesMetaAgentOf(p)!;
      expect(told(loadSalesMetaAgentDefinition(agent.agentId, agent.version)), profileLabel(p)).toBe(false);
    }
    expect(told(loadSalesAgentDefinition(32))).toBe(false);
    expect(told(loadSalesAgentDefinition(33))).toBe(true);
  });

  it('inherits every label-keyed control of @32: whatever names @32 names @33', () => {
    const labelsOf = (value: unknown): string[] => {
      const items = value instanceof Set ? [...(value as Set<unknown>)] : Array.isArray(value) ? (value as unknown[]) : value !== null && typeof value === 'object' ? Object.keys(value) : [];
      return items.flatMap((item) => (typeof item === 'string' ? [item] : item !== null && typeof item === 'object' && 'version' in item && 'channel' in item ? [profileLabel(item as ProductionProfile)] : []));
    };
    const naming32 = Object.entries(production).filter(([, value]) => labelsOf(value).includes(V32)).map(([name]) => name);
    expect(naming32.length).toBeGreaterThan(15);
    expect(naming32.filter((name) => !labelsOf((production as Record<string, unknown>)[name]).includes(V33))).toEqual([]);
    for (const list of [SALES_PRODUCTION_PROFILES, SALES_WEB_PROFILES, SALES_META_PROFILES, CANARY_PROFILES]) expect(list.map(profileLabel)).not.toContain(V33);
    expect(isQuoteLaneProfile(SALES_PRODUCTION_PROFILE_V33)).toBe(true);
  });

  it('definition v33 = v32 plus exactly the «Lo que el cliente ya tiene» block, its scope, the version and the description', () => {
    const a = loadSalesAgentDefinition(32);
    const b = loadSalesAgentDefinition(33);
    const before = a.instructions.split('\n\n');
    const after = b.instructions.split('\n\n');
    const at = after.findIndex((p) => p.startsWith('Lo que el cliente ya tiene\n'));
    expect(at).toBe(before.findIndex((p) => p.startsWith('Sales opportunities (internal)')));
    expect(at).toBeGreaterThan(0);
    expect([...after.slice(0, at), ...after.slice(at + 1)]).toEqual(before);
    const { instructions: _a, version: _b, description: _c, capabilityScopes: scopes33, ...rest33 } = b;
    const { instructions: _d, version: _e, description: _f, capabilityScopes: scopes32, ...rest32 } = a;
    expect(rest33).toEqual(rest32);
    expect(scopes33).toEqual([...scopes32, OWNED_AND_SUGGESTED_SCOPE]);
    expect(b.version).toBe(33);
  });

  it('the block states the owner\'s rules: when to read, what the history is for, and what is never said', () => {
    const block = loadSalesAgentDefinition(33).instructions.split('\n\n').find((p) => p.startsWith('Lo que el cliente ya tiene\n'))!;
    for (const rule of [
      'No lleva argumentos',
      'cuando el cliente pregunte qué va con lo que ya tiene, cuando pida una recomendación o cuando cuente que ya nos compró',
      'a lo más una vez por conversación',
      'solo para recomendar un complemento compatible',
      'nunca otro producto del mismo tipo que ya tiene',
      'Una sugerencia no es una oferta',
      'léelo en el catálogo igual que cualquier otro producto (precio, stock y si se puede vender)',
      'sáltate las sugerencias que no se pueden vender',
      'Nunca recites datos personales ni menciones montos pagados',
      'nunca le enumeres sus compras, ni siquiera si te lo pide',
      'Puedes nombrar solo el producto en que se apoya la recomendación',
      '«por lo que has comprado con nosotros»',
      'nunca le digas que una búsqueda falló ni que no lo encontraste',
      'Sin descuentos: haber comprado antes no da un precio especial',
    ]) expect(block, rule).toContain(rule);
    // Nothing the capability never gives is named as something to say.
    expect(block).not.toMatch(/RUT|correo|teléfono|customerRef/);
  });

  it("@32's gate (except its registration and authorization) plus ADR-083, the services, the live cases, the @33 registration and the authorization", () => {
    const inherited = SALES_PRODUCTION_PROFILE_V32_GATE.filter((g) => g.id !== 'profile-32-registered' && g.id !== 'explicit-authorization');
    expect(SALES_PRODUCTION_PROFILE_V33_GATE.map((g) => g.id)).toEqual([...inherited.map((g) => g.id), 'adr-083-accepted', 'customer-history-configured', 'owned-and-suggested-l3', 'profile-33-registered', 'explicit-authorization']);
    expect(SALES_PRODUCTION_PROFILE_V33_GATE.every((g) => g.blocking)).toBe(true);
    expect(SALES_PRODUCTION_PROFILE_V33_GATE.at(-1)!.requirement).toMatch(/by exact SHA; @32 kept as rollback/);
  });

  it('a lane candidate: never a production profile, selected only as a lane; first in the cohort lanes with @32 its rollback', () => {
    expect(() => selectedSalesProductionProfile(env(V33).config)).toThrow(/not a Sales production profile/);
    expect(selectedSalesProductionProfile(env(V33).config, { lane: true })).toBe(SALES_PRODUCTION_PROFILE_V33);
    expect(SALES_COHORT_LANE_PROFILES.slice(0, 2)).toEqual([V33, V32]);
    expect(SALES_LANE_PROFILES.map(profileLabel).slice(-2)).toEqual([V32, V33]);
  });
});
