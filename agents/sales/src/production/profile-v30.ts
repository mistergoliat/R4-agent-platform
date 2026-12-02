import type { ProductionProfile } from '@r4/live-ops';
import { SALES_PRODUCTION_PROFILE_V28, SALES_PRODUCTION_PROFILE_V28_GATE } from './profile-v28.js';

/**
 * (Owner decision 2026-12-02, every channel: the team attends Monday to Friday 10:00–19:00) Sales production profile,
 * version 30: a quote lane CANDIDATE, NOT active. Based on @28 (the active lane iteration), NOT on @29 (merged, not
 * active, its exam postponed): @30 is @28 pinned to definition v30 = v28 with only the team's service hours changed
 * from 10:00–17:00 to 10:00–19:00. Same capabilities and policies as @28; @28 is not changed and stays the rollback.
 */
export const SALES_PRODUCTION_PROFILE_V30: ProductionProfile = Object.freeze({
  ...SALES_PRODUCTION_PROFILE_V28,
  version: 30,
  description: 'Sales F1 quote lane candidate (successor of @28, not of @29): @28 unchanged, pinned to definition v30 (v28 with the team attending Monday to Friday from 10:00 to 19:00, owner decision 2026-12-02).',
} satisfies ProductionProfile);

export const SALES_QUOTE_LANE_V30_PROFILE_LABEL = 'sales-production@30';

/** What must be true before @30 is activated on the lane: what @28 requires (only the hours text differs). */
export const SALES_PRODUCTION_PROFILE_V30_GATE = Object.freeze([
  ...SALES_PRODUCTION_PROFILE_V28_GATE.filter((g) => g.id !== 'profile-28-registered' && g.id !== 'explicit-authorization'),
  { id: 'profile-30-registered', blocking: true, requirement: 'identifier @30 registered with production:sales:bootstrap --lane (registers the candidate definition v30)' },
  { id: 'explicit-authorization', blocking: true, requirement: 'explicit owner authorization to switch the lane to @30, by exact SHA; @28 kept as rollback' },
] as const);
