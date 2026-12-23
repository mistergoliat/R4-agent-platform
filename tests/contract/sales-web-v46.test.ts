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
  SALES_WEB_PROFILE_V45,
  SALES_WEB_PROFILE_V46,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';
import { SalesTeamHoursContextSource, TEAM_HOURS_SOURCE_ID, teamHoursContent } from '@r4-sales/agent';

/**
 * (owner 2026-12-18 «quiero que sea un mensaje que el pesín diga») sales-web@46 = sales-web@45 that, outside service
 * hours, says itself when it consults the team that the team is training and when it answers: its calls carry the
 * team-hours item then. One sentence of the consultation rule changes; the definition stays within 50,000 characters.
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
/** A Wednesday in Chile (UTC-3 in January): noon, 20:30 and 08:00. */
const NOON = new Date('2026-01-07T15:00:00.000Z');
const NIGHT = new Date('2026-01-07T23:30:00.000Z');
const EARLY = new Date('2026-01-07T11:00:00.000Z');

describe('sales-web@46: sales-web@45 that says itself, outside service hours, when the team answers', () => {
  it('the profile of @45 with its own version, fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V46;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V45;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V46)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V45));
    expect(salesAgentOf(SALES_WEB_PROFILE_V46)).toEqual({ agentId: 'sales-web', version: 46 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V46)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V45));
  });

  it('inherits every label-keyed control of @45; only @46 carries the team hours; not a canary profile', () => {
    const sets = [SALES_SHORT_OFFER_PROFILES, SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@46'), [...set].join(',')).toBe(set.has('sales-web@45'));
    expect([...SALES_TEAM_HOURS_PROFILES]).toEqual(['sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@46');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@46');
  });

  it('composes exactly the capabilities of @45, plus the team-hours context source', () => {
    expect(ids('sales-web@46')).toEqual(ids('sales-web@45'));
    expect(sources('sales-web@46')).toEqual([...sources('sales-web@45'), TEAM_HOURS_SOURCE_ID]);
    expect(sources('sales-web@45')).not.toContain(TEAM_HOURS_SOURCE_ID);
  });

  it('definition v45 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(45))))).toBe('6aa007d8e1b21c2af8c288d706e21a226fedce1d11004f81ee454853e423b156');
  });

  it('definition v46 = v45 with one sentence of the consultation rule changed, within 50,000 characters', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(45);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(46);
    expect(vb).toBe(46);
    expect(rb).toEqual(ra);
    expect(ib.length).toBeLessThanOrEqual(50_000);
    expect(ib).toBe(ia.replace('never say when the answer will come.', 'say when the answer will come only from the team hours state, when present (then: our team is training 💪 and answers then).'));
    expect(ib).not.toBe(ia);
  });

  it('the team-hours item: none in service hours; outside them, when the team answers (today before opening)', async () => {
    expect(teamHoursContent(NOON)).toBeNull();
    expect(teamHoursContent(NIGHT)?.answers).toBe('el siguiente día hábil, entre las 10:00 y las 19:00');
    expect(teamHoursContent(EARLY)?.answers).toBe('hoy, entre las 10:00 y las 19:00');
    expect(teamHoursContent(NIGHT)?.about).toMatch(/«nuestro equipo está entrenando 💪 y te responderá»/);
    const source = new SalesTeamHoursContextSource();
    const request = (now: Date, taskType = 'sales.conversation') => ({ now, scope: {}, execution: { task: { taskId: 't-1', taskType } } }) as never;
    expect(await source.load(request(NOON))).toEqual([]);
    expect(await source.load(request(NIGHT, 'other.task'))).toEqual([]);
    const [item] = await source.load(request(NIGHT));
    expect(item).toMatchObject({ itemId: 'sales_team_hours:t-1', kind: 'state', authority: 'AUTHORITATIVE', taskId: 't-1', content: teamHoursContent(NIGHT) });
  });
});
