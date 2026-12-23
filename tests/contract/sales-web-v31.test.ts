import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { capabilityDefinitionSchema, decisionFeaturesOf, type CapabilityDefinition } from '@r4/contracts';
import { PROTOCOL_INSTRUCTIONS, parseAgentDecision, protocolInstructionsFor, type CapabilityDescriptor } from '@r4/agent-kernel';
import type { ModelResponse } from '@r4/model-gateway';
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
  SALES_WEB_PROFILE_V30,
  SALES_WEB_PROFILE_V31,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  composeSalesProductionWorker,
  composeSalesWebGateway,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (ADR-079 F2) sales-web@31 = sales-web@30 pinned to definition v31: the same profile with `replyFirst` and the lines
 * that tell the model how to use it. Only @31 composes the capability declarations it needs (quote.preview@5 with the
 * offer as a message for the requester, quote.create with quoteNumber referenceable, quote.email@2); @30 and every
 * earlier profile compose exactly as before.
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
const descriptor = (c: CapabilityDefinition): CapabilityDescriptor => ({
  capabilityId: c.capabilityId, version: c.version, description: c.description, riskClass: c.riskClass, inputSchema: c.inputSchema,
  ...(c.referenceableOutputFields ? { referenceableOutputFields: c.referenceableOutputFields } : {}),
  ...(c.messageOutputFields ? { messageOutputFields: c.messageOutputFields } : {}),
});
const gateway = (profile: string) => {
  const env = { ...prodEnv(profile), R4_WEB_ACCOUNT_REF: 'shop-test', R4_WEB_SHARED_SECRET: 'w'.repeat(40), R4_WEB_EDGE_URL: 'http://127.0.0.1:1' };
  return composeSalesWebGateway({ pool: noDb, production: loadProductionConfig(env), env }).bindings;
};
const reply = (structuredData: unknown): ModelResponse => ({ content: null, toolCalls: [], structuredData, usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop', latencyMs: 1, provider: { providerId: 'fake', modelId: 'fake', requestId: null } });
const candidate = (version: number) => readFileSync(new URL(`../../agents/sales/candidates/sales-web.v${String(version)}.candidate.json`, import.meta.url), 'utf8');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('sales-web@31: sales-web@30 that replies first (ADR-079 F2)', () => {
  it('the same profile as @30 but its version: same channel, domains and capability ids; its own fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V31;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V30;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V31)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V30));
    expect(salesAgentOf(SALES_WEB_PROFILE_V31)).toEqual({ agentId: 'sales-web', version: 31 });
  });

  it("composes @30's capabilities under @30's policy; only quote.preview (@5) and quote.email (@2) change version", () => {
    const changed = (list: string[]) => list.map((id) => id.replace(/^quote\.preview@5$/, 'quote.preview@4').replace(/^quote\.email@2$/, 'quote.email@1'));
    expect(ids('sales-web@31')).toContain('quote.preview@5');
    expect(ids('sales-web@31')).toContain('quote.email@2');
    expect(changed(ids('sales-web@31'))).toEqual(ids('sales-web@30'));
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V31)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V30));
  });

  it('only @31 declares output fields: quote.create quoteNumber (referenceable), quote.preview@5 offerMessage (message); each declaration validates', () => {
    const declared = (profile: string) => definitions(profile).filter((c) => c.referenceableOutputFields || c.messageOutputFields).map((c) => [c.capabilityId, c.referenceableOutputFields ?? null, c.messageOutputFields ?? null]);
    expect(declared('sales-web@31')).toEqual([['quote.create', ['quoteNumber'], null], ['quote.preview', null, ['offerMessage']]]);
    for (const label of SALES_WEB_PROFILES.map(profileLabel).filter((l) => !SALES_WEB_REPLY_FIRST_PROFILES.has(l) && SALES_WEB_QUOTE_PROFILES.has(l))) expect(declared(label), label).toEqual([]);
    for (const c of definitions('sales-web@31')) expect(capabilityDefinitionSchema.safeParse(c).success, c.capabilityId).toBe(true);
    // A declared field the output schema does not have is refused (Core contract, F1): the declaration cannot drift.
    const preview = definitions('sales-web@31').find((c) => c.capabilityId === 'quote.preview')!;
    expect(capabilityDefinitionSchema.safeParse({ ...preview, messageOutputFields: ['presentation'] }).success).toBe(false);
  });

  it('inherits every label-keyed control of @30; the only reply-first profile; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES];
    for (const set of sets) expect(set.has('sales-web@31'), [...set].join(',')).toBe(set.has('sales-web@30'));
    expect([...SALES_WEB_REPLY_FIRST_PROFILES]).toEqual(['sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@31');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@31');
    expect(gateway('sales-web@31').badRating?.profiles).toEqual(['sales-web@31']);
  });

  it('definition v30 is unchanged (no replyFirst; its parsed content is the pre-ADR-079-F2 one)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(30))))).toBe('3f054863297683df842d0451779a09b0a19f1d39191bedadda5ff01b7a3a5204');
    expect(loadSalesWebAgentDefinition(30).replyFirst).toBeUndefined();
    expect(protocolInstructionsFor(loadSalesWebAgentDefinition(30).replyFirst, definitions('sales-web@30').map(descriptor))).toBe(PROTOCOL_INSTRUCTIONS);
  });

  it('definition v31 = v30 plus replyFirst and nine reworded lines (then, replyWith, actions/$from, replyOnSuccess, the prepared read)', () => {
    const a = loadSalesWebAgentDefinition(30);
    const b = loadSalesWebAgentDefinition(31);
    const { instructions: ia, version: _va, description: _da, ...ra } = a;
    const { instructions: ib, version: _vb, description: _db, replyFirst, ...rb } = b;
    expect(rb).toEqual(ra);
    expect(replyFirst).toEqual({
      afterReply: ['sales.workspace.update', 'desk.opportunity.record'],
      replyOnSuccess: ['quote.email'],
      actionSequences: true,
      replyWith: true,
      prepare: { capabilityId: 'catalog.get_product_context', arguments: { productKey: { $context: 'productKey' } } },
    });
    expect(decisionFeaturesOf(replyFirst)).toEqual({ then: true, replyOnSuccess: true, actions: true, replyWith: true });
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(after.length).toBe(before.length);
    expect(after.filter((l) => !before.includes(l))).toHaveLength(9);
    expect(ib).toContain('Internal records (sales.workspace.update, desk.opportunity.record) go in the then of that reply, not before it');
    expect(ib).toContain('on a product page the platform usually reads it before your turn: use that current observation and do not read it again');
    expect(ib).toContain('Read it with replyWith offerMessage');
    expect(ib).toContain('actions [quote.create with that previewId citing the quote.preview observation in its evidenceRefs, then quote.email with quoteNumber {"$from": 0, "field": "quoteNumber"} and the address the visitor wrote]');
    expect(ib).toContain('Alone, it may carry replyOnSuccess');
    expect(ib).toContain('never with replyOnSuccess, so its record goes in the then of that reply');
    expect(ib).not.toContain('before your reply (your reply ends the turn)');
    expect(ib).not.toContain('both before your reply');
  });

  it('every capability replyFirst names is composed for @31 with the right effect: afterReply and replyOnSuccess writes, prepare a READ', () => {
    const { replyFirst } = loadSalesWebAgentDefinition(31);
    const byId = new Map(definitions('sales-web@31').map((c) => [c.capabilityId, c]));
    for (const id of [...replyFirst!.afterReply!, ...replyFirst!.replyOnSuccess!]) expect(byId.get(id)?.riskClass, id).not.toBe('READ');
    expect(byId.get(replyFirst!.prepare!.capabilityId)?.riskClass).toBe('READ');
    // The rendered protocol names exactly what @31 admits.
    const protocol = protocolInstructionsFor(replyFirst, definitions('sales-web@31').map(descriptor));
    expect(protocol).toContain('Only these capabilities may go in "then": sales.workspace.update, desk.opportunity.record.');
    expect(protocol).toContain('Referenceable output fields: quote.create: quoteNumber.');
    expect(protocol).toContain('Proposals admit it only for: quote.email.');
    expect(protocol).toContain('quote.preview: offerMessage.');
  });

  it('the parser admits the @31 decisions and refuses what replyFirst does not declare', () => {
    const { replyFirst } = loadSalesWebAgentDefinition(31);
    const context = { capabilities: definitions('sales-web@31').map(descriptor), observationIds: new Set<string>(), ...(replyFirst ? { replyFirst } : {}) };
    const ok = (d: unknown) => parseAgentDecision(reply(d), context).ok;
    expect(ok({ type: 'read_capability', capabilityId: 'quote.preview', arguments: {}, replyWith: 'offerMessage' })).toBe(true);
    expect(ok({ type: 'propose_action', actions: [{ capabilityId: 'quote.create', arguments: { previewId: 'p' } }, { capabilityId: 'quote.email', arguments: { quoteNumber: { $from: 0, field: 'quoteNumber' }, email: 'a@b.cl' } }] })).toBe(true);
    expect(ok({ type: 'respond', content: 'Listo.', then: [{ capabilityId: 'desk.opportunity.record', arguments: {} }] })).toBe(true);
    expect(ok({ type: 'propose_action', capabilityId: 'quote.email', arguments: { quoteNumber: 'Q-1', email: 'a@b.cl' }, replyOnSuccess: 'Te la envié a tu correo.' })).toBe(true);
    // Not declared: quote.create may not carry a reply; a quote is never a record after the reply; a field that is not a message.
    expect(ok({ type: 'propose_action', capabilityId: 'quote.create', arguments: { previewId: 'p' }, replyOnSuccess: 'Listo.' })).toBe(false);
    expect(ok({ type: 'respond', content: 'Listo.', then: [{ capabilityId: 'quote.email', arguments: {} }] })).toBe(false);
    expect(ok({ type: 'read_capability', capabilityId: 'quote.preview', arguments: {}, replyWith: 'presentation' })).toBe(false);
    // @30 (no replyFirst): every extension is an unknown key.
    const base = { capabilities: definitions('sales-web@30').map(descriptor), observationIds: new Set<string>() };
    expect(parseAgentDecision(reply({ type: 'read_capability', capabilityId: 'quote.preview', arguments: {}, replyWith: 'offerMessage' }), base).ok).toBe(false);
  });
});
