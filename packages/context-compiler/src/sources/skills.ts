import { LOAD_SKILL_CAPABILITY_ID, skillSetSchema, type MemoryEntry, type Observation, type Skill, type SkillSet } from '@r4/contracts';
import type { StructuredLogger } from '@r4/observability';

/** One version of a skill set (ADR-085). */
export interface SkillSetVersion {
  readonly version: number;
  readonly set: SkillSet;
}

/** The set in force for a name; null: none, so the agent runs with its definition's own instructions. */
export interface SkillSetReader {
  current(name: string, now: Date): Promise<SkillSetVersion | null>;
}

/** Lowercase, without accents, every run of other characters as one space, with a space on both sides. */
const plain = (text: string): string => ` ${text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/**
 * The on_demand skills this conversation needs, in the set's order. Decided from durable facts only (what participants
 * wrote, what the agent used or asked for), so the same state always loads the same skills and a loaded one stays.
 */
export function loadedSkills(set: SkillSet, conversation: { readonly texts: readonly string[]; readonly observations: readonly Pick<Observation, 'source' | 'payload'>[] }): Skill[] {
  const onDemand = set.skills.filter((s) => s.load === 'on_demand');
  if (onDemand.length === 0) return [];
  const said = conversation.texts.map(plain);
  const used = new Set<string>();
  const asked = new Set<unknown>();
  for (const { source, payload } of conversation.observations) {
    used.add(source.capabilityId);
    // Its own output: a skill that does not exist never succeeds, so it carries none.
    if (source.capabilityId === LOAD_SKILL_CAPABILITY_ID) asked.add((payload as { skill?: string } | null)?.skill);
  }
  return onDemand.filter((s) => asked.has(s.id) || s.capabilities.some((c) => used.has(c)) || s.words.some((w) => said.some((t) => t.includes(plain(w).trimEnd()))));
}

/** What the participants of a conversation wrote (never the agent's own words). */
export const participantTexts = (entries: readonly MemoryEntry[]): string[] =>
  entries.flatMap((e) => (e.memoryType === 'CONVERSATIONAL' && e.content.actor.role !== 'agent' ? [e.content.text] : []));

export const SKILL_SET_REFRESH_MS = 5 * 60_000;

/**
 * Keeps each set in memory and reads it again in the background every SKILL_SET_REFRESH_MS: a call never waits for a
 * refresh, a failed or invalid read keeps the set in use, and a newly signed version is in force within that time.
 */
export function cachedSkillSets(read: (name: string) => Promise<{ readonly version: number; readonly content: unknown } | null>, logger: Pick<StructuredLogger, 'info' | 'warn'>, refreshMs = SKILL_SET_REFRESH_MS): SkillSetReader {
  const held = new Map<string, { value: SkillSetVersion | null; at: number | null; reading: Promise<void> | null }>();
  const refresh = (name: string, entry: { value: SkillSetVersion | null; at: number | null; reading: Promise<void> | null }, at: number): Promise<void> => {
    entry.reading ??= (async () => {
      try {
        const found = await read(name);
        const next = found ? { version: found.version, set: skillSetSchema.parse(found.content) } : null;
        if (next?.version !== entry.value?.version || entry.at === null) logger.info({ event: 'skills.loaded', set: name, version: next?.version ?? null, skills: next?.set.skills.length ?? 0 }, 'skill set in force');
        entry.value = next;
        entry.at = at;
      } catch (error) {
        // Without a set yet, `at` stays null: the next call tries again and this one runs with the definition's own text.
        if (entry.at !== null) entry.at = at;
        logger.warn({ event: 'skills.read_failed', set: name, kept: entry.value?.version ?? null, err: error instanceof Error ? error.message.slice(0, 200) : 'unexpected' }, 'skill set read failed; keeping the one in use');
      } finally {
        entry.reading = null;
      }
    })();
    return entry.reading;
  };
  return {
    async current(name, now) {
      let entry = held.get(name);
      if (!entry) held.set(name, (entry = { value: null, at: null, reading: null }));
      if (entry.at === null) await refresh(name, entry, now.getTime());
      else if (now.getTime() - entry.at >= refreshMs) void refresh(name, entry, now.getTime());
      return entry.value;
    },
  };
}
