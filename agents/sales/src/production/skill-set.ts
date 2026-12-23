import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { skillSchema, skillSetSchema, type SharedSkill, type Skill, type SkillSet } from '@r4/contracts';

/**
 * (ADR-085) Skills as files of the pack: a whole set or some skills to add to one. Each text is a list of lines, so a change
 * reads line by line in a review. It is only where a version starts: an agent runs the version in the artifact registry.
 */
const fileSchema = z.looseObject({ skills: z.array(z.looseObject({ text: z.array(z.string()) })) });

export const readSkillFile = (json: unknown): Skill[] => fileSchema.parse(json).skills.map((s) => skillSchema.parse({ ...s, text: s.text.join('\n') }));

/** The first set of the web agent: the instructions of sales-web@49, line by line, by topic. */
export const loadSalesWebSkills = (): SkillSet =>
  skillSetSchema.parse({ schemaVersion: 1, skills: readSkillFile(JSON.parse(readFileSync(fileURLToPath(new URL('../../skills/sales-web.skills.json', import.meta.url)), 'utf8'))) });

/** The set with these skills: one with the same id is replaced where it was, a new one goes at the end. */
export function withSkills(set: SkillSet, changed: readonly z.input<typeof skillSetSchema>['skills'][number][]): SkillSet {
  const byId = new Map(changed.map((s) => [s.id, s]));
  const kept = set.skills.map((s) => byId.get(s.id) ?? s);
  return skillSetSchema.parse({ ...set, skills: [...kept, ...changed.filter((s) => !set.skills.some((o) => o.id === s.id))] });
}

/** (ADR-090) The shared skills assigned to an agent, as pieces to add to its own set: one with the id of its own takes its place. */
export const assignedSkills = (shared: readonly { readonly id: string; readonly skill: SharedSkill }[], agentId: string): Skill[] =>
  shared.filter((s) => s.skill.agents.includes(agentId)).map(({ id, skill: { title, when, words, capabilities, text } }) => ({ id, title, load: 'on_demand', when, words, capabilities, text }));

/** The same rules with every skill in every call: what separates the effect of loading them on demand from their text. */
export const allLoaded = (set: SkillSet): SkillSet => skillSetSchema.parse({ ...set, skills: set.skills.map((s): Skill => ({ ...s, load: 'always', words: [], capabilities: [] })) });

/** What changed between two sets, by skill. */
export function skillChanges(from: SkillSet, to: SkillSet): { readonly added: string[]; readonly removed: string[]; readonly changed: string[] } {
  const a = new Map(from.skills.map((s) => [s.id, JSON.stringify(s)]));
  const b = new Map(to.skills.map((s) => [s.id, JSON.stringify(s)]));
  return { added: [...b.keys()].filter((id) => !a.has(id)), removed: [...a.keys()].filter((id) => !b.has(id)), changed: [...b.keys()].filter((id) => a.has(id) && a.get(id) !== b.get(id)) };
}
