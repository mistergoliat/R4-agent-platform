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
  SALES_WEB_PROFILE_V44,
  SALES_WEB_PROFILE_V45,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (owner 2026-12-16 «dale, prepara la @45 con reenviar la misma cotización») sales-web@45 = sales-web@44 with three
 * instruction rules from the production review (no «revisaré», delivery quoted in the same turn, resend an issued quote)
 * and duplicated sentences removed, so the definition keeps the length of @44.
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

describe('sales-web@45: sales-web@44 with three rules and the same length', () => {
  it('the profile of @44 with its own version, fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V45;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V44;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V45)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V44));
    expect(salesAgentOf(SALES_WEB_PROFILE_V45)).toEqual({ agentId: 'sales-web', version: 45 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V45)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V44));
  });

  it('inherits every label-keyed control of @44, the short offer included; not a canary profile', () => {
    const sets = [SALES_SHORT_OFFER_PROFILES, SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@45'), [...set].join(',')).toBe(set.has('sales-web@44'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@45');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@45');
  });

  it('composes exactly the capabilities of @44', () => {
    expect(ids('sales-web@45')).toEqual(ids('sales-web@44'));
  });

  it('definition v44 is unchanged (it is registered in production)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(44))))).toBe('eff395930deef1d6535e91f531c926834e575e3822f6a005fec531c4c3baaf7b');
  });

  it('definition v45 = v44 with nine lines edited, no longer than v44, and every removed rule still stated', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(44);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(45);
    expect(vb).toBe(45);
    expect(rb).toEqual(ra);
    expect(ib.length).toBeLessThanOrEqual(ia.length);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(after).toHaveLength(before.length);
    expect(after.filter((l, i) => l !== before[i])).toHaveLength(9);
    // The three rules.
    expect(ib).toContain('Never say you will check something later («revisaré», «te aviso»): do it now and reply with the result.');
    expect(ib).toContain('With the products and the commune known, quote it in that same turn.');
    expect(ib).toContain('Asked again for a quote already issued here with nothing changed (another copy, it did not arrive), never present it again or propose quote.create: offer to resend that quoteNumber to the same or another address they write, and to check spam. A change makes a new quote.');
    // Sentences removed as duplicates: each rule is still stated once elsewhere.
    expect(ib).toContain('read them in ONE catalog.get_products_context call');
    expect(ib).toContain('Never read again a product already read in this conversation');
    expect(ib).toContain('Never use request_handoff on this website, and never promise that a person will join this chat.');
    expect(ib).toContain('Pesas Chile has no discounts for quantity: the catalog price and its current promotions are the price.');
    expect(ib).toContain('Never grant, invent or promise a discount of your own');
    expect(ib).toContain('never promise a refund, an exchange, a return, a visit, a date or any compensation');
    expect(ib).toContain('you never ask for payment details, passwords or other personal data');
    expect(ib).toContain('The quote is issued for a guest customer.');
  });
});
