import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CapabilityDefinition } from '@r4/contracts';
import { createSilentLogger } from '@r4/observability';
import { loadProductionConfig, profileFingerprint, profileLabel, type ProductionStore } from '@r4/live-ops';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import {
  SALES_AUTONOMOUS_QUOTE_PROFILES,
  SALES_CONFIRMED_INTENT_PROFILES,
  SALES_DESK_SIGNALS_PROFILES,
  SALES_DETERMINISTIC_OFFER_PROFILES,
  SALES_F1_CANARY_LIMITS,
  SALES_F1_SHIPPING_PROFILES,
  SALES_INTENT_ACCEPTANCE_PROFILES,
  SALES_NEXT_VERSION_PROFILES,
  SALES_NON_PAUSING_CONSULTATION_PROFILES,
  SALES_QUOTE_DOCUMENT_PROFILES,
  SALES_QUOTE_RECOVERY_PROFILES,
  SALES_STOCK_COUNT_PROFILES,
  SALES_STORE_KNOWLEDGE_PROFILES,
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_BAD_RATING_PROFILES,
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V38,
  SALES_WEB_PROFILE_V40,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/** (ADR-066 M1, owner 2026-12-14) sales-web@40 = sales-web@38 plus catalog.incoming@1 (one instruction line and its scope) and the capped units in stock (catalog.get_product_context@3, one line). */
const prodEnv = (profile: string) => ({ R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false' });
const noStore = { readControls: () => Promise.reject(new Error('unused')), thread: () => Promise.reject(new Error('unused')) } as unknown as ProductionStore;
const http = <T extends object>(port: T) => Object.assign(Object.create(port) as T, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const noDb = { query: () => Promise.reject(new Error('no db')) } as never;
const options = (profile: string) => ({
  pool: noDb, store: noStore, production: loadProductionConfig(prodEnv(profile)),
  modelProvider: { providerId: 'none', invoke: () => Promise.reject(new Error('unused')) }, logger: createSilentLogger(),
  catalog: Object.assign(new FixtureCatalog() as CatalogPort, { bindingKind: 'http' }), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
  quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
  deskIngest: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
  taskObservations: { listByTask: () => Promise.resolve([]) },
  storeKnowledge: () => Promise.resolve([]),
  storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
  incoming: { master: { current: () => Promise.reject(new Error('unused')) }, presale: null, presaleStoreUrl: null } as never,
});
const definitions = (profile: string): CapabilityDefinition[] => composeSalesProductionWorker(options(profile)).bindings.capabilities.list();
const ids = (profile: string) => definitions(profile).map((c) => `${c.capabilityId}@${c.version}`).sort();
const candidate = (version: number) => readFileSync(new URL(`../../agents/sales/candidates/sales-web.v${String(version)}.candidate.json`, import.meta.url), 'utf8');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('sales-web@40: sales-web@38 plus the imports on their way and the presale offer (ADR-066)', () => {
  it('the profile of @38 plus the incoming domain and capability; its own fingerprint and definition', () => {
    const { version: _a, description: _b, domains: dn, capabilities: cn, ...next } = SALES_WEB_PROFILE_V40;
    const { version: _c, description: _d, domains: dp, capabilities: cp, ...prev } = SALES_WEB_PROFILE_V38;
    expect(next).toEqual(prev);
    expect(dn).toEqual({ ...dp, incoming: expect.objectContaining({ status: 'REAL' }) });
    expect(cn).toEqual([...cp, { capabilityId: 'catalog.incoming', domain: 'incoming', effect: 'read' }]);
    expect(profileFingerprint(SALES_WEB_PROFILE_V40)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V38));
    expect(salesAgentOf(SALES_WEB_PROFILE_V40)).toEqual({ agentId: 'sales-web', version: 40 });
    expect(ids('sales-web@38')).toContain('catalog.get_product_context@2');
    expect(ids('sales-web@40')).toEqual([...ids('sales-web@38').map((id) => (id === 'catalog.get_product_context@2' ? 'catalog.get_product_context@3' : id)), 'catalog.incoming@1'].sort());
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V40)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V38));
    const incoming = definitions('sales-web@40').find((d) => d.capabilityId === 'catalog.incoming')!;
    expect(incoming).toMatchObject({ riskClass: 'READ', requiredScopes: ['catalog.incoming.read'], freshnessTtlMs: 30 * 60_000 });
    // Decisions 1 and 6, as the model reads them: no quantities, balances, prices or reservations; the link and «sujeto a confirmación».
    for (const rule of ['never ask the team for it', 'never as a reservation (never «reservar» or «apartar»)', 'Never state quantities, units, balances or prices', 'never reserve, hold or sell in the chat', 'always with «sujeto a confirmación»', 'the link url exactly as returned', 'Without presale, never mention presale', 'incoming=false', 'status=unavailable: say nothing about arrivals']) expect(incoming.description).toContain(rule);
    // How many remain is the stock read's answer, not the incoming read's.
    expect(incoming.description).toContain('if asked how many come, say plainly');
    expect(incoming.description).not.toContain('or remain');
  });

  it('refuses to compose without Master configured', () => {
    const { incoming: _i, ...rest } = options('sales-web@40');
    expect(() => composeSalesProductionWorker(rest)).toThrow(/Master is not configured/);
  });

  it('@38 does not compose catalog.incoming even when the sources are given', () => {
    expect(ids('sales-web@38')).not.toContain('catalog.incoming@1');
  });

  it('tells capped units in stock, as WhatsApp since @23: the product read carries them and the offer hides the uncapped quantity', () => {
    expect(SALES_STOCK_COUNT_PROFILES.has('sales-web@40')).toBe(true);
    expect(SALES_STOCK_COUNT_PROFILES.has('sales-web@38')).toBe(false);
    const read = definitions('sales-web@40').find((d) => d.capabilityId === 'catalog.get_product_context')!;
    expect(read.version).toBe(3);
    expect(read.description).toContain('kind=more_than with 20 (more than 20 units, the exact number is never disclosed)');
  });

  it('inherits every label-keyed control of @38 but the stock count, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@40'), [...set].join(',')).toBe(set.has('sales-web@38'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@40');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@40');
  });

  it('definition v38 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(38))))).toBe('a8ea3cea985f740adedde19d3a6fc9d6720bcacd1c8ffb441cc25338b59ced44');
  });

  it('definition v40 = v38 with its scope, the out-of-stock line and the units-in-stock line, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(38);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(40);
    expect(rb).toEqual({ ...ra, capabilityScopes: [...ra.capabilityScopes, 'catalog.incoming.read'] });
    const before = ia.split('\n');
    const after = ib.split('\n');
    const removed = before.filter((l) => !after.includes(l));
    const added = after.filter((l) => !before.includes(l));
    expect(removed).toHaveLength(1);
    expect(added).toEqual([
      removed[0]!.replace('When the product the visitor wants cannot be bought now (out of stock or not sellable): say so plainly and never invent an arrival date.', 'When the product the visitor wants cannot be bought now (out of stock or not sellable), or they ask when it arrives: say so plainly, call catalog.incoming once with its SKU and tell only what it returns, as its description says; never invent an arrival date.'),
      '- Units in stock: only when asked how many there are, say what catalog.get_product_context reports as unitsInStock: the exact units, or «más de 20» when kind=more_than; null is unknown. It is what there is now, never a reservation.',
    ]);
    expect(after.indexOf(added[1]!)).toBe(after.indexOf(added[0]!) + 1);
    expect(ib.length).toBeLessThanOrEqual(50_000);
  });
});
