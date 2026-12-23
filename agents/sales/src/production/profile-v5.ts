import { DEFAULT_ACTION_POLICY, type ActionPolicyConfigurationInput } from '@r4/policy-engine';
import { profileLabel, type ProductionProfile } from '@r4/live-ops';
import { AUTONOMOUS_QUOTE_LIMIT_ENV } from '../capabilities/autonomy-limits.js';
import { AUTONOMOUS_QUOTE_CAPABILITY_IDS, CAPABILITY_IDS } from '../ids.js';
import { SALES_DOMAINS, SALES_PRODUCTION_ACTION_POLICY } from './profile.js';
import { QUOTE_CONTRACT_REF, SALES_PRODUCTION_PROFILE_V4 } from './profile-v4.js';

/**
 * Sales production profile, version 5 (R4-J3E, ADR-034). NOT deployed and
 * NOT selected by any production worker in this slice.
 *
 * = sales-production@4 with AUTONOMOUS quote issuance: quote.create@3 (the
 * same Quote V2 port, request, idempotency and reconciliation as @2) is an
 * ALLOW write under its own action policy, gated by a deterministic
 * commercial decision and configured limits instead of a human approval;
 * quote.preview (READ) builds the commercial snapshot; the Sales workspace
 * update is version 2 (the customer's shipping choice and quote request).
 * Everything else is v4 verbatim (Catalog and Shipping REAL read-only,
 * Customer UNAVAILABLE, same channel). @1–@4, their fingerprints and
 * SALES_PRODUCTION_ACTION_POLICY are untouched: quote.create@2 keeps
 * requiring approval wherever it is registered.
 */
export const SALES_PRODUCTION_PROFILE_V5: ProductionProfile = Object.freeze({
  profileId: 'sales-production',
  version: 5,
  description: 'Sales canary on a dedicated WhatsApp number: Catalog and Shipping read-only; Quote V2 autonomous issuance of eligible quotes (quote.create@3) within configured limits; customer unavailable; no delivery of quotes.',
  domains: {
    ...SALES_PRODUCTION_PROFILE_V4.domains,
    [SALES_DOMAINS.quote]: { status: 'REAL', contractRef: QUOTE_CONTRACT_REF, note: 'HTTP binding as v4; issuance without a human for a recomputed, customer-requested commercial snapshot within configured limits (ADR-034); no email, no PDF to the channel' },
  },
  channel: { ...SALES_PRODUCTION_PROFILE_V4.channel },
  capabilities: [
    ...SALES_PRODUCTION_PROFILE_V4.capabilities.map((c) => (c.capabilityId === CAPABILITY_IDS.quoteCreate ? { capabilityId: CAPABILITY_IDS.quoteCreate, domain: SALES_DOMAINS.quote, effect: 'write' as const, decision: 'ALLOW' as const } : c)),
    { capabilityId: AUTONOMOUS_QUOTE_CAPABILITY_IDS.quotePreview, domain: SALES_DOMAINS.quote, effect: 'read' as const },
  ],
  unsupportedContent: 'handoff',
} satisfies ProductionProfile);

/**
 * The action policy of sales-production@5 (ADR-034). It differs from
 * SALES_PRODUCTION_ACTION_POLICY in exactly one rule: `quote.create` is
 * autonomous (still provisional identity and cited evidence). Every risk class
 * keeps the platform default, so no other write — financial, external
 * communication, privileged, or any future irreversible write — becomes
 * autonomous. The Policy Engine also keeps enforcing each capability's own
 * approvalPolicy: quote.create@2 (approvalPolicy=required) would still need a
 * human under this policy; only quote.create@3 (approvalPolicy=none) runs
 * without one, and only after its commercial decision.
 */
export const SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-production-autonomous-policy',
  version: 1,
  riskClasses: DEFAULT_ACTION_POLICY.riskClasses,
  capabilities: {
    [CAPABILITY_IDS.workspaceUpdate]: { autonomy: 'allow' },
    [CAPABILITY_IDS.quoteCreate]: { autonomy: 'allow', minimumIdentity: 'provisional', requireEvidence: true },
  },
} satisfies ActionPolicyConfigurationInput);

/** (ADR-057 C4) sales-web@19: the autonomous policy plus quote.email (an external communication the capability gates itself). */
export const SALES_WEB_QUOTE_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-web-quote-policy',
  version: 1,
  riskClasses: DEFAULT_ACTION_POLICY.riskClasses,
  capabilities: {
    ...SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY.capabilities,
    'quote.email': { autonomy: 'allow', minimumIdentity: 'provisional' },
  },
} satisfies ActionPolicyConfigurationInput);

/** (ADR-062 O1) sales-web@21: the web quote policy plus desk.opportunity.record (an internal record: autonomous, no identity needed). */
export const SALES_WEB_DESK_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-web-quote-policy',
  version: 2,
  riskClasses: DEFAULT_ACTION_POLICY.riskClasses,
  capabilities: {
    ...SALES_WEB_QUOTE_ACTION_POLICY.capabilities,
    'desk.opportunity.record': { autonomy: 'allow' },
  },
} satisfies ActionPolicyConfigurationInput);

/** (ADR-081 N2) sales-web@28: the web desk policy plus channel.notice_address.set (the platform accepts only an address the contact wrote). */
export const SALES_WEB_NOTICE_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-web-quote-policy',
  version: 3,
  riskClasses: DEFAULT_ACTION_POLICY.riskClasses,
  capabilities: {
    ...SALES_WEB_DESK_ACTION_POLICY.capabilities,
    'channel.notice_address.set': { autonomy: 'allow' },
  },
} satisfies ActionPolicyConfigurationInput);

/** (ADR-062 O1) sales-production@27: the autonomous policy @26 runs plus desk.opportunity.record. */
export const SALES_PRODUCTION_DESK_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-production-desk-policy',
  version: 1,
  riskClasses: SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY.riskClasses,
  capabilities: {
    ...SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY.capabilities,
    'desk.opportunity.record': { autonomy: 'allow' },
  },
} satisfies ActionPolicyConfigurationInput);

/** (ADR-062 O1) sales-instagram@2 and sales-facebook@2: the policy their v1 runs plus desk.opportunity.record. */
export const SALES_META_DESK_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-meta-desk-policy',
  version: 1,
  riskClasses: SALES_PRODUCTION_ACTION_POLICY.riskClasses,
  capabilities: {
    ...SALES_PRODUCTION_ACTION_POLICY.capabilities,
    'desk.opportunity.record': { autonomy: 'allow' },
  },
} satisfies ActionPolicyConfigurationInput);

/**
 * Profiles whose quote issuance is autonomous (they compose quote.preview and workspace.update@2 and the
 * autonomous action policy): @5 (quote.create@3, model-attested request), @6 (R4-J3E-B: quote.create@4,
 * customer confirmation read from the conversation) and @7 (R4-J3E-C1: quote.create@5, the exact Sales-rendered offer).
 */
export const SALES_AUTONOMOUS_QUOTE_PROFILES: ReadonlySet<string> = new Set(['sales-production@5', 'sales-production@6', 'sales-production@7', 'sales-production@8', 'sales-production@12', 'sales-production@14', 'sales-production@15', 'sales-production@16', 'sales-production@17', 'sales-production@18', 'sales-production@19', 'sales-production@20', 'sales-production@21', 'sales-production@22', 'sales-production@23', 'sales-production@24', 'sales-production@25', 'sales-production@26', 'sales-production@27', 'sales-production@28', 'sales-production@29', 'sales-production@30', 'sales-production@31', 'sales-production@32', 'sales-web@19', 'sales-web@20', 'sales-web@21', 'sales-web@22', 'sales-web@23', 'sales-web@24', 'sales-web@25', 'sales-web@26', 'sales-web@27', 'sales-web@28', 'sales-web@29', 'sales-web@30', 'sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);

export function isAutonomousQuoteProfile(profile: ProductionProfile): boolean {
  return SALES_AUTONOMOUS_QUOTE_PROFILES.has(profileLabel(profile));
}

/** The action policy a profile runs: the autonomous one only for @5, @6 and @7; every earlier profile keeps SALES_PRODUCTION_ACTION_POLICY (same object, same hash). */
export function salesProductionActionPolicy(profile: ProductionProfile): ActionPolicyConfigurationInput {
  return isAutonomousQuoteProfile(profile) ? SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY : SALES_PRODUCTION_ACTION_POLICY;
}

/** What must be true before v5 is deployed (none of it is done by R4-J3E). */
export const SALES_PRODUCTION_PROFILE_V5_GATE = Object.freeze([
  { id: 'adr-034', blocking: true, requirement: 'ADR-034 accepted by the owner (autonomous issuance supersedes ADR-029 REQUIRE_APPROVAL for quote.create in @5 only)' },
  { id: 'limits-approved', blocking: true, requirement: `production values of ${Object.values(AUTONOMOUS_QUOTE_LIMIT_ENV).join(', ')} decided and approved by the business owner` },
  { id: 'sales-migration', blocking: true, requirement: 'Sales migration 0008_sales_autonomous_quote_decisions applied (sales:migrate) before any worker runs the new code' },
  { id: 'definition-v5-registered', blocking: true, requirement: 'Sales definition v5 registered by production:sales:bootstrap (v3 and v4 unchanged)' },
  { id: 'autonomous-canary', blocking: true, requirement: 'an isolated autonomous canary E2E with the real model, Catalog, Shipping and Quote V2 (no channel, no email) passed' },
  { id: 'intent-attestation', blocking: true, requirement: 'owner decision on the customer-intent evidence: the quote request is recorded by the agent (model-attested) because no platform seam exposes the customer inbound text to the pack (ADR-034 §Limits)' },
  { id: 'explicit-authorization', blocking: true, requirement: 'explicit user authorization to deploy and select sales-production@5' },
] as const);

// The selectable profile registry (v1–v8) and the pinned definition versions live in profile-v8.ts (R4-J4-R4).
