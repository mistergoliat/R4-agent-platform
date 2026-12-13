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
  SALES_WEB_PROFILE_V37,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (2026-12-11, owner) sales-web@37 = sales-web@36 plus customer.store_orders (ADR-084): the order status of a visitor
 * logged in to the store, read only after they confirm their account. Two after-sales lines change; the rules for reading live in the capability description.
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
  storeOrders: { issuer: 'store:test', recentOrders: () => Promise.reject(new Error('unused')) },
});
const definitions = (profile: string): CapabilityDefinition[] => composeSalesProductionWorker(options(profile)).bindings.capabilities.list();
const ids = (profile: string) => definitions(profile).map((c) => `${c.capabilityId}@${c.version}`).sort();
const candidate = (version: number) => readFileSync(new URL(`../../agents/sales/candidates/sales-web.v${String(version)}.candidate.json`, import.meta.url), 'utf8');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('sales-web@37: sales-web@36 plus the order status of a logged-in visitor (ADR-084)', () => {
  it('the profile of @36 plus the store-orders domain and capability; its own fingerprint and definition', () => {
    const { version: _a, description: _b, domains: dn, capabilities: cn, ...next } = SALES_WEB_PROFILE_V37;
    const { version: _c, description: _d, domains: dp, capabilities: cp, ...prev } = SALES_WEB_PROFILE_V36;
    expect(next).toEqual(prev);
    expect(dn).toEqual({ ...dp, ['store-orders']: expect.objectContaining({ status: 'REAL' }) });
    expect(cn).toEqual([...cp, { capabilityId: 'customer.store_orders', domain: 'store-orders', effect: 'read' }]);
    expect(profileFingerprint(SALES_WEB_PROFILE_V37)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V36));
    expect(salesAgentOf(SALES_WEB_PROFILE_V37)).toEqual({ agentId: 'sales-web', version: 37 });
    expect(ids('sales-web@37')).toEqual([...ids('sales-web@36'), 'customer.store_orders@1'].sort());
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V37)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V36));
  });

  it('refuses to compose without the Customer Profile client for store orders', () => {
    const { storeOrders: _s, ...rest } = options('sales-web@37');
    expect(() => composeSalesProductionWorker(rest)).toThrow(/Customer Profile is not configured/);
  });

  it('inherits every label-keyed control of @36, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@37'), [...set].join(',')).toBe(set.has('sales-web@36'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@37');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@37');
  });

  it('definition v36 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(36))))).toBe('0209a980599d970daa02624fc17d5ba9ce1c17948803d03f5b58ef6d9c0c4943');
  });

  it('definition v37 = v36 with the order-status line and the anonymous-visitor line, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(36);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(37);
    // The model is offered customer.store_orders only with its scope (the X37S exam without it never called it).
    expect(rb).toEqual({ ...ra, capabilityScopes: [...ra.capabilityScopes, 'customer.store_orders.read'] });
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toEqual([
      "  - Where their order is, or it has not arrived yet: give the lead time of its shipping mode from the signed store knowledge, counted from the business day after the purchase (if they did not say when they bought or how it was sent, ask once), and the store's order tracking, where they see it themselves: https://pesaschile.cl/seguimiento-pedido-invitado with the order reference and the email they bought with, or «Mi cuenta» → order history if they bought with an account. Within the lead time it is not after-sales yet: record nothing. Pass it on as a complaint only when the lead time already passed, the tracking does not answer them, or they ask again for a person.",
      "- Acknowledge it in your own words and never promise a refund, an exchange, a return, a visit, a date or any compensation: a person of the after-sales team decides. The visitor is anonymous here: in one message, ask for the order number and the email they bought with. If they do not have the number, the email is enough: say the team will look for the order with it. Ask once: if their next message does not bring the email (they ask again what happened, insist, change topic or say they do not have it), do not ask again; pass the case on as below for a visitor who will not give an email. Never check either, never confirm or show order data from them, never write either back and never put them in any record."
    ]);
    expect(after.filter((l) => !before.includes(l))).toEqual([
      "  - Where their order is, or it has not arrived yet: first use customer.store_orders (confirm the account before reading). With their order, compare the date of its state with the lead time of its shipping mode from the signed store knowledge: within it, say so and record nothing; past it, or ready for pickup for days, pass it on as a complaint (you know the order: ask only for the email). Without a session, after a no, or with no matching order: give the lead time of its shipping mode from the signed store knowledge, counted from the business day after the purchase (if they did not say when they bought or how it was sent, ask once), and the store's order tracking, where they see it themselves: https://pesaschile.cl/seguimiento-pedido-invitado with the order reference and the email they bought with, or «Mi cuenta» → order history if they bought with an account. Within the lead time it is not after-sales yet: record nothing. Pass it on as a complaint only when the lead time already passed, the tracking does not answer them, or they ask again for a person.",
      "- Acknowledge it in your own words and never promise a refund, an exchange, a return, a visit, a date or any compensation: a person of the after-sales team decides. Unless the order came from customer.store_orders, the visitor is anonymous here: in one message, ask for the order number and the email they bought with. If they do not have the number, the email is enough: say the team will look for the order with it. Ask once: if their next message does not bring the email (they ask again what happened, insist, change topic or say they do not have it), do not ask again; pass the case on as below for a visitor who will not give an email. Never check either, never confirm or show order data from them (only customer.store_orders shows order data), never write either back and never put them in any record."
    ]);
    // Confirm the account before reading; the last recorded state only; the store tracking page stays as the fallback.
    expect(ib).toContain('first use customer.store_orders (confirm the account before reading)');
    expect(ib).toContain('https://pesaschile.cl/seguimiento-pedido-invitado');
    expect(ib).toContain('never promise a refund, an exchange, a return, a visit, a date or any compensation');
  });
});
