import type { ProductionProfile } from '@r4/live-ops';
import { SALES_BRAND_VOICE_LABELS } from '../ids.js';
import { SALES_PRODUCTION_PROFILE_V30, SALES_PRODUCTION_PROFILE_V30_GATE } from './profile-v30.js';

/**
 * (ADR-076, owner authorization 2026-12-02) Sales production profile, version 31: a quote lane CANDIDATE, NOT active.
 * @30 pinned to definition v31 = v30 plus the «Signed store knowledge» block, and composed with the signed store
 * knowledge (ADR-052 knowledge entries) in its context. Same capabilities and policies as @30; @30 is not changed and
 * stays the rollback (a version switch: @30 never sees the knowledge).
 */
export const SALES_PRODUCTION_PROFILE_V31: ProductionProfile = Object.freeze({
  ...SALES_PRODUCTION_PROFILE_V30,
  version: 31,
  description: 'Sales F1 quote lane candidate (successor of @30): @30 unchanged, pinned to definition v31 (v30 plus the signed store knowledge rule) and composed with the signed store knowledge in its context (ADR-076).',
} satisfies ProductionProfile);

export const SALES_QUOTE_LANE_V31_PROFILE_LABEL = 'sales-production@31';

/**
 * (ADR-076) The profiles composed with the signed store knowledge, one per channel. Every other profile (their bases
 * included) composes exactly as before. Strings, not imports: profile-web and profile-meta import this pack's profiles.
 */
export const SALES_STORE_KNOWLEDGE_PROFILES: ReadonlySet<string> = new Set([...SALES_BRAND_VOICE_LABELS, 'sales-web@26', 'sales-web@27', 'sales-web@28', 'sales-web@29', 'sales-web@30', 'sales-web@31', 'sales-web@32', 'sales-web@33', 'sales-web@34', 'sales-web@35', 'sales-web@36', 'sales-web@38', 'sales-web@40', 'sales-web@41', 'sales-web@42', 'sales-web@44', 'sales-web@45', 'sales-web@46', 'sales-web@47', 'sales-web@48', 'sales-web@49', 'sales-web@50', 'sales-web@51', 'sales-web@52', SALES_QUOTE_LANE_V31_PROFILE_LABEL, 'sales-production@32', 'sales-instagram@4', 'sales-facebook@4']);

/** What must be true before @31 is activated on the lane: what @30 requires, plus the knowledge cases with the real model. */
export const SALES_PRODUCTION_PROFILE_V31_GATE = Object.freeze([
  ...SALES_PRODUCTION_PROFILE_V30_GATE.filter((g) => g.id !== 'profile-30-registered' && g.id !== 'explicit-authorization'),
  { id: 'store-knowledge-l3', blocking: true, requirement: 'store knowledge cases with the real model: a question a signed entry covers is answered without a consultation; an uncovered store question is consulted as before; a price question is answered from the catalog' },
  { id: 'profile-31-registered', blocking: true, requirement: 'identifier @31 registered with production:sales:bootstrap --lane (registers the candidate definition v31)' },
  { id: 'explicit-authorization', blocking: true, requirement: 'explicit owner authorization to switch the lane to @31, by exact SHA; @30 kept as rollback' },
] as const);
