import { describe, expect, it } from 'vitest';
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
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V27,
  SALES_WEB_PROFILE_V28,
  SALES_WEB_QUOTE_PROFILES,
  composeSalesProductionWorker,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (ADR-081 N2, owner authorization 2026-12-07) sales-web@28 = sales-web@27 plus channel.notice_address.set@1, running
 * definition v28 = v27 whose complaint block becomes the after-sales block (D1). @27 composes exactly as before, so a
 * rollback is a version switch.
 */
const env = (profile: string) => loadProductionConfig({ R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false' });
const noStore = { readControls: () => Promise.reject(new Error('unused')), thread: () => Promise.reject(new Error('unused')) } as unknown as ProductionStore;
const http = <T extends object>(port: T) => Object.assign(Object.create(port) as T, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const options = (profile: string) => ({
  pool: { query: () => Promise.reject(new Error('no db')) } as never, store: noStore, production: env(profile),
  modelProvider: { providerId: 'none', invoke: () => Promise.reject(new Error('unused')) }, logger: createSilentLogger(),
  catalog: Object.assign(new FixtureCatalog() as CatalogPort, { bindingKind: 'http' }), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
  quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
  deskIngest: { url: 'http://127.0.0.1:3201/api/r4/opportunities', key: 'k'.repeat(40) },
  taskObservations: { listByTask: () => Promise.resolve([]) },
  storeKnowledge: () => Promise.resolve([]),
  storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
});
const composed = (profile: string) => composeSalesProductionWorker(options(profile));
const ids = (profile: string) => composed(profile).bindings.capabilities.list().map((c) => `${c.capabilityId}@${c.version}`).sort();
const sources = (profile: string) => (composed(profile).bindings.contextSources ?? []).map((s) => s.id);

describe('sales-web@28: sales-web@27 plus the notice address (ADR-081 N2)', () => {
  it('same channel; plus exactly the channel domain (internal) and channel.notice_address.set; its own version and fingerprint', () => {
    const { version: _a, description: _b, capabilities: capsNext, domains: domNext, ...restNext } = SALES_WEB_PROFILE_V28;
    const { version: _c, description: _d, capabilities: capsPrev, domains: domPrev, ...restPrev } = SALES_WEB_PROFILE_V27;
    expect(restNext).toEqual(restPrev);
    expect(domNext).toEqual({ ...domPrev, channel: expect.objectContaining({ status: 'INTERNAL' }) });
    expect(capsNext.slice(0, capsPrev.length)).toEqual(capsPrev);
    expect(capsNext.slice(capsPrev.length)).toEqual([{ capabilityId: 'channel.notice_address.set', domain: 'channel', effect: 'write', decision: 'ALLOW' }]);
    expect(profileFingerprint(SALES_WEB_PROFILE_V28)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V27));
    expect(salesAgentOf(SALES_WEB_PROFILE_V28)).toEqual({ agentId: 'sales-web', version: 28 });
  });

  it('composes @27 plus channel.notice_address.set@1 (with or without the notice on); same context sources; @27 unchanged', () => {
    expect(ids('sales-web@28')).toEqual([...ids('sales-web@27'), 'channel.notice_address.set@1'].sort());
    expect(ids('sales-web@27')).not.toContain('channel.notice_address.set@1');
    expect(() => composeSalesProductionWorker({ ...options('sales-web@28'), replyNotices: { setNoticeAddress: () => Promise.resolve(true) } })).not.toThrow();
    expect(sources('sales-web@28')).toEqual(sources('sales-web@27'));
  });

  it('its action policy is @27\'s plus channel.notice_address.set, autonomous', () => {
    const next = salesActionPolicyFor(SALES_WEB_PROFILE_V28);
    const prev = salesActionPolicyFor(SALES_WEB_PROFILE_V27);
    const { 'channel.notice_address.set': added, ...rest } = next.capabilities ?? {};
    expect(added).toEqual({ autonomy: 'allow' });
    expect(rest).toEqual(prev.capabilities);
    expect(next.riskClasses).toEqual(prev.riskClasses);
  });

  it('inherits every label-keyed control of @27', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES];
    for (const set of sets) expect(set.has('sales-web@28'), [...set].join(',')).toBe(set.has('sales-web@27'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@28');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@28');
  });

  it('definition v28 = v27 with the complaint block replaced by the after-sales block, the desk moment and the scope', () => {
    const a = loadSalesWebAgentDefinition(27);
    const b = loadSalesWebAgentDefinition(28);
    const { instructions: ia, version: _va, description: _da, capabilityScopes: sa, ...ra } = a;
    const { instructions: ib, version: _vb, description: _db, capabilityScopes: sb, ...rb } = b;
    expect(rb).toEqual(ra);
    expect(sb).toEqual([...sa, 'channel.notice_address']);
    const before = ia.split('\n\n');
    const after = ib.split('\n\n');
    expect(after).toHaveLength(before.length);
    const complaints = before.findIndex((p) => p.startsWith('Complaints\n'));
    const desk = before.findIndex((p) => p.startsWith('Sales opportunities (internal)'));
    expect(after[complaints]!.startsWith('After-sales\n')).toBe(true);
    expect(after[desk]!.replace('when you pass an after-sales case to the team (trigger=traspaso, topic reclamo, garantia, armado or mantencion)', 'when you pass a complaint to after-sales (trigger=traspaso, topic=reclamo)')).toBe(before[desk]);
    after.forEach((p, i) => { if (i !== complaints && i !== desk) expect(p).toBe(before[i]); });
  });

  it('the after-sales block: the four topics ask for the number and the email; the notice is promised only when recorded; nothing personal in a record', () => {
    const block = loadSalesWebAgentDefinition(28).instructions.split('\n\n').find((p) => p.startsWith('After-sales\n'))!;
    for (const topic of ['reclamo', 'garantia', 'armado', 'mantencion']) expect(block).toContain(topic);
    expect(block).toContain('ask for the order number and the email they bought with');
    expect(block).toContain('call channel.notice_address.set with that email exactly as they wrote it');
    expect(block).toContain('If channel.notice_address.set was accepted, tell them');
    expect(block).toContain('never promise the email notice');
    expect(block).toContain('never put them in any record');
    expect(block).toContain('a summary of the case without the email or the order number');
    expect(block).toContain('the answer will arrive only in this chat while they keep it open in this browser');
    expect(block).toContain('never use request_handoff');
  });
});
