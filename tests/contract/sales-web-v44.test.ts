import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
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
  SALES_WEB_PROFILE_V42,
  SALES_WEB_PROFILE_V44,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
  salesWebConsultationExpiry,
} from '@r4-sales/agent/production';

/**
 * (owner 2026-12-16 «la cotización debería salir con menos» → «Ambas») sales-web@44 = sales-web@42 with the short offer
 * (quote.preview@6 and quote.create@7, template r4-sales-offer-es-v3) and two instruction lines for a quote in fewer steps.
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

describe('sales-web@44: sales-web@42 with the short offer and a quote in fewer steps', () => {
  it('the profile of @42 with its own version, fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V44;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V42;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V44)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V42));
    expect(salesAgentOf(SALES_WEB_PROFILE_V44)).toEqual({ agentId: 'sales-web', version: 44 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V44)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V42));
  });

  it('inherits every label-keyed control of @42; only @44 (and its successor @45) has the short offer; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@44'), [...set].join(',')).toBe(set.has('sales-web@42'));
    expect([...SALES_SHORT_OFFER_PROFILES]).toEqual(['sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47']);
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@44');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@44');
  });

  it('(owner 2026-12-23) a question asked out of hours stays open until the hours the customer was told, and the delivery dates can be hidden by a setting', () => {
    expect(composeSalesProductionWorker(options('sales-web@44')).bindings.consultationsWithoutPause).toEqual({ expiry: salesWebConsultationExpiry });
    vi.stubEnv('R4_SHIPPING_ETA_HIDDEN_UNTIL', '8 de enero');
    try {
      expect(() => composeSalesProductionWorker(options('sales-web@44'))).toThrow(/R4_SHIPPING_ETA_HIDDEN_UNTIL/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('composes quote.preview@6 and quote.create@7 instead of @5 and @6; nothing else moves', () => {
    expect(ids('sales-web@42')).toEqual(expect.arrayContaining(['quote.preview@5', 'quote.create@6']));
    expect(ids('sales-web@44')).toEqual(ids('sales-web@42').map((id) => (id === 'quote.preview@5' ? 'quote.preview@6' : id === 'quote.create@6' ? 'quote.create@7' : id)).sort());
  });

  it('definition v42 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(42))))).toBe('e2bd5edbf03c3f92dbcf28ccd72eda60e354596668e7b857f9b7efcc7f6c3d9a');
  });

  it('definition v44 = v42 with three quote lines changed, and within the cap', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(42);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(44);
    expect(vb).toBe(44);
    expect(rb).toEqual(ra);
    expect(ib.length).toBeLessThanOrEqual(50_000);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(after).toHaveLength(before.length);
    expect(after.filter((l, i) => l !== before[i])).toHaveLength(3);
    expect(ib).toContain('or no delivery (a pickup question means no delivery: record exclude_shipping), and ask for the email address where they want it, all with the fewest questions: products they accept from what you proposed are the selection, one unit of each unless they say how many, since the offer shows the quantities; nothing they already answered is asked again, and a question they skip is not repeated: go on with what you know.');
    expect(ib).toContain("The platform checks the customer's reply itself: never claim or record the acceptance yourself.");
    expect(ib).toContain('propose quote.create with that previewId only, citing the quote.preview observation, before writing anything else; do not read quote.preview again first.');
    expect(ib).toContain('never ask first whether to prepare or present it, or to confirm products, delivery or email: the offer message is that confirmation.');
    expect(ib).not.toContain('never ask the customer to confirm details that the offer message already states');
    // The offer is still sent exactly as Sales wrote it and still the only thing in that reply.
    expect(ib).toContain('your reply is presentation.offerMessage exactly as given and nothing else');
  });
});
