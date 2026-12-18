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
  SALES_SHORT_OFFER_PROFILES,
  SALES_STOCK_COUNT_PROFILES,
  SALES_STORE_KNOWLEDGE_PROFILES,
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_BAD_RATING_PROFILES,
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_TEAM_HOURS_PROFILES,
  SALES_WEB_PROFILE_V46,
  SALES_WEB_PROFILE_V47,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';
import { TEAM_HOURS_SOURCE_ID } from '@r4-sales/agent';

/**
 * (owner 2026-12-18 «dale, investígalo y arréglalo en la @46») sales-web@47 = sales-web@46 with its new sentence reworded
 * without «then», the reply protocol's word for the after-reply list: with it, the agent put desk.opportunity.record in
 * replyOnSuccess when issuing a quote (refused). @46 is registered in QA, so the correction is a new version.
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

describe('sales-web@47: sales-web@46 with its team-hours sentence reworded (no «then»)', () => {
  it('the profile of @46 with its own version, fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V47;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V46;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V47)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V46));
    expect(salesAgentOf(SALES_WEB_PROFILE_V47)).toEqual({ agentId: 'sales-web', version: 47 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V47)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V46));
  });

  it('inherits every label-keyed control of @46, the team hours included; not a canary profile', () => {
    const sets = [SALES_TEAM_HOURS_PROFILES, SALES_SHORT_OFFER_PROFILES, SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@47'), [...set].join(',')).toBe(set.has('sales-web@46'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@47');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@47');
  });

  it('composes exactly the capabilities and context sources of @46', () => {
    expect(ids('sales-web@47')).toEqual(ids('sales-web@46'));
    expect(sources('sales-web@47')).toEqual(sources('sales-web@46'));
    expect(sources('sales-web@47')).toContain(TEAM_HOURS_SOURCE_ID);
  });

  it('definition v46 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(46))))).toBe('5ae24574f1636746d862ff84558a23ed5b33249b774f7e286b01f57fdfa15474');
  });

  it('definition v47 = v46 with that one sentence reworded; no instruction says «(then:» outside the reply protocol', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(46);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(47);
    expect(vb).toBe(47);
    expect(rb).toEqual(ra);
    expect(ib).toBe(ia.replace('say when the answer will come only from the team hours state, when present (then: our team is training 💪 and answers then).', 'never say when the answer will come, except as the team hours state says when present.'));
    expect(ib).not.toBe(ia);
    expect(ib).not.toContain('(then:');
    expect(ib.length).toBeLessThanOrEqual(50_000);
  });
});
