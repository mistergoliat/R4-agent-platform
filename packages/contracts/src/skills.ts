import { z } from 'zod';
import { AGENT_INSTRUCTIONS_MAX_CHARS } from './agent-definition.js';
import { capabilityIdSchema, slugSchema, uniqueArray } from './primitives.js';

/**
 * ADR-085: an agent's instructions as named skills. A skill set is one version of a signed Artifact (ADR-058) of kind
 * `skills.<name>`; a definition names its set in `skills`. The set holds the whole instruction text: what was examined
 * together is what is signed together, and a correction needs no new version of the agent.
 */
export const SKILL_SET_KIND_PREFIX = 'skills.';
export const skillSetKind = (name: string): string => `${SKILL_SET_KIND_PREFIX}${name}`;
export const SKILL_TEXT_MAX_CHARS = 10_000;
/** The READ capability with which an agent asks for a skill the platform did not load. */
export const LOAD_SKILL_CAPABILITY_ID = 'skills.load';

export const skillSchema = z
  .strictObject({
    id: slugSchema,
    title: z.string().trim().min(1).max(80),
    /** `always`: part of the instructions of every call. `on_demand`: only in the conversations that need it. */
    load: z.enum(['always', 'on_demand']),
    /** on_demand: when it is needed, in one line. The agent reads these lines as an index and may ask for the skill. */
    when: z.string().trim().max(240).default(''),
    /** on_demand: beginnings of words or phrases that load it when a participant writes them (case, accents and punctuation do not matter). */
    words: uniqueArray(z.string().trim().min(3).max(60)).max(150).default([]),
    /** on_demand: loaded from the call after the agent used one of these. */
    capabilities: uniqueArray(capabilityIdSchema).max(20).default([]),
    text: z.string().max(SKILL_TEXT_MAX_CHARS).refine((t) => t.length > 0 && t === t.trim(), 'must not be empty nor start or end with blank space'),
  })
  .superRefine((skill, ctx) => {
    if (skill.load === 'on_demand' && skill.when === '') ctx.addIssue({ code: 'custom', path: ['when'], message: 'an on_demand skill says when it is needed' });
    if (skill.load === 'always' && skill.words.length + skill.capabilities.length > 0) ctx.addIssue({ code: 'custom', path: ['load'], message: 'an always skill has no loading rules' });
  });
export type Skill = z.output<typeof skillSchema>;

export const skillSetSchema = z.strictObject({ schemaVersion: z.literal(1), skills: z.array(skillSchema).min(1).max(100) }).superRefine((set, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', path: ['skills'], message });
  if (new Set(set.skills.map((s) => s.id)).size !== set.skills.length) issue('skill ids must be unique');
  if (!set.skills.some((s) => s.load === 'always')) issue('at least one skill is always loaded');
  const chars = skillInstructions(set).length;
  if (chars > AGENT_INSTRUCTIONS_MAX_CHARS) issue(`the always-loaded text has ${chars} characters (at most ${AGENT_INSTRUCTIONS_MAX_CHARS})`);
});
export type SkillSet = z.output<typeof skillSetSchema>;

/**
 * ADR-090: one skill several agents use, as an Artifact of its own (kind `skill.<id>`): it is created, corrected and undone
 * by itself, and it names the agents it is assigned to. Always on_demand: what goes in every call is an agent's own text.
 */
export const SHARED_SKILL_KIND_PREFIX = 'skill.';
/** Shorter than any slug: the kind of an Artifact holds 64 characters with its prefix. */
export const sharedSkillIdSchema = slugSchema.max(50);
export const sharedSkillSchema = z.strictObject({
  schemaVersion: z.literal(1),
  title: skillSchema.shape.title,
  when: z.string().trim().min(1).max(240),
  words: skillSchema.shape.words,
  capabilities: skillSchema.shape.capabilities,
  text: skillSchema.shape.text,
  /** None: nobody uses it (an Artifact is never deleted). */
  agents: uniqueArray(slugSchema).max(50),
});
export type SharedSkill = z.output<typeof sharedSkillSchema>;

const SKILL_INDEX = [
  'Skills',
  '- Some of your rules load only in the conversations that need them, most of them by themselves as soon as the visitor mentions the topic. The ones loaded now are in "skills", at the end of the platform context: follow them exactly like these instructions.',
  `- Look there first and never read again a skill that is already there. Only when one listed here applies and is not there, read it with ${LOAD_SKILL_CAPABILITY_ID} before you reply about it or act on it, and never answer from memory. It takes one step: do not read one that does not apply. Never mention skills to the visitor.`,
];

/** The instruction text of every call: the always skills in order and, when there are others, the index of them. */
export function skillInstructions(set: { readonly skills: readonly Pick<Skill, 'id' | 'load' | 'when' | 'text'>[] }): string {
  const parts = set.skills.filter((s) => s.load === 'always').map((s) => s.text);
  const others = set.skills.filter((s) => s.load === 'on_demand');
  if (others.length > 0) parts.push([...SKILL_INDEX, ...others.map((s) => `- ${s.id}: ${s.when}`)].join('\n'));
  return parts.join('\n\n');
}
