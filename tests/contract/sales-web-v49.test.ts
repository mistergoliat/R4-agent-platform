import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_MAX_CHARS, type CapabilityDefinition } from '@r4/contracts';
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
  SALES_WEB_PROFILE_V48,
  SALES_WEB_PROFILE_V49,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';
import { TEAM_HOURS_SOURCE_ID } from '@r4-sales/agent';

/** (ADR-086) sales-web@49 = sales-web@48 plus the conversation's next step and the reading of the platform's own turns. */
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

describe('sales-web@49: sales-web@48 that can take the initiative', () => {
  it('the profile of @48 plus sales.next_step.set, with its own version and fingerprint', () => {
    const { version: _a, description: _b, capabilities: next, ...rest } = SALES_WEB_PROFILE_V49;
    const { version: _c, description: _d, capabilities: prev, ...before } = SALES_WEB_PROFILE_V48;
    expect(rest).toEqual(before);
    expect(next).toEqual([...prev, { capabilityId: 'sales.next_step.set', domain: 'sales-workspace', effect: 'write', decision: 'ALLOW' }]);
    expect(profileFingerprint(SALES_WEB_PROFILE_V49)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V48));
    expect(salesAgentOf(SALES_WEB_PROFILE_V49)).toEqual({ agentId: 'sales-web', version: 49 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V49)).toBeDefined();
  });

  it('inherits every label-keyed control of @48; not a canary profile', () => {
    const sets = [SALES_TEAM_HOURS_PROFILES, SALES_SHORT_OFFER_PROFILES, SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@49'), [...set].join(',')).toBe(set.has('sales-web@48'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@49');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@49');
  });

  it('composes the capabilities of @48 plus the note, and the same context sources', () => {
    expect(ids('sales-web@49')).toEqual([...ids('sales-web@48'), 'sales.next_step.set@1'].sort());
    expect(sources('sales-web@49')).toEqual(sources('sales-web@48'));
    expect(sources('sales-web@49')).toContain(TEAM_HOURS_SOURCE_ID);
  });

  it('definition v48 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(48))))).toBe('cb5d5307e6d272c992a8161e0123524f8fef4c77cb15b12d85c3549b8fbee26b');
  });

  it('definition v49 = v48 plus two lines, the scope and the after-reply note; within the cap', () => {
    const { instructions: ia, version: _va, description: _da, capabilityScopes: sa, replyFirst: fa, ...ra } = loadSalesWebAgentDefinition(48);
    const { instructions: ib, version: vb, description: _db, capabilityScopes: sb, replyFirst: fb, ...rb } = loadSalesWebAgentDefinition(49);
    expect(vb).toBe(49);
    expect(rb).toEqual(ra);
    expect(sb).toEqual([...sa, 'sales.next_step.write']);
    expect(fb).toEqual({ ...fa, afterReply: [...fa!.afterReply!, 'sales.next_step.set'] });
    const a = ia.split('\n');
    const added = ib.split('\n').filter((line) => !a.includes(line));
    expect(added).toHaveLength(2);
    expect(ib.split('\n').filter((line) => !added.includes(line))).toEqual(a);
    expect(added[0]).toContain('[r4:prepara]');
    expect(added[0]).toContain('silence is a valid answer');
    expect(added[1]).toMatch(/^- sales\.next_step\.set notes/);
    expect(ib.length).toBeLessThanOrEqual(AGENT_INSTRUCTIONS_MAX_CHARS);
  });
});
