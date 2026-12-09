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
  SALES_WEB_PROFILE_V31,
  SALES_WEB_PROFILE_V32,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (2026-12-09 exam) sales-web@32 = sales-web@31 pinned to definition v32: the same profile, capabilities and
 * replyFirst; only the instructions change (the exam's prompt fixes). The runtime fixes of the same exam (a read
 * already answered is not repeated; catalog.build_step never re-offers a chosen piece) are not tied to a version.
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
});
const definitions = (profile: string): CapabilityDefinition[] => composeSalesProductionWorker(options(profile)).bindings.capabilities.list();
const ids = (profile: string) => definitions(profile).map((c) => `${c.capabilityId}@${c.version}`).sort();
const candidate = (version: number) => readFileSync(new URL(`../../agents/sales/candidates/sales-web.v${String(version)}.candidate.json`, import.meta.url), 'utf8');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('sales-web@32: sales-web@31 with the exam fixes', () => {
  it('the same profile as @31 but its version; same capabilities and policy; its own fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V32;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V31;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V32)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V31));
    expect(salesAgentOf(SALES_WEB_PROFILE_V32)).toEqual({ agentId: 'sales-web', version: 32 });
    expect(ids('sales-web@32')).toEqual(ids('sales-web@31'));
    expect(definitions('sales-web@32')).toEqual(definitions('sales-web@31'));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V32)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V31));
  });

  it('inherits every label-keyed control of @31, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@32'), [...set].join(',')).toBe(set.has('sales-web@31'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@32');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@32');
  });

  it('definition v31 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(31))))).toBe('649541378b576c22027967d39e893a113c26925fc1d8ed2863fe4f0a9b2ba407');
  });

  it('definition v32 = v31 with the exam fixes in its instructions, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(31);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(32);
    expect(rb).toEqual(ra);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toHaveLength(5);
    expect(after.filter((l) => !before.includes(l))).toHaveLength(6);
    // (1, 5) shipping: the reference price is never a product's cost; delivery time from the offers.
    expect(ib).toContain('referenceLowestGross is the cost of the lightest package, never the delivery cost of a product');
    expect(ib).toContain('quote basis=order with those products');
    expect(ib).toContain("give each offer's estimatedDelivery when it has one");
    expect(ib).not.toContain('Use basis=reference when the customer asks roughly what delivery costs');
    // (2) the build budget never moves; (8) the place question has buttons.
    expect(ib).toContain('the same value in every catalog.build_step call of the build: never raise or lower it to get other options');
    expect(ib).toContain('[[opciones: Pieza | Garage | Patio techado | Otro]]');
    // (4) the store speaks as «nosotros».
    expect(ib).toContain('Speak as the store, in the first person plural');
    // (6, 7) records: project needs when stated; a later product question updates a sin_intencion record.
    expect(ib).toContain('Also record once, in the first turn in which the visitor states it, a company, institution or project need');
    expect(ib).toContain('in the first turn in which they ask for a product, its price or its availability, you read any catalog capability');
  });
});
