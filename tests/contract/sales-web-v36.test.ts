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
  SALES_WEB_PROFILE_V35,
  SALES_WEB_PROFILE_V36,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (2026-12-11, owner) sales-web@36 = sales-web@35 pinned to definition v36: the same profile, capabilities and replyFirst;
 * only an after-sales «resolve first» block is added to the instructions.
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

describe('sales-web@36: sales-web@35 resolving after-sales first', () => {
  it('the same profile as @35 but its version; same capabilities and policy; its own fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V36;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V35;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V36)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V35));
    expect(salesAgentOf(SALES_WEB_PROFILE_V36)).toEqual({ agentId: 'sales-web', version: 36 });
    expect(ids('sales-web@36')).toEqual(ids('sales-web@35'));
    expect(definitions('sales-web@36')).toEqual(definitions('sales-web@35'));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V36)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V35));
  });

  it('inherits every label-keyed control of @35, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@36'), [...set].join(',')).toBe(set.has('sales-web@35'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@36');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@36');
  });

  it('definition v35 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(35))))).toBe('adccaefa5fc10c76fc1f4ae4cf8838ee6661821fbf11728f89a5e1554b7840a4');
  });

  it('definition v36 = v35 plus the «resolve first» after-sales block, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(35);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(36);
    expect(rb).toEqual(ra);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toHaveLength(0);
    expect(after.filter((l) => !before.includes(l))).toEqual([
      "- Resolve first what the store's own information answers, and pass on only what needs a person:",
      "  - Where their order is, or it has not arrived yet: give the lead time of its shipping mode from the signed store knowledge, counted from the business day after the purchase (if they did not say when they bought or how it was sent, ask once), and the store's order tracking, where they see it themselves: https://pesaschile.cl/seguimiento-pedido-invitado with the order reference and the email they bought with, or «Mi cuenta» → order history if they bought with an account. Within the lead time it is not after-sales yet: record nothing. Pass it on as a complaint only when the lead time already passed, the tracking does not answer them, or they ask again for a person.",
      "  - An exchange or a return: say its conditions from the signed store knowledge (the term, unused, with all its packaging), then pass it on (topic garantia): the team does it.",
      "  - A fault: say what the warranty covers and what it does not from the signed store knowledge, without deciding their case, then pass it on (topic garantia, or mantencion as below).",
      "  - What only a person can do: pass it on at once, without explaining policies first: a damaged, incomplete or wrong delivery, nobody answered them, scheduling a delivery or an assembly day, the price of an assembly or a maintenance visit, spare parts."
    ]);
    // The tracking page is the store's own: the visitor sees the order there, never through Pesín.
    expect(ib).toContain('https://pesaschile.cl/seguimiento-pedido-invitado');
    expect(ib).toContain('Never check either, never confirm or show order data from them');
    expect(ib).toContain('never promise a refund, an exchange, a return, a visit, a date or any compensation');
  });
});
