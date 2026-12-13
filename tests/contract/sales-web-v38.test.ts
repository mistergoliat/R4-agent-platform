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
  SALES_WEB_PROFILE_V36,
  SALES_WEB_PROFILE_V38,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (2026-12-13, owner) sales-web@38 = sales-web@36 pinned to definition v38: the same profile, capabilities and replyFirst;
 * only the order-delay instruction line is replaced.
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

describe('sales-web@38: sales-web@36 with a sharper order-delay rule', () => {
  it('the same profile as @36 but its version; same capabilities and policy; its own fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V38;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V36;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V38)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V36));
    expect(salesAgentOf(SALES_WEB_PROFILE_V38)).toEqual({ agentId: 'sales-web', version: 38 });
    expect(ids('sales-web@38')).toEqual(ids('sales-web@36'));
    expect(definitions('sales-web@38')).toEqual(definitions('sales-web@36'));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V38)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V36));
  });

  it('inherits every label-keyed control of @36, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@38'), [...set].join(',')).toBe(set.has('sales-web@36'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@38');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@38');
  });

  it('definition v36 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(36))))).toBe('0209a980599d970daa02624fc17d5ba9ce1c17948803d03f5b58ef6d9c0c4943');
  });

  it('definition v38 = v36 with only the order-delay line replaced', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(36);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(38);
    expect(rb).toEqual(ra);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toEqual(["  - Where their order is, or it has not arrived yet: give the lead time of its shipping mode from the signed store knowledge, counted from the business day after the purchase (if they did not say when they bought or how it was sent, ask once), and the store's order tracking, where they see it themselves: https://pesaschile.cl/seguimiento-pedido-invitado with the order reference and the email they bought with, or «Mi cuenta» → order history if they bought with an account. Within the lead time it is not after-sales yet: record nothing. Pass it on as a complaint only when the lead time already passed, the tracking does not answer them, or they ask again for a person."]);
    expect(after.filter((l) => !before.includes(l))).toEqual(["  - Where their order is, or it has not arrived yet: give the lead time of its shipping mode from the signed store knowledge, counted from the business day after the purchase, and the store's order tracking, where they see it themselves: https://pesaschile.cl/seguimiento-pedido-invitado with the order reference and the email they bought with, or «Mi cuenta» → order history if they bought with an account. If they did not say when they bought, ask once; ask how it was sent only if their date does not settle it; never ask either again. Within the lead time it is not after-sales yet: say so, counting from their date, and record nothing. Pass it on as a complaint, in that same reply, when they bought about three weeks ago or more or the lead time of their mode already passed; also when the tracking does not answer them, they ask again for a person or they write their email."]);
    expect(ib.length).toBeLessThanOrEqual(50_000);
    expect(ib).toContain('https://pesaschile.cl/seguimiento-pedido-invitado');
    expect(ib).toContain('Never check either, never confirm or show order data from them');
    expect(ib).toContain('never promise a refund, an exchange, a return, a visit, a date or any compensation');
  });
});
