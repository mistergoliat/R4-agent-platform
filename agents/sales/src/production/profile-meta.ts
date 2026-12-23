import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { agentDefinitionSchema, skillInstructions, type AgentDefinition, type Skill } from '@r4/contracts';
import { profileLabel, type ProductionProfile } from '@r4/live-ops';
import { META_CONTRACT_REF, type MetaSurface } from '@r4-adapters/meta';
import { SALES_BRANDS, SALES_FACEBOOK_AGENT_ID, SALES_INSTAGRAM_AGENT_ID } from '../ids.js';
import { SALES_WEB_PROFILE_V1 } from './profile-web.js';
import { readSkillFile } from './skill-set.js';
import { DESK_DOMAIN, DESK_INGEST_CONTRACT_REF, DESK_OPPORTUNITY_CAPABILITY_ID } from '../capabilities/desk-opportunity.js';

/**
 * (ADR-060 M1, ADR-053: one agent per channel) Pesín in Meta direct messages, two agents of the same Sales pack:
 * sales-instagram (Instagram Direct, a training buddy first) and sales-facebook (Messenger on the Facebook Page, the
 * sales advisor). Each is its own channel, profile, definition line, gateway and worker, with its own versions and
 * metrics. Both carry the web chat's reads (Catalog V2 with Discover and per-variant sellability, Shipping) and
 * consultations to the team without pausing; NO writes (no workspace, Quote, Checkout, Customer or payment): the
 * contact buys in the store with the product's link. Media the channel cannot represent is told to the agent.
 */
const metaProfile = (surface: MetaSurface, profileId: string, description: string): ProductionProfile =>
  Object.freeze({
    profileId,
    version: 1,
    description,
    domains: { ...SALES_WEB_PROFILE_V1.domains },
    channel: { id: surface, status: 'REAL', contractRef: META_CONTRACT_REF },
    capabilities: [...SALES_WEB_PROFILE_V1.capabilities],
    unsupportedContent: 'inform_agent',
  } satisfies ProductionProfile);

export const SALES_INSTAGRAM_PROFILE_V1 = metaProfile('instagram', SALES_INSTAGRAM_AGENT_ID, 'Pesín in Instagram Direct, a training buddy first: Catalog V2 read-only including Discover and per-variant sellability; Shipping read-only; consultations to the team without pause; no writes; the contact buys in the store with the product link.');
export const SALES_FACEBOOK_PROFILE_V1 = metaProfile('facebook', SALES_FACEBOOK_AGENT_ID, 'Pesín in Messenger on the Facebook Page, the sales advisor: Catalog V2 read-only including Discover and per-variant sellability; Shipping read-only; consultations to the team without pause; no writes; the contact buys in the store with the product link.');

/**
 * (ADR-062 O1, all channels; owner 2026-11-25) v1 plus desk.opportunity.record@1 (write, ALLOW, autonomous) on its own
 * REAL sales-desk domain: Pesín records the sales opportunity in the sales desk (on a consultation, or with buying
 * intent when the conversation ends; no quote here). Pinned to definition v2 = v1 plus the opportunity-record block.
 * The worker requires the desk ingest (R4_DESK_INGEST_URL, R4_DESK_INGEST_KEY). Everything else is v1's.
 */
const withDesk = (v1: ProductionProfile, description: string): ProductionProfile =>
  Object.freeze({
    ...v1,
    version: 2,
    description,
    domains: { ...v1.domains, [DESK_DOMAIN]: { status: 'REAL', contractRef: DESK_INGEST_CONTRACT_REF, note: 'internal opportunity record in the sales desk; no customer contact, no money' } },
    capabilities: [...v1.capabilities, { capabilityId: DESK_OPPORTUNITY_CAPABILITY_ID, domain: DESK_DOMAIN, effect: 'write' as const, decision: 'ALLOW' as const }],
  } satisfies ProductionProfile);

export const SALES_INSTAGRAM_PROFILE_V2 = withDesk(SALES_INSTAGRAM_PROFILE_V1, 'sales-instagram@1 that records each sales opportunity in the sales desk (consultation, or buying intent at the end), classified from closed lists; never shown to the contact; its only write.');
export const SALES_FACEBOOK_PROFILE_V2 = withDesk(SALES_FACEBOOK_PROFILE_V1, 'sales-facebook@1 that records each sales opportunity in the sales desk (consultation, or buying intent at the end), classified from closed lists; never shown to the contact; its only write.');

/**
 * (Owner decision 2026-12-02, every channel) v2 pinned to definition v3 = v2 with the team's service hours changed from
 * 10:00–17:00 to 10:00–19:00 (Monday to Friday). Everything else is v2's; v2 stays the rollback.
 */
const withHours19 = (v2: ProductionProfile, description: string): ProductionProfile => Object.freeze({ ...v2, version: 3, description } satisfies ProductionProfile);

export const SALES_INSTAGRAM_PROFILE_V3 = withHours19(SALES_INSTAGRAM_PROFILE_V2, 'sales-instagram@2 pinned to definition v3: the team attends Monday to Friday from 10:00 to 19:00 (owner decision 2026-12-02); everything else is v2\'s.');
export const SALES_FACEBOOK_PROFILE_V3 = withHours19(SALES_FACEBOOK_PROFILE_V2, 'sales-facebook@2 pinned to definition v3: the team attends Monday to Friday from 10:00 to 19:00 (owner decision 2026-12-02); everything else is v2\'s.');

/**
 * (ADR-076, owner authorization 2026-12-02) v3 pinned to definition v4 = v3 plus the «Signed store knowledge» block, and
 * composed with the signed store knowledge in its context. Everything else is v3's; v3 stays the rollback.
 */
const withKnowledge = (v3: ProductionProfile, description: string): ProductionProfile => Object.freeze({ ...v3, version: 4, description } satisfies ProductionProfile);

export const SALES_INSTAGRAM_PROFILE_V4 = withKnowledge(SALES_INSTAGRAM_PROFILE_V3, 'sales-instagram@3 pinned to definition v4 and composed with the signed store knowledge (ADR-076): store facts the team confirmed and the owner signed are answered directly instead of consulting; never over the catalog. Everything else is v3\'s.');
export const SALES_FACEBOOK_PROFILE_V4 = withKnowledge(SALES_FACEBOOK_PROFILE_V3, 'sales-facebook@3 pinned to definition v4 and composed with the signed store knowledge (ADR-076): store facts the team confirmed and the owner signed are answered directly instead of consulting; never over the catalog. Everything else is v3\'s.');

/**
 * (ADR-088) One voice per account. @5 of Pesas Chile is @4 with the voice of its account (one agent per network, owner
 * 2026-11-25); a brand (HWM, Obelix, Promachine) is one agent for both networks, with a profile for each. Capabilities,
 * policy and domains are @4's: only the text of the agent changes.
 */
const withVoice = (v4: ProductionProfile, profileId: string, version: number, description: string): ProductionProfile => Object.freeze({ ...v4, profileId, version, description } satisfies ProductionProfile);

export const SALES_INSTAGRAM_PROFILE_V5 = withVoice(SALES_INSTAGRAM_PROFILE_V4, SALES_INSTAGRAM_AGENT_ID, 5, 'sales-instagram@4 with the voice of Pesas Chile (ADR-088); everything else is v4\'s.');
export const SALES_FACEBOOK_PROFILE_V5 = withVoice(SALES_FACEBOOK_PROFILE_V4, SALES_FACEBOOK_AGENT_ID, 5, 'sales-facebook@4 with the voice of Pesas Chile (ADR-088); everything else is v4\'s.');
export const SALES_BRAND_PROFILES: readonly ProductionProfile[] = Object.freeze(
  SALES_BRANDS.flatMap((brand) => [
    withVoice(SALES_INSTAGRAM_PROFILE_V4, `brand-${brand}-instagram`, 1, `The ${brand} brand's own Instagram account (ADR-088): the brand's voice and only its products; capabilities and policy of sales-instagram@4.`),
    withVoice(SALES_FACEBOOK_PROFILE_V4, `brand-${brand}-facebook`, 1, `The ${brand} brand's own Facebook Page (ADR-088): the brand's voice and only its products; capabilities and policy of sales-facebook@4.`),
  ]),
);

/**
 * (ADR-088) The text of each agent: these pieces of skills/social.skills.json, then the ones every account shares.
 * ponytail: the file holds the current text only; a changed text is a new version, and an older one runs as registered.
 */
const SHARED_PIECES = ['red', 'conversacion', 'productos', 'verdad', 'capacidades', 'consultas', 'contactos', 'registro', 'revision'];
const VOICES: Readonly<Record<string, { readonly displayName: string; readonly pieces: readonly string[] }>> = {
  'sales-instagram@5': { displayName: 'Pesas Chile (Instagram Direct)', pieces: ['pesin-instagram', 'voz-pesas-chile'] },
  'sales-facebook@5': { displayName: 'Pesas Chile (Messenger)', pieces: ['pesin-facebook', 'voz-pesas-chile'] },
  'brand-hwm@1': { displayName: 'HWM (Instagram and Facebook)', pieces: ['voz-hwm', 'cuenta-de-marca'] },
  'brand-obelix@1': { displayName: 'Obelix (Instagram and Facebook)', pieces: ['voz-obelix', 'cuenta-de-marca'] },
  'brand-promachine@1': { displayName: 'Promachine (Instagram and Facebook)', pieces: ['voz-promachine', 'cuenta-de-marca'] },
};

/** The pieces of an agent with a voice, in the order its text is built; null: an agent whose text is one piece (before ADR-088). */
export function salesMetaPieces(agentId: string, version: number): readonly Skill[] | null {
  const voice = VOICES[`${agentId}@${version}`];
  if (!voice) return null;
  const file = readSkillFile(JSON.parse(readFileSync(fileURLToPath(new URL('../../skills/social.skills.json', import.meta.url)), 'utf8')));
  return [...voice.pieces, ...SHARED_PIECES].map((id) => {
    const piece = file.find((s) => s.id === id);
    if (!piece) throw new Error(`social.skills.json has no piece "${id}"`);
    return piece;
  });
}

export const SALES_META_PROFILES: readonly ProductionProfile[] = Object.freeze([SALES_INSTAGRAM_PROFILE_V1, SALES_FACEBOOK_PROFILE_V1, SALES_INSTAGRAM_PROFILE_V2, SALES_FACEBOOK_PROFILE_V2, SALES_INSTAGRAM_PROFILE_V3, SALES_FACEBOOK_PROFILE_V3, SALES_INSTAGRAM_PROFILE_V4, SALES_FACEBOOK_PROFILE_V4, SALES_INSTAGRAM_PROFILE_V5, SALES_FACEBOOK_PROFILE_V5, ...SALES_BRAND_PROFILES]);
/** The definition (agent id and version) each Meta profile pins. */
const SALES_META_AGENTS: Readonly<Record<string, { readonly agentId: string; readonly version: number }>> = Object.freeze({
  'sales-instagram@1': { agentId: SALES_INSTAGRAM_AGENT_ID, version: 1 },
  'sales-facebook@1': { agentId: SALES_FACEBOOK_AGENT_ID, version: 1 },
  'sales-instagram@2': { agentId: SALES_INSTAGRAM_AGENT_ID, version: 2 },
  'sales-facebook@2': { agentId: SALES_FACEBOOK_AGENT_ID, version: 2 },
  'sales-instagram@3': { agentId: SALES_INSTAGRAM_AGENT_ID, version: 3 },
  'sales-facebook@3': { agentId: SALES_FACEBOOK_AGENT_ID, version: 3 },
  'sales-instagram@4': { agentId: SALES_INSTAGRAM_AGENT_ID, version: 4 },
  'sales-facebook@4': { agentId: SALES_FACEBOOK_AGENT_ID, version: 4 },
  'sales-instagram@5': { agentId: SALES_INSTAGRAM_AGENT_ID, version: 5 },
  'sales-facebook@5': { agentId: SALES_FACEBOOK_AGENT_ID, version: 5 },
  ...Object.fromEntries(SALES_BRANDS.flatMap((brand) => ['instagram', 'facebook'].map((network) => [`brand-${brand}-${network}@1`, { agentId: `brand-${brand}`, version: 1 }]))),
});

export function salesMetaProfile(label: string): ProductionProfile | null {
  return SALES_META_PROFILES.find((p) => profileLabel(p) === label) ?? null;
}

export function isSalesMetaProfile(profile: ProductionProfile): boolean {
  return salesMetaProfile(profileLabel(profile)) !== null;
}

/** The definition a Meta profile pins (null for any other profile). */
export function salesMetaAgentOf(profile: ProductionProfile): { readonly agentId: string; readonly version: number } | null {
  return SALES_META_AGENTS[profileLabel(profile)] ?? null;
}

export function loadSalesMetaAgentDefinition(agentId: string, version = 1): AgentDefinition {
  const voice = VOICES[`${agentId}@${version}`];
  if (!voice && agentId !== SALES_INSTAGRAM_AGENT_ID && agentId !== SALES_FACEBOOK_AGENT_ID) throw new Error(`${agentId} is not a Sales Meta agent`);
  const candidate = (name: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`../../candidates/${name}.candidate.json`, import.meta.url)), 'utf8'));
  // A voice changes only who speaks and how: task types, scopes, model needs and budgets are sales-instagram@4's.
  const definition = agentDefinitionSchema.parse(
    voice
      ? { ...(candidate('sales-instagram.v4') as AgentDefinition), agentId, version, displayName: voice.displayName, description: `${voice.displayName}: the voice of the account over the shared rules of direct messages (ADR-088, skills/social.skills.json).`, instructions: skillInstructions({ skills: salesMetaPieces(agentId, version)! }) }
      : candidate(`${agentId}.v${version}`),
  );
  if (definition.agentId !== agentId || definition.version !== version) throw new Error(`${agentId}.v${version}.candidate.json does not declare ${agentId}@${version}`);
  return definition;
}
