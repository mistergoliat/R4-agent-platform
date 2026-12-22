import { z } from 'zod';
import { CapabilityFailure, type CapabilityRegistration } from '@r4/capability-runtime';
import type { SkillSetReader } from '@r4/context-compiler';
import { LOAD_SKILL_CAPABILITY_ID, slugSchema } from '@r4/contracts';
import { readDefinition } from './common.js';

/**
 * (ADR-085) skills.load@1: the agent asks for a skill of its index that the platform did not load. The read itself returns
 * no rules: its recorded result is what puts the skill's text among the agent's rules from the next step on, so a skill
 * always arrives as platform content and never as an observation.
 */
export const LOAD_SKILL_SCOPE = 'skills.read';

export const loadSkillInput = z.strictObject({ skill: slugSchema });
export const loadSkillOutput = z.strictObject({ skill: slugSchema, loaded: z.literal(true) });

export function loadSkillCapability(deps: { readonly sets: SkillSetReader | null; readonly name: string; readonly now?: () => Date }): CapabilityRegistration<z.infer<typeof loadSkillInput>, z.infer<typeof loadSkillOutput>> {
  const now = deps.now ?? (() => new Date());
  return {
    definition: readDefinition({
      capabilityId: LOAD_SKILL_CAPABILITY_ID,
      description:
        'Loads one skill of the Skills index in your instructions: its rules are in the skills section of the platform context from your next step on, for the rest of the conversation. Only for a skill the index lists, that applies now and that the skills section does not hold yet. Without a Skills index in your instructions there is nothing to load.',
      owner: 'platform-skills',
      requiredScopes: [LOAD_SKILL_SCOPE],
      freshnessTtlMs: null,
      timeoutMs: 5_000,
    }),
    input: loadSkillInput,
    output: loadSkillOutput,
    handler: async ({ skill }) => {
      const available = (await deps.sets?.current(deps.name, now()))?.set.skills.filter((s) => s.load === 'on_demand').map((s) => s.id) ?? [];
      if (!available.includes(skill)) throw new CapabilityFailure(`there is no skill "${skill}" to load`, { category: 'not_found', code: 'unknown_skill', retryable: false, available });
      return { skill, loaded: true as const };
    },
  };
}
