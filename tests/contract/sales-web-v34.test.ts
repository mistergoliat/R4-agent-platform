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
  SALES_WEB_PROFILE_V33,
  SALES_WEB_PROFILE_V34,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (2026-12-10, owner) sales-web@34 = sales-web@33 pinned to definition v34: the same profile, capabilities and replyFirst;
 * only the volume-price rule of the instructions changes (resellers, projects, large orders, everyone else).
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

describe('sales-web@34: sales-web@33 with the owner three segments for volume prices', () => {
  it('the same profile as @33 but its version; same capabilities and policy; its own fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V34;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V33;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V34)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V33));
    expect(salesAgentOf(SALES_WEB_PROFILE_V34)).toEqual({ agentId: 'sales-web', version: 34 });
    expect(ids('sales-web@34')).toEqual(ids('sales-web@33'));
    expect(definitions('sales-web@34')).toEqual(definitions('sales-web@33'));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V34)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V33));
  });

  it('inherits every label-keyed control of @33, reply first included; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@34'), [...set].join(',')).toBe(set.has('sales-web@33'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@34');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@34');
  });

  it('definition v33 is unchanged', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(33))))).toBe('3dafe961cf234115bc2125b99b635c3346f39d3801a31ab0242ad56b80949d32');
  });

  it('definition v34 = v33 with the three-segment volume rule in its instructions, nothing else', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(33);
    const { instructions: ib, version: _vb, description: _db, ...rb } = loadSalesWebAgentDefinition(34);
    expect(rb).toEqual(ra);
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(before.filter((l) => !after.includes(l))).toHaveLength(4);
    expect(after.filter((l) => !before.includes(l))).toHaveLength(7);
    // Only resellers reach the wholesale sellers, without asking for the company RUT.
    expect(ib).toContain('  - Resellers: a store, a business or anyone who buys to resell, or a distributor.');
    expect(ib).toContain('Do not ask for their company RUT: the wholesale sellers check it.');
    expect(ib).toContain('never a gym, a project or an institution equipping a facility');
    // A facility project goes to the projects team in Ventas; a large order to the sales team.
    expect(ib).toContain('«Para un proyecto así le dejamos un aviso a nuestro equipo de proyectos para que te contacte»');
    expect(ib).toContain('trigger=traspaso, topic=precio, complexity=proyecto, segment=institucional for an institution and empresa otherwise');
    expect(ib).toContain('«Para un pedido de ese tamaño le dejamos un aviso a nuestro equipo de ventas para que te contacte»');
    expect(ib).toContain('Never name the wholesale sellers to anyone who is not a reseller.');
    expect(ib).toContain('«¿Es para revender o para equipar un espacio?»');
    // Unchanged: no discounts for anyone.
    expect(ib).toContain('«No tenemos descuento por cantidad: el precio es el del catálogo, con sus ofertas vigentes»');
    expect(ib).not.toContain('(for any of those buyers, institutions and gyms included)');
  });
});
