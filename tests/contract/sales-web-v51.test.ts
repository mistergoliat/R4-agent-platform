import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_MAX_CHARS, type CapabilityDefinition } from '@r4/contracts';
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
  SALES_SHORT_OFFER_PROFILES,
  SALES_STOCK_COUNT_PROFILES,
  SALES_STORE_KNOWLEDGE_PROFILES,
  SALES_STORE_STOCK_PROFILES,
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_BAD_RATING_PROFILES,
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_TEAM_HOURS_PROFILES,
  SALES_WEB_PROFILE_V49,
  SALES_WEB_PROFILE_V51,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/** (ADR-087) sales-web@51 = sales-web@49 that knows whether a product is at the physical store. */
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

const sources = (profile: string) => (composeSalesProductionWorker(options(profile)).bindings.contextSources ?? []).map((s) => s.id);

describe('sales-web@51: sales-web@49 that knows what the physical store has', () => {
  it('the profile of @49, with its own version and fingerprint', () => {
    const { version: _a, description: _b, ...rest } = SALES_WEB_PROFILE_V51;
    const { version: _c, description: _d, ...before } = SALES_WEB_PROFILE_V49;
    expect(rest).toEqual(before);
    expect(profileFingerprint(SALES_WEB_PROFILE_V51)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V49));
    expect(salesAgentOf(SALES_WEB_PROFILE_V51)).toEqual({ agentId: 'sales-web', version: 51 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V51)).toBeDefined();
  });

  it('inherits every label-keyed control of @49; not a canary profile; only it reads the store', () => {
    const sets = [SALES_TEAM_HOURS_PROFILES, SALES_SHORT_OFFER_PROFILES, SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@51'), [...set].join(',')).toBe(set.has('sales-web@49'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@51');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@51');
    expect([...SALES_STORE_STOCK_PROFILES]).toEqual(['sales-web@51', 'sales-web@52']);
  });

  it('composes the capabilities of @49 with catalog.get_product_context@4 and catalog.incoming@2, and the same context sources', () => {
    const next: Record<string, string> = { 'catalog.get_product_context@3': 'catalog.get_product_context@4', 'catalog.incoming@1': 'catalog.incoming@2' };
    expect(ids('sales-web@51')).toEqual(ids('sales-web@49').map((id) => next[id] ?? id).sort());
    expect(ids('sales-web@49')).toEqual(expect.arrayContaining(Object.keys(next)));
    expect(sources('sales-web@51')).toEqual(sources('sales-web@49'));
    for (const id of ['catalog.get_product_context', 'catalog.get_products_context', 'catalog.incoming']) {
      expect(definitions('sales-web@51').find((c) => c.capabilityId === id)!.description).toContain('storeStock');
      expect(definitions('sales-web@49').find((c) => c.capabilityId === id)!.description).not.toContain('storeStock');
    }
  });

  it('does not compose without the sales desk', () => {
    const { deskIngest: _none, ...rest } = options('sales-web@51');
    expect(() => composeSalesProductionWorker(rest)).toThrow(/R4_DESK_INGEST_URL/);
  });

  it('definition v49 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(49))))).toBe('a33d7527cbf1180c76467b45978ff8c60b68977f9a9acd367af313426acd5c6c');
  });

  it('definition v51 = v49 plus the block of the store, in one piece, right before the capabilities; within the cap', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(49);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(51);
    expect(vb).toBe(51);
    expect(rb).toEqual(ra);
    const at = ib.indexOf('Physical store\n');
    const block = ib.slice(at, ib.indexOf('Capabilities\n'));
    expect(ib.replace(block, '')).toBe(ia);
    for (const level of ['available', 'few', 'none', 'unknown']) expect(block).toContain(`  - ${level}: `);
    expect(block).toContain('never say there is none');
    expect(block).toContain('Never say how many units the store has');
    expect(ib.length).toBeLessThanOrEqual(AGENT_INSTRUCTIONS_MAX_CHARS);
  });
});
