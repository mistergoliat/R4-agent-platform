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
  SALES_WEB_PROFILE_V32,
  SALES_WEB_PROFILE_V33,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (2026-12-09, owner) sales-web@33 = sales-web@32 pinned to definition v33: the same profile, capabilities and
 * replyFirst; only the instructions change (the owner's wholesale rule and the exam's leftovers). The runtime changes of
 * the same release (catalog.build_step's remainingAfterClp; the duplicate-read protocol line) are not tied to a version.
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

describe('sales-web@33: sales-web@32 with the owner wholesale rule', () => {
  it('the same profile as @32 but its version; same capabilities and policy; its own fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V33;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V32;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V33)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V32));
    expect(salesAgentOf(SALES_WEB_PROFILE_V33)).toEqual({ agentId: 'sales-web', version: 33 });
    expect(ids('sales-web@33')).toEqual(ids('sales-web@32'));
    expect(definitions('sales-web@33')).toEqual(definitions('sales-web@32'));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V33)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V32));
  });

  it('inherits every label-keyed control of @32, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@33'), [...set].join(',')).toBe(set.has('sales-web@32'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@33');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@33');
  });

  it('definition v32 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(32))))).toBe('02ace0a2068f8f2fb4d299d0a7cb05b58015b5bfa8306182830c9fd74dfbc651');
  });

  it('definition v33 = v32 with the wholesale rule and the exam leftovers in its instructions, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(32);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(33);
    expect(rb).toEqual(ra);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toHaveLength(4);
    expect(after.filter((l) => !before.includes(l))).toHaveLength(7);
    // (1) owner: only wholesale buyers or orders over $1.000.000 go to the wholesale sellers; everyone else: no quantity discount.
    expect(ib).toContain('or anyone whose order is over $1.000.000 at catalog prices');
    expect(ib).toContain('a gym, box or studio equipping its facility, or an institution');
    expect(ib).toContain('«No tenemos descuento por cantidad: el precio es el del catálogo, con sus ofertas vigentes»');
    expect(ib).toContain('no notice to the wholesale sellers and no traspaso record');
    expect(ib).toContain('never a person only because they asked for a quantity discount');
    expect(ib).not.toContain('(for any of those buyers, institutions and gyms included), with complexity=proyecto only when they equip a whole facility. Then keep helping with anything else. Everyone else follows');
    // (2) the build balance comes from catalog.build_step.
    expect(ib).toContain('its remainingAfterClp, exactly as returned (never compute it yourself)');
    // (3) a facility project is a quote; (4) one card when declining.
    expect(ib).toContain('or a company, an institution or a project equips a facility');
    expect(ib).toContain('if the request names a product, add one short line about that product with at most one card');
  });
});
