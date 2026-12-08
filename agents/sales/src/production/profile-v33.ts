import type { ProductionProfile } from '@r4/live-ops';
import { CUSTOMER_HISTORY_CONTRACT_REF, CUSTOMER_HISTORY_DOMAIN, OWNED_AND_SUGGESTED_CAPABILITY_ID } from '../capabilities/customer-owned-and-suggested.js';
import { SALES_PRODUCTION_PROFILE_V32, SALES_PRODUCTION_PROFILE_V32_GATE } from './profile-v32.js';

/**
 * (ADR-083) Sales production profile, version 33: a quote lane CANDIDATE, NOT active. @32 plus
 * customer.owned_and_suggested@1 (read) on its own REAL customer-history domain: what the customer of the WhatsApp
 * conversation already bought from the store and the compatible complement the store signed for it, pinned to
 * definition v33 (v32 plus the «Lo que el cliente ya tiene» block). WhatsApp only: no web or Meta profile grants it.
 * The profile's `customer` domain stays UNAVAILABLE (no identity, no sales context). @32 is not changed and stays the
 * rollback.
 */
export const SALES_PRODUCTION_PROFILE_V33: ProductionProfile = Object.freeze({
  ...SALES_PRODUCTION_PROFILE_V32,
  version: 33,
  description: 'Sales F1 quote lane candidate (successor of @32): @32 unchanged plus customer.owned_and_suggested@1, which reads what the customer of the WhatsApp conversation already bought and the compatible complements signed for it (names and catalog keys only: no amounts, no personal data); pinned to definition v33 (v32 plus the owned-products block; ADR-083).',
  domains: {
    ...SALES_PRODUCTION_PROFILE_V32.domains,
    [CUSTOMER_HISTORY_DOMAIN]: { status: 'REAL', contractRef: CUSTOMER_HISTORY_CONTRACT_REF, note: 'read-only: owned products by the verified WhatsApp phone and their signed complements; no customer contact, no money' },
  },
  capabilities: [...SALES_PRODUCTION_PROFILE_V32.capabilities, { capabilityId: OWNED_AND_SUGGESTED_CAPABILITY_ID, domain: CUSTOMER_HISTORY_DOMAIN, effect: 'read' as const }],
} satisfies ProductionProfile);

export const SALES_QUOTE_LANE_V33_PROFILE_LABEL = 'sales-production@33';

/** What must be true before @33 is activated on the lane: what @32 requires, plus ADR-083, both services and the cases with the real model. */
export const SALES_PRODUCTION_PROFILE_V33_GATE = Object.freeze([
  ...SALES_PRODUCTION_PROFILE_V32_GATE.filter((g) => g.id !== 'profile-32-registered' && g.id !== 'explicit-authorization'),
  { id: 'adr-083-accepted', blocking: true, requirement: 'ADR-083 accepted by the owner: Pesín reads a customer\'s purchases by the verified WhatsApp phone, and what he may say from them' },
  { id: 'customer-history-configured', blocking: true, requirement: 'the lane worker runs with R4_CUSTOMER_PROFILE_BASE_URL, R4_CUSTOMER_PROFILE_BEARER_TOKEN, R4_OPPORTUNITY_ENGINE_BASE_URL and R4_OPPORTUNITY_ENGINE_BEARER_TOKEN against the deployed services (without them the capability only answers that there is no history)' },
  { id: 'owned-and-suggested-l3', blocking: true, requirement: 'cases with the real model and the real services (tests/integration/sales-owned-suggested-live.test.ts, R4_LIVE_OWNED=1): a complement recommended from what the customer owns and read in the catalog before it is offered, a customer without history served normally, a request for the purchase list answered without amounts or personal data' },
  { id: 'profile-33-registered', blocking: true, requirement: 'identifier @33 registered with production:sales:bootstrap --lane (registers the candidate definition v33)' },
  { id: 'explicit-authorization', blocking: true, requirement: 'explicit owner authorization to switch the lane to @33, by exact SHA; @32 kept as rollback' },
] as const);
