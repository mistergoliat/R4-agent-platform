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
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_BAD_RATING_PROFILES,
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_TEAM_HOURS_PROFILES,
  SALES_WEB_PROFILE_V47,
  SALES_WEB_PROFILE_V48,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';
import { TEAM_HOURS_SOURCE_ID } from '@r4-sales/agent';

/**
 * (owner 2026-12-21, production review) sales-web@48 = sales-web@47 with three rules changed: arrival or presale said
 * without being asked for a sold-out product (and checked on a direct presale question, even in stock); no stock-alert
 * promise; offer wording only when the price is discounted.
 */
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

describe('sales-web@48: sales-web@47 with the presale, stock-alert and offer-wording rules', () => {
  it('the profile of @47 with its own version, fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V48;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V47;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V48)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V47));
    expect(salesAgentOf(SALES_WEB_PROFILE_V48)).toEqual({ agentId: 'sales-web', version: 48 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V48)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V47));
  });

  it('inherits every label-keyed control of @47; not a canary profile', () => {
    const sets = [SALES_TEAM_HOURS_PROFILES, SALES_SHORT_OFFER_PROFILES, SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@48'), [...set].join(',')).toBe(set.has('sales-web@47'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@48');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@48');
  });

  it('composes exactly the capabilities and context sources of @47', () => {
    expect(ids('sales-web@48')).toEqual(ids('sales-web@47'));
    expect(sources('sales-web@48')).toEqual(sources('sales-web@47'));
    expect(sources('sales-web@48')).toContain(TEAM_HOURS_SOURCE_ID);
  });

  it('definition v47 is unchanged (it is registered in the exam)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(47))))).toBe('6ebd61b84bb4ce5d967d438a17b26151fea4ebdc86d29661770530193a664d96');
  });

  it('definition v48 = v47 with two rules changed; no stock-alert button; within the cap', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(47);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(48);
    expect(vb).toBe(48);
    expect(rb).toEqual(ra);
    const a = ia.split('\n');
    const b = ib.split('\n');
    expect(b.length).toBe(a.length);
    expect(b.map((line, i) => (line === a[i] ? -1 : i)).filter((i) => i >= 0)).toEqual([31, 99]);
    expect(ia).toContain('Avísame cuando vuelva');
    expect(ib).not.toContain('Avísame');
    expect(b[31]).toContain('presale (preventa)');
    expect(b[31]).toContain('there is no stock alert');
    expect(b[99]).toMatch(/^- Only when a product you read has derived\.price\.discounted true/);
    expect(ib.length).toBeLessThanOrEqual(AGENT_INSTRUCTIONS_MAX_CHARS);
  });
});
