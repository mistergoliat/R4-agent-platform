import { capabilityAvailability, type ProductionProfile } from '@r4/live-ops';
import { LANE_CAPABILITY_IDS } from '../ids.js';
import { SALES_DOMAINS } from './profile.js';
import { SALES_PRODUCTION_PROFILE_V31, SALES_PRODUCTION_PROFILE_V31_GATE } from './profile-v31.js';

/**
 * (ADR-078 N3, owner authorization 2026-12-05) Sales production profile, version 32: a quote lane CANDIDATE, NOT active.
 * @31 plus the home-gym build reads of the web chat (catalog.build_step and catalog.replacements, unchanged) over the
 * owner-signed store graph, desk.opportunity.record@3 (the topic of a consultation or a handoff) and the signed higher
 * model in each product read, pinned to definition v32 (v31 plus the text-only build, higher-model, complaint and offer
 * rules). @31 is not changed and stays the rollback.
 */
export const SALES_PRODUCTION_PROFILE_V32: ProductionProfile = Object.freeze({
  ...SALES_PRODUCTION_PROFILE_V31,
  version: 32,
  description: 'Sales F1 quote lane candidate (successor of @31): @31 plus catalog.build_step and catalog.replacements over the signed store graph, the signed higher model in product reads and desk.opportunity.record@3 (topic), pinned to definition v32 (text-only home-gym build, higher model once, complaints handed off, offers with both prices; ADR-078).',
  capabilities: [
    ...SALES_PRODUCTION_PROFILE_V31.capabilities,
    { capabilityId: LANE_CAPABILITY_IDS.catalogBuildStep, domain: SALES_DOMAINS.catalog, effect: 'read' as const },
    { capabilityId: LANE_CAPABILITY_IDS.catalogReplacements, domain: SALES_DOMAINS.catalog, effect: 'read' as const },
  ],
} satisfies ProductionProfile);

export const SALES_QUOTE_LANE_V32_PROFILE_LABEL = 'sales-production@32';

/**
 * (ADR-078) The profiles of this version, one per active channel: they read the owner-signed store graph (never the
 * exported file), add the signed higher model to product reads and record opportunities with desk.opportunity.record@3.
 * Strings, not imports: profile-web imports this pack's profiles.
 */
export const SALES_NEXT_VERSION_PROFILES: ReadonlySet<string> = new Set([SALES_QUOTE_LANE_V32_PROFILE_LABEL, 'sales-web@27', 'sales-web@28', 'sales-web@29', 'sales-web@30', 'sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52']);

/** (ADR-078 D1) Whether a worker of this profile loads the signed store graph: it grants a read that uses it. */
export function readsStoreGraph(profile: ProductionProfile): boolean {
  return [LANE_CAPABILITY_IDS.catalogBuildStep, LANE_CAPABILITY_IDS.catalogReplacements, LANE_CAPABILITY_IDS.catalogSetComplements].some((id) => capabilityAvailability(profile, id).available);
}

/** What must be true before @32 is activated on the lane: what @31 requires, plus the sales desk accepting @3 and the ADR-078 cases with the real model. */
export const SALES_PRODUCTION_PROFILE_V32_GATE = Object.freeze([
  ...SALES_PRODUCTION_PROFILE_V31_GATE.filter((g) => g.id !== 'profile-31-registered' && g.id !== 'explicit-authorization'),
  { id: 'desk-accepts-record-v3', blocking: true, requirement: 'the sales desk accepts desk.opportunity.record version 3 (topic) in production before this version records anything' },
  { id: 'signed-graph-loaded', blocking: true, requirement: 'the lane worker loads the signed store graph (a worker without it refuses to compose) and its memory is measured on the host with everything else running' },
  { id: 'next-version-l3', blocking: true, requirement: 'ADR-078 cases with the real model: text-only home-gym build within the budget, higher model offered once and never after a no, no higher model without a signed one, complaint handed off with topic reclamo, a warranty question not handed off, an offer stated with both prices and no own discount' },
  { id: 'profile-32-registered', blocking: true, requirement: 'identifier @32 registered with production:sales:bootstrap --lane (registers the candidate definition v32)' },
  { id: 'explicit-authorization', blocking: true, requirement: 'explicit owner authorization to switch the lane to @32, by exact SHA; @31 kept as rollback' },
] as const);
