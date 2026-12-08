import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { loadProductionConfig, profileFingerprint, profileLabel, type ProductionProfile, type ProductionStore } from '@r4/live-ops';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { loadSalesAgentDefinition } from '@r4-sales/agent';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import {
  SALES_AUTONOMOUS_QUOTE_PROFILES,
  SALES_COHORT_LANE_PROFILES,
  SALES_CONFIRMED_INTENT_PROFILES,
  SALES_DESK_SIGNALS_PROFILES,
  SALES_DETERMINISTIC_OFFER_PROFILES,
  SALES_F1_CANARY_LIMITS,
  SALES_F1_SHIPPING_PROFILES,
  SALES_FACEBOOK_PROFILE_V2,
  SALES_FACEBOOK_PROFILE_V3,
  SALES_HUMAN_REQUEST_NOTICE_PROFILES,
  SALES_INSTAGRAM_PROFILE_V2,
  SALES_INSTAGRAM_PROFILE_V3,
  SALES_INTENT_ACCEPTANCE_PROFILES,
  SALES_LANE_PROFILES,
  SALES_META_PROFILES,
  SALES_NON_PAUSING_CONSULTATION_PROFILES,
  SALES_PRODUCTION_PROFILES,
  SALES_PRODUCTION_PROFILE_V28,
  SALES_PRODUCTION_PROFILE_V28_GATE,
  SALES_PRODUCTION_PROFILE_V30,
  SALES_PRODUCTION_PROFILE_V30_GATE,
  SALES_QUOTE_DOCUMENT_PROFILES,
  SALES_QUOTE_RECOVERY_PROFILES,
  SALES_SERVICE_HOURS,
  SALES_STOCK_COUNT_PROFILES,
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V24,
  SALES_WEB_PROFILE_V25,
  SALES_WEB_QUOTE_PROFILES,
  composeSalesProductionWorker,
  isQuoteLaneProfile,
  loadSalesMetaAgentDefinition,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
  selectedSalesProductionProfile,
} from '@r4-sales/agent/production';

/**
 * (Owner decision 2026-12-02, every channel) The Sales team attends Monday to Friday 10:00–19:00 (was 10:00–17:00). One
 * new version per active profile, each its base pinned to a new definition whose ONLY change is that hours text:
 * sales-web@25 (← @24), sales-production@30 (← @28, the active lane; NOT @29), sales-instagram@3 / sales-facebook@3 (← @2).
 */
const env = (profile: string) => loadProductionConfig({ R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false' });
const noStore = { readControls: () => Promise.reject(new Error('unused')), thread: () => Promise.reject(new Error('unused')) } as unknown as ProductionStore;
const http = <T extends object>(port: T) => Object.assign(Object.create(port) as T, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const options = (profile: string) => ({
  pool: { query: () => Promise.reject(new Error('no db')) } as never, store: noStore, production: env(profile),
  modelProvider: { providerId: 'none', invoke: () => Promise.reject(new Error('unused')) }, logger: createSilentLogger(),
  catalog: http(new FixtureCatalog() as CatalogPort), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
  quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
  deskIngest: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
  taskObservations: { listByTask: () => Promise.resolve([]) },
});
const ids = (profile: string) => composeSalesProductionWorker(options(profile)).bindings.capabilities.list().map((c) => `${c.capabilityId}@${c.version}`).sort();

let previousGraph: string | undefined;
beforeAll(() => {
  previousGraph = process.env.R4_EXP_GRAPH_FILE;
  const file = join(mkdtempSync(join(tmpdir(), 'r4-graph-')), 'graph.json');
  writeFileSync(file, JSON.stringify({ products: {}, view: {} }));
  process.env.R4_EXP_GRAPH_FILE = file;
});
afterAll(() => {
  if (previousGraph === undefined) delete process.env.R4_EXP_GRAPH_FILE;
  else process.env.R4_EXP_GRAPH_FILE = previousGraph;
});

const OLD = 'Monday to Friday from 10:00 to 17:00';
const NEW = 'Monday to Friday from 10:00 to 19:00';

const cases: readonly { next: ProductionProfile; prev: ProductionProfile; label: string; prevLabel: string; agent: { agentId: string; version: number }; prevDef: () => { instructions: string; version: number; description?: string | undefined }; nextDef: () => { instructions: string; version: number; description?: string | undefined } }[] = [
  { next: SALES_WEB_PROFILE_V25, prev: SALES_WEB_PROFILE_V24, label: 'sales-web@25', prevLabel: 'sales-web@24', agent: { agentId: 'sales-web', version: 25 }, prevDef: () => loadSalesWebAgentDefinition(24), nextDef: () => loadSalesWebAgentDefinition(25) },
  { next: SALES_PRODUCTION_PROFILE_V30, prev: SALES_PRODUCTION_PROFILE_V28, label: 'sales-production@30', prevLabel: 'sales-production@28', agent: { agentId: 'sales', version: 30 }, prevDef: () => loadSalesAgentDefinition(28), nextDef: () => loadSalesAgentDefinition(30) },
  { next: SALES_INSTAGRAM_PROFILE_V3, prev: SALES_INSTAGRAM_PROFILE_V2, label: 'sales-instagram@3', prevLabel: 'sales-instagram@2', agent: { agentId: 'sales-instagram', version: 3 }, prevDef: () => loadSalesMetaAgentDefinition('sales-instagram', 2), nextDef: () => loadSalesMetaAgentDefinition('sales-instagram', 3) },
  { next: SALES_FACEBOOK_PROFILE_V3, prev: SALES_FACEBOOK_PROFILE_V2, label: 'sales-facebook@3', prevLabel: 'sales-facebook@2', agent: { agentId: 'sales-facebook', version: 3 }, prevDef: () => loadSalesMetaAgentDefinition('sales-facebook', 2), nextDef: () => loadSalesMetaAgentDefinition('sales-facebook', 3) },
];

it('the platform notices use the same hours as the definitions', () => {
  expect(SALES_SERVICE_HOURS).toEqual({ timeZone: 'America/Santiago', opens: 10, closes: 19 });
});

describe.each(cases)('$label: $prevLabel with the service hours 10:00–19:00', ({ next, prev, label, prevLabel, agent, prevDef, nextDef }) => {
  it('same domains, channel and capabilities; its own version and fingerprint; serves its new definition', () => {
    expect(profileLabel(next)).toBe(label);
    const { version: _a, description: _b, ...restNext } = next;
    const { version: _c, description: _d, ...restPrev } = prev;
    expect(restNext).toEqual(restPrev);
    expect(profileFingerprint(next)).not.toBe(profileFingerprint(prev));
    expect(salesAgentOf(next)).toEqual(agent);
  });

  it('composes exactly what the base composes, with the same action policy', () => {
    expect(ids(label)).toEqual(ids(prevLabel));
    expect(salesActionPolicyFor(next)).toBe(salesActionPolicyFor(prev));
  });

  it('inherits every label-keyed control of the base', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_WEB_QUOTE_PROFILES];
    for (const set of sets) expect(set.has(label), [...set].join(',')).toBe(set.has(prevLabel));
    const lists = [SALES_HUMAN_REQUEST_NOTICE_PROFILES, SALES_COHORT_LANE_PROFILES, SALES_LANE_PROFILES.map(profileLabel), CANARY_PROFILES.map(profileLabel), SALES_PRODUCTION_PROFILES.map(profileLabel), SALES_WEB_PROFILES.map(profileLabel), SALES_META_PROFILES.map(profileLabel)];
    for (const list of lists) expect(list.includes(label)).toBe(list.includes(prevLabel));
    expect(isQuoteLaneProfile(next)).toBe(isQuoteLaneProfile(prev));
  });

  it('definition: only the hours text changes (plus its version and description)', () => {
    const a = prevDef();
    const b = nextDef();
    expect(a.instructions.split(OLD)).toHaveLength(2);
    expect(b.instructions).toBe(a.instructions.replace(OLD, NEW));
    expect(b.instructions).not.toContain('10:00 to 17:00');
    const { instructions: _a, version: _b, description: _c, ...restNext } = b;
    const { instructions: _d, version: _e, description: _f, ...restPrev } = a;
    expect(restNext).toEqual(restPrev);
    expect(b.version).toBe(agent.version);
  });
});

describe('sales-production@30: the lane successor of @28 (not of @29)', () => {
  it("@28's gate (except its registration and authorization) plus the @30 registration and the authorization", () => {
    const inherited = SALES_PRODUCTION_PROFILE_V28_GATE.filter((g) => g.id !== 'profile-28-registered' && g.id !== 'explicit-authorization');
    expect(SALES_PRODUCTION_PROFILE_V30_GATE.map((g) => g.id)).toEqual([...inherited.map((g) => g.id), 'profile-30-registered', 'explicit-authorization']);
  });

  it('lane only, never a production profile; first in the cohort lanes', () => {
    expect(() => selectedSalesProductionProfile(env('sales-production@30').config)).toThrow(/not a Sales production profile/);
    expect(selectedSalesProductionProfile(env('sales-production@30').config, { lane: true })).toBe(SALES_PRODUCTION_PROFILE_V30);
    expect(SALES_COHORT_LANE_PROFILES.slice(0, 4)).toEqual(['sales-production@33', 'sales-production@32', 'sales-production@31', 'sales-production@30']);
  });
});
