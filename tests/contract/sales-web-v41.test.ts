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
  SALES_WEB_PROFILE_V40,
  SALES_WEB_PROFILE_V41,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/** (owner 2026-12-14) sales-web@41 = sales-web@40 plus the capped units in stock: catalog.get_product_context@3 and one instruction line. */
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
const UNITS_LINE =
  '- Units in stock: only when asked how many there are, say what catalog.get_product_context reports as unitsInStock: the exact units, or «más de 20» when kind=more_than; null is unknown. It is what there is now, never a reservation.';

describe('sales-web@41: sales-web@40 plus the capped units in stock (as WhatsApp since @23)', () => {
  it('the profile of @40 with its own version, fingerprint and definition; the product read becomes @3', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V41;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V40;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V41)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V40));
    expect(salesAgentOf(SALES_WEB_PROFILE_V41)).toEqual({ agentId: 'sales-web', version: 41 });
    expect(ids('sales-web@40')).toContain('catalog.get_product_context@2');
    expect(ids('sales-web@41')).toEqual(ids('sales-web@40').map((id) => (id === 'catalog.get_product_context@2' ? 'catalog.get_product_context@3' : id)));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V41)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V40));
  });

  it('tells capped units: the product read carries them and the offer hides the uncapped quantity (only @41 and its successors @42 and @43 among web profiles)', () => {
    expect(SALES_STOCK_COUNT_PROFILES.has('sales-web@41')).toBe(true);
    expect([...SALES_STOCK_COUNT_PROFILES].filter((p) => p.startsWith('sales-web@'))).toEqual(['sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);
    const read = definitions('sales-web@41').find((d) => d.capabilityId === 'catalog.get_product_context')!;
    expect(read.description).toContain('kind=more_than with 20 (more than 20 units, the exact number is never disclosed)');
  });

  it('the incoming read answers only how many come; how many remain is the stock read', () => {
    const incoming = definitions('sales-web@41').find((d) => d.capabilityId === 'catalog.incoming')!;
    expect(incoming.description).toContain('if asked how many come, say plainly that you can only tell whether it comes and when');
    expect(incoming.description).not.toContain('or remain');
  });

  it('inherits every label-keyed control of @40 but the stock count, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@41'), [...set].join(',')).toBe(set.has('sales-web@40'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@41');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@41');
  });

  it('definition v40 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(40))))).toBe('6629737e87c750b4b836d88e4b4963eeae9a059e6f287352a7c421e349e77503');
  });

  it('definition v41 = v40 with the units-in-stock line right after the out-of-stock line, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(40);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(41);
    expect(vb).toBe(41);
    expect(rb).toEqual(ra);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toEqual([]);
    expect(after.filter((l) => !before.includes(l))).toEqual([UNITS_LINE]);
    expect(after[after.indexOf(UNITS_LINE) - 1]).toMatch(/^- When the product the visitor wants cannot be bought now/);
    expect(ib.length).toBeLessThanOrEqual(50_000);
  });
});
