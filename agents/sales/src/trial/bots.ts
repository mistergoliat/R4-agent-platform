import { createHash } from 'node:crypto';
import { PlatformError, agentDefinitionSchema, skillInstructions, skillSetSchema, type AgentDefinition, type Skill, type SkillSet } from '@r4/contracts';
import type { ProductionProfile } from '@r4/live-ops';
import { SALES_BRANDS, SALES_WEB_AGENT_ID } from '../ids.js';
import { loadSalesMetaAgentDefinition, salesMetaAgentOf, salesMetaPieces, salesMetaProfile } from '../production/profile-meta.js';
import { loadSalesWebAgentDefinition, salesWebAgentVersion, salesWebProfile } from '../production/profile-web.js';

/**
 * (ADR-089) The bots of the trial chat: one per brand and channel. The profile is the one the channel's own gateway and
 * worker compose.
 */
export type TrialChannel = 'instagram' | 'facebook' | 'web';
export interface TrialBot {
  readonly id: string;
  readonly brand: string;
  readonly channel: TrialChannel;
  readonly profile: ProductionProfile;
  /** The agent it is: a brand's two networks are one (ADR-088). */
  readonly agentId: string;
}

const bot = (brand: string, channel: TrialChannel, label: string): TrialBot => {
  const profile = channel === 'web' ? salesWebProfile(label) : salesMetaProfile(label);
  if (!profile) throw new Error(`the trial bot ${brand}-${channel} names an unknown profile ${label}`);
  return { id: `${brand}-${channel}`, brand, channel, profile, agentId: salesMetaAgentOf(profile)?.agentId ?? SALES_WEB_AGENT_ID };
};

/** The version of each bot the bench starts from: a new one of a channel is a change of its line here. */
export const TRIAL_BOTS: readonly TrialBot[] = Object.freeze([
  bot('pesas-chile', 'instagram', 'sales-instagram@6'),
  bot('pesas-chile', 'facebook', 'sales-facebook@6'),
  bot('pesas-chile', 'web', 'sales-web@52'),
  ...SALES_BRANDS.flatMap((brand) => (['instagram', 'facebook'] as const).map((channel) => bot(brand, channel, `brand-${brand}-${channel}@2`))),
]);

export function trialBot(id: string): TrialBot {
  const found = TRIAL_BOTS.find((b) => b.id === id);
  if (!found) throw new PlatformError('not_found', 'trial_bot_not_found', `there is no trial bot "${id}"`);
  return found;
}

/** The registered definition a bot starts from. */
export function trialBase(b: TrialBot): AgentDefinition {
  const meta = salesMetaAgentOf(b.profile);
  return meta ? loadSalesMetaAgentDefinition(meta.agentId, meta.version) : loadSalesWebAgentDefinition(salesWebAgentVersion(b.profile)!);
}

/** What a Meta bot says in every call, piece by piece; the web agent's own set is the one of the database (ADR-085). */
export function trialMetaSet(b: TrialBot): SkillSet {
  const base = trialBase(b);
  const pieces = salesMetaPieces(base.agentId, base.version);
  if (!pieces) throw new Error(`${base.agentId}@${base.version} has no pieces`);
  return skillSetSchema.parse({ schemaVersion: 1, skills: [...pieces] });
}

/** Whose text a piece is: the brand's voice, the rules of a brand account, or what every bot of the channel shares. */
export const trialPieceOwner = (s: Pick<Skill, 'id'>): 'voice' | 'account' | 'shared' =>
  s.id.startsWith('voz-') || s.id.startsWith('pesin-') ? 'voice' : s.id === 'cuenta-de-marca' ? 'account' : 'shared';

/**
 * A trial conversation never runs a version another worker of the database serves: each text has its own version, from
 * this number on, derived from the text itself. The trace of a reply so says which text wrote it, and the day's trial
 * spend is the spend of these versions. ponytail: 28 bits of the hash; two texts with the same number are refused by
 * the registry (a version never changes its content).
 */
export const TRIAL_VERSION_FROM = 1_000_000_000;

export interface TrialText {
  readonly set: SkillSet;
  readonly definition: AgentDefinition;
}

/** The bot with these pieces changed by hand (piece id → its whole text). Without changes: the same text, as its own version. */
export function trialText(b: TrialBot, set: SkillSet, changes: Readonly<Record<string, string>> = {}): TrialText {
  const unknown = Object.keys(changes).filter((id) => !set.skills.some((s) => s.id === id));
  if (unknown.length > 0) throw new PlatformError('validation', 'trial_piece_unknown', `${b.id} has no piece ${unknown.join(', ')}`);
  const parsed = skillSetSchema.safeParse({ ...set, skills: set.skills.map((s) => (Object.hasOwn(changes, s.id) ? { ...s, text: changes[s.id]!.trim() } : s)) });
  if (!parsed.success) throw new PlatformError('validation', 'trial_text_refused', parsed.error.issues.map((i) => i.message).join('; '));
  // The set is given to its worker; the definition keeps the text of every call, so the registry says what it was.
  const text = { ...trialBase(b), instructions: skillInstructions(parsed.data) };
  const hash = createHash('sha256').update(JSON.stringify([b.id, text, parsed.data])).digest('hex');
  return { set: parsed.data, definition: agentDefinitionSchema.parse({ ...text, version: TRIAL_VERSION_FROM + Number.parseInt(hash.slice(0, 7), 16) }) };
}
