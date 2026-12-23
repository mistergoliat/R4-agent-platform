import { profileLabel, type ProductionProfile } from '@r4/live-ops';
import type { ActionPolicyConfigurationInput } from '@r4/policy-engine';
import { CUSTOMER_PURCHASE_HISTORY_CAPABILITY_ID } from '../capabilities/customer-v2.js';
import { IDENTITY_VERIFICATION_CAPABILITY_IDS } from '../capabilities/identity-verification.js';
import type { SalesAgentDefinitionVersion } from '../definition.js';
import { CAPABILITY_IDS, SALES_BRAND_VOICE_LABELS } from '../ids.js';
import { SALES_DOMAINS, SALES_PRODUCTION_PROFILE } from './profile.js';
import { SALES_PRODUCTION_PROFILE_V2_CANDIDATE } from './profile-v2.js';
import { SALES_PRODUCTION_PROFILE_V3 } from './profile-v3.js';
import { SALES_PRODUCTION_PROFILE_V4 } from './profile-v4.js';
import { SALES_META_DESK_ACTION_POLICY, SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY, SALES_PRODUCTION_DESK_ACTION_POLICY, SALES_PRODUCTION_PROFILE_V5, SALES_WEB_DESK_ACTION_POLICY, SALES_WEB_NOTICE_ACTION_POLICY, SALES_WEB_QUOTE_ACTION_POLICY, salesProductionActionPolicy } from './profile-v5.js';
import { SALES_PRODUCTION_PROFILE_V6 } from './profile-v6.js';
import { SALES_PRODUCTION_PROFILE_V7 } from './profile-v7.js';
import { SALES_PRODUCTION_V15_ACTION_POLICY, isCheckoutLaneProfile } from './profile-v15.js';

export const CUSTOMER_PROFILE_CONTRACT_REF = 'customer-profile:docs/contracts/customer-sales-context-v1-rc2 (sales-context v1-rc2, candidate; owner commit bbd766e; pinned R4-J4-R3)';
export const CUSTOMER_IDENTITY_CONTRACT_REF = 'customer-identity-authority:contract/cia/v1-d2 (v1-d2-candidate, accepted for synthetic interoperability only; owner commit 7525395)';

/**
 * Sales production profile, version 8 (R4-J4-R4). NOT deployed and NOT selected by any
 * production worker.
 *
 * = sales-production@7 plus the Customer reads and the channel identity verification:
 *   customer.get_context@3, customer.get_purchase_history@2   (RR-1 revalidation, SEC-S6)
 *   identity.verification_status@1                           (read)
 *   identity.start_verification@1                            (write, autonomous: OA-05)
 * Catalog, Shipping, Quote, the channel and every @7 rule are unchanged. @1–@7 are untouched.
 *
 * Both new domains are REAL because a REAL domain is the only one whose reads are offered
 * (capabilityAvailability). REAL names the owners' services and contracts, not their data: the
 * adapters accept only R4_CUSTOMER_MODE=synthetic, `synthetic-` credentials and loopback URLs,
 * and refuse `real` (real customer data is J7).
 */
export const SALES_PRODUCTION_PROFILE_V8: ProductionProfile = Object.freeze({
  profileId: 'sales-production',
  version: 8,
  description: 'Sales canary: @7 (Catalog and Shipping read-only, Quote V2 autonomous issuance of the exact Sales-rendered offer, kill switch) plus Customer Profile reads behind CIA identity resolution and the autonomous e-mail verification start; synthetic owners only; no delivery of quotes.',
  domains: {
    ...SALES_PRODUCTION_PROFILE_V7.domains,
    [SALES_DOMAINS.customer]: { status: 'REAL', contractRef: CUSTOMER_PROFILE_CONTRACT_REF, note: 'HTTP binding, read-only, after CIA resolve and grant; R4_CUSTOMER_MODE=synthetic only (real refused by the adapter); optional for the sale: a failure never blocks Catalog, Shipping or a guest quote' },
    [SALES_DOMAINS.identity]: { status: 'REAL', contractRef: CUSTOMER_IDENTITY_CONTRACT_REF, note: 'CIA resolve and verification start with the agent credential (synthetic only); confirm runs in the gateway only, behind the inbound inspector in full mode (ADR-040)' },
  },
  channel: { ...SALES_PRODUCTION_PROFILE_V7.channel },
  capabilities: [
    ...SALES_PRODUCTION_PROFILE_V7.capabilities,
    { capabilityId: CUSTOMER_PURCHASE_HISTORY_CAPABILITY_ID, domain: SALES_DOMAINS.customer, effect: 'read' as const },
    { capabilityId: IDENTITY_VERIFICATION_CAPABILITY_IDS.status, domain: SALES_DOMAINS.identity, effect: 'read' as const },
    { capabilityId: IDENTITY_VERIFICATION_CAPABILITY_IDS.start, domain: SALES_DOMAINS.identity, effect: 'write' as const, decision: 'ALLOW' as const },
  ],
  unsupportedContent: 'handoff',
} satisfies ProductionProfile);

/** The exact capability versions @8 composes; the profile itself carries no versions, so this map is pinned by contract tests. */
export const SALES_PRODUCTION_V8_CAPABILITY_VERSIONS = Object.freeze({
  [CAPABILITY_IDS.customerContext]: 3,
  [CUSTOMER_PURCHASE_HISTORY_CAPABILITY_ID]: 2,
  [IDENTITY_VERIFICATION_CAPABILITY_IDS.start]: 1,
  [IDENTITY_VERIFICATION_CAPABILITY_IDS.status]: 1,
} as const);

/**
 * The @8 action policy: the @7 autonomous policy plus the approved OA-05 rule, and nothing else.
 * Only identity.start_verification is allowed autonomously; every other EXTERNAL_COMMUNICATION
 * still requires approval, and the @7 rules are copied unchanged.
 */
export const SALES_PRODUCTION_V8_ACTION_POLICY: ActionPolicyConfigurationInput = Object.freeze({
  policyId: 'sales-production-autonomous-policy',
  version: 2,
  riskClasses: SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY.riskClasses,
  capabilities: {
    ...SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY.capabilities,
    [IDENTITY_VERIFICATION_CAPABILITY_IDS.start]: { autonomy: 'allow' },
  },
} satisfies ActionPolicyConfigurationInput);

/** Profiles that compose Customer and identity verification (J4-R4). */
export const SALES_CUSTOMER_IDENTITY_PROFILES: ReadonlySet<string> = new Set(['sales-production@8']);

export function isCustomerIdentityProfile(profile: ProductionProfile): boolean {
  return SALES_CUSTOMER_IDENTITY_PROFILES.has(profileLabel(profile));
}

/** The action policy a profile runs: @8 and (R4 Checkout) @15 their own; every other profile exactly what it ran before. */
export function salesActionPolicyFor(profile: ProductionProfile): ActionPolicyConfigurationInput {
  if (isCheckoutLaneProfile(profile)) return SALES_PRODUCTION_V15_ACTION_POLICY;
  // (ADR-057 C4) The web quote profile (a string, not an import: profile-web imports this pack's earlier profiles).
  if (['sales-web@19', 'sales-web@20'].includes(profileLabel(profile))) return SALES_WEB_QUOTE_ACTION_POLICY;
  // (ADR-062 O1) sales-web@21 also records opportunities in the sales desk.
  if (['sales-web@21', 'sales-web@22', 'sales-web@23', 'sales-web@24', 'sales-web@25', 'sales-web@26', 'sales-web@27'].includes(profileLabel(profile))) return SALES_WEB_DESK_ACTION_POLICY;
  // (ADR-081 N2) sales-web@28 also records the contact's notice address.
  if (['sales-web@28', 'sales-web@29', 'sales-web@30', 'sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52'].includes(profileLabel(profile))) return SALES_WEB_NOTICE_ACTION_POLICY;
  // (ADR-062 O1, all channels) The WhatsApp lane @27 and the Meta v2 profiles also record opportunities.
  if (['sales-production@27', 'sales-production@28', 'sales-production@29', 'sales-production@30', 'sales-production@31', 'sales-production@32'].includes(profileLabel(profile))) return SALES_PRODUCTION_DESK_ACTION_POLICY;
  if ([...SALES_BRAND_VOICE_LABELS, 'sales-instagram@2', 'sales-facebook@2', 'sales-instagram@3', 'sales-instagram@4', 'sales-facebook@3', 'sales-facebook@4'].includes(profileLabel(profile))) return SALES_META_DESK_ACTION_POLICY;
  return isCustomerIdentityProfile(profile) ? SALES_PRODUCTION_V8_ACTION_POLICY : salesProductionActionPolicy(profile);
}

/** What must be true before v8 is deployed (none of it is done by R4-J4-R4). */
export const SALES_PRODUCTION_PROFILE_V8_GATE = Object.freeze([
  { id: 'v7-gate', blocking: true, requirement: 'every blocking item of SALES_PRODUCTION_PROFILE_V7_GATE (v8 keeps the whole @7 offer and issuance)' },
  { id: 'j4-r4-review', blocking: true, requirement: 'R4-J4-R4 implementation reviewed and accepted by the owner' },
  { id: 'identity-migrations', blocking: true, requirement: 'identity-verification migrations 0011–0014 applied before any worker or gateway runs @8 (the worker refuses to start otherwise)' },
  { id: 'gateway-inspector-full', blocking: true, requirement: 'every channel gateway composes the inbound inspector in full (ADR-040); a gateway without it refuses to start while the component mode is full; mixed replicas excluded by the deployment procedure (R3-04)' },
  { id: 'binding-immutability', blocking: true, requirement: 'RR-1 R-4: binding immutability enforced before J4-R5 (owner decision, 2026-10-22)' },
  { id: 'deployed-synthetic-owners', blocking: true, requirement: 'CIA and Customer Profile deployed as test services in synthetic mode, with CP enforce, the r4-sales principal and network containment (J4-R5)' },
  { id: 'canary-evidence-policy', blocking: true, requirement: 'the J4 canary worker runs R4_CONTEXT_EXPIRED_EVIDENCE=exclude, synthetic data only, isolated, with a verified purge (owner decision; production values unchanged)' },
  { id: 'real-data', blocking: true, requirement: 'real customer data is J7: G-16, AP-*, RR-1 R-1..R-3, RS-01..04, BA-01..06, OA-10, CP L-1 and the CIA DEP-* gates' },
  { id: 'explicit-authorization', blocking: true, requirement: 'explicit user authorization to deploy and select sales-production@8' },
] as const);

/** The Sales production profiles a deployment may select with R4_PROD_POLICY_PROFILE. */
export const SALES_PRODUCTION_PROFILES: readonly ProductionProfile[] = Object.freeze([
  SALES_PRODUCTION_PROFILE,
  SALES_PRODUCTION_PROFILE_V2_CANDIDATE,
  SALES_PRODUCTION_PROFILE_V3,
  SALES_PRODUCTION_PROFILE_V4,
  SALES_PRODUCTION_PROFILE_V5,
  SALES_PRODUCTION_PROFILE_V6,
  SALES_PRODUCTION_PROFILE_V7,
  SALES_PRODUCTION_PROFILE_V8,
]);

/** The Sales production profile declared by `label` (`sales-production@1..8`), or null. */
export function salesProductionProfile(label: string): ProductionProfile | null {
  return SALES_PRODUCTION_PROFILES.find((profile) => profileLabel(profile) === label) ?? null;
}

/**
 * The Sales definition version each production profile runs. Production
 * pins it: a conversation task is created for exactly this version, so
 * registering a newer definition never switches an existing profile (the
 * registry otherwise resolves the latest). Kept outside the profile objects
 * so the deployed fingerprints are unchanged.
 */
export const SALES_PRODUCTION_AGENT_VERSIONS: Readonly<Record<string, SalesAgentDefinitionVersion>> = Object.freeze({
  'sales-production@1': 3,
  'sales-production@2': 3,
  'sales-production@3': 4,
  'sales-production@4': 4,
  'sales-production@5': 5,
  'sales-production@6': 6,
  'sales-production@7': 7,
  'sales-production@8': 8,
  // (R4-J5 F1) Pinned for the isolated canary only: @12 is not in SALES_PRODUCTION_PROFILES, so no production worker selects it.
  'sales-production@12': 12,
  // (ADR-045) The E1 lane profile: absent from SALES_PRODUCTION_PROFILES, selectable only by a production worker and as a gateway lane.
  'sales-production@13': 13,
  // (R4 Quote E2E) The E2 quote lane profile: like @13, a lane profile only.
  'sales-production@14': 14,
  'sales-production@16': 16,
  // (O-2) @17 = @16 with catalog.get_product_context@2: same definition v16.
  'sales-production@17': 16,
  // (Quote PDF delivery) @18 = @17 plus the issued quote's PDF to the conversation; definition v17 = v16 except the document sentence.
  'sales-production@18': 17,
  // (F1) @19 = @18 + delivery at the Shipping owner price (F1 policy v2) + acceptance in natural language; definition v19 (v17 + offer, acceptance and validity rules). v18 is pinned by no profile.
  'sales-production@19': 19,
  // (owner decision 2026-11-17) @20 = @19 pinned to definition v20 (v19 plus the Don Pesín voice); @19 stays the rollback.
  'sales-production@20': 20,
  // (owner feedback 2026-11-17) @21 = @20 pinned to definition v21 (v20 plus the feedback edits); @20 stays the rollback.
  'sales-production@21': 21,
  // (owner feedback 2026-11-17 on live @21) @22 = @21 pinned to definition v22; @21 stays the rollback.
  'sales-production@22': 22,
  // (owner decision 2026-11-23 on live @22) @23 = @22 pinned to definition v23 (units in stock on request, capped at 20); @22 stays the rollback.
  'sales-production@23': 23,
  // (ADR-056 K3) @24 = @23 pinned to definition v24 (consultations without pause); @23 stays the rollback.
  'sales-production@24': 24,
  // (owner feedback on the live @24 relay test) @25 = @24 pinned to definition v25; @24 stays the rollback.
  'sales-production@25': 25,
  // (owner decisions 2026-11-23) @26 = @25 pinned to definition v26; @25 stays the rollback.
  'sales-production@26': 26,
  // (ADR-062 O1, all channels) @27 = @26 plus desk.opportunity.record, pinned to definition v27 (v26 plus the opportunity-record block); @26 stays the rollback.
  'sales-production@27': 27,
  // (ADR-062, signals) @28 = @27 with desk.opportunity.record@2, pinned to definition v28 (v27 with the opportunity block changed); @27 stays the rollback.
  'sales-production@28': 28,
  // (owner 2026-11-25, sales-web@22 exam) @29 = @28 pinned to definition v29 (B2B handoff and record, closing line only after two insistences, re-record after a joke, short off-topic replies); @28 stays the rollback.
  'sales-production@29': 29,
  // (owner decision 2026-12-02, service hours 10:00–19:00) @30 = @28 pinned to definition v30 (v28 with only the team's hours changed; @29's changes not included); @28 stays the rollback.
  'sales-production@30': 30,
  // (ADR-076, signed store knowledge) @31 = @30 pinned to definition v31 (v30 plus the signed store knowledge rule) and composed with the knowledge; @30 stays the rollback.
  'sales-production@31': 31,
  // (ADR-078 N3) @32 = @31 plus the build reads over the signed graph, the signed higher model and desk.opportunity.record@3, pinned to definition v32; @31 stays the rollback.
  'sales-production@32': 32,
  // (R4 Checkout integration) The E3 checkout sandbox lane profile: a lane profile only.
  'sales-production@15': 15,
});

export function salesProductionAgentVersion(profile: ProductionProfile): SalesAgentDefinitionVersion {
  const version = SALES_PRODUCTION_AGENT_VERSIONS[profileLabel(profile)];
  if (version === undefined) throw new Error(`no Sales definition version is pinned for ${profileLabel(profile)}`);
  return version;
}
