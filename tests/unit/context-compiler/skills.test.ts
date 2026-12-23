import { describe, expect, it, vi } from 'vitest';
import { cachedSkillSets, loadedSkills, SKILL_SET_REFRESH_MS } from '@r4/context-compiler';
import { AGENT_INSTRUCTIONS_MAX_CHARS, LOAD_SKILL_CAPABILITY_ID, SHARED_SKILL_KIND_PREFIX, sharedSkillIdSchema, sharedSkillSchema, skillInstructions, skillSetSchema, type Observation, type SkillSet } from '@r4/contracts';

/** (ADR-085) Skill sets: what every call carries, what loads only when needed, and how a signed version comes into force. */
const set = (extra: object[] = []): SkillSet => skillSetSchema.parse({
  schemaVersion: 1,
  skills: [
    { id: 'base', title: 'Base', load: 'always', text: 'You are the agent.\n\nRules\n- One.' },
    { id: 'quotes', title: 'Quotes', load: 'on_demand', when: 'They ask for a quote.', words: ['cotiz', 'orden de compra'], capabilities: ['quote.preview'], text: 'Quotes\n- Two.' },
    { id: 'claims', title: 'Claims', load: 'on_demand', when: 'Something they bought failed.', words: ['dañado', 'no llega', 'r4 valoracion mal'], text: 'Claims\n- Three.' },
    ...extra,
  ],
});
const used = (capabilityId: string, payload: unknown = null) => ({ source: { kind: 'capability', capabilityId }, payload }) as Pick<Observation, 'source' | 'payload'>;
const loaded = (texts: string[], observations: Pick<Observation, 'source' | 'payload'>[] = [], from = set()) => loadedSkills(from, { texts, observations }).map((s) => s.id);

describe('skill sets', () => {
  it('the instructions of every call are the always skills in order, closed by the index of the others', () => {
    const text = skillInstructions(set());
    expect(text.startsWith('You are the agent.\n\nRules\n- One.\n\nSkills\n- ')).toBe(true);
    expect(text).toContain(LOAD_SKILL_CAPABILITY_ID);
    expect(text.endsWith('\n- quotes: They ask for a quote.\n- claims: Something they bought failed.')).toBe(true);
    expect(text).not.toContain('Two.');
    // Without on_demand skills there is no index: the text is exactly the skills'.
    expect(skillInstructions({ skills: [{ id: 'a', load: 'always', when: '', text: 'A' }, { id: 'b', load: 'always', when: '', text: 'B' }] })).toBe('A\n\nB');
  });

  it.each([
    ['nothing', ['hola, ¿tienen bancos?'], []],
    ['a word at its beginning, whatever its case and accents', ['Me haces una COTIZACIÓN?'], ['quotes']],
    ['a phrase across punctuation', ['tengo una orden, de compra'], ['quotes']],
    ['never the middle of a word', ['precotizado'], []],
    ['ñ as people type it', ['llegó danado'], ['claims']],
    ['a platform marker', ['[r4:valoracion-mal] El cliente valoró'], ['claims']],
    ['several, in the order of the set', ['no llega', 'cotízame otra'], ['quotes', 'claims']],
  ])('loads by what the participant wrote: %s', (_name, texts, expected) => expect(loaded(texts)).toEqual(expected));

  it('loads what the agent used or asked for, and nothing it does not have', () => {
    expect(loaded([], [used('quote.preview')])).toEqual(['quotes']);
    expect(loaded([], [used(LOAD_SKILL_CAPABILITY_ID, { skill: 'claims', loaded: true })])).toEqual(['claims']);
    // Any other read, and asking for a skill that does not exist (a failed read has no payload).
    expect(loaded([], [used('catalog.search', { skill: 'claims' }), used(LOAD_SKILL_CAPABILITY_ID)])).toEqual([]);
  });

  it.each([
    ['repeated ids', [{ id: 'base', title: 'x', load: 'always', text: 'x' }], /unique/],
    ['an on_demand skill without its when', [{ id: 'x', title: 'x', load: 'on_demand', text: 'x' }], /when it is needed/],
    ['loading rules on an always skill', [{ id: 'x', title: 'x', load: 'always', words: ['hola'], text: 'x' }], /no loading rules/],
    ['blank space around the text', [{ id: 'x', title: 'x', load: 'always', text: 'x\n' }], /blank space/],
    ['more text in every call than an agent may have', Array.from({ length: 6 }, (_, i) => ({ id: `x${String(i)}`, title: 'x', load: 'always', text: 'x'.repeat(9_900) })), new RegExp(String(AGENT_INSTRUCTIONS_MAX_CHARS))],
  ])('refuses %s', (_name, extra, message) => expect(() => set(extra)).toThrow(message));

  it('(ADR-090) a shared skill is always on demand, says when it is needed and names its agents once', () => {
    const shared = { schemaVersion: 1, title: 'Sizes', when: 'They ask for a size.', text: 'Sizes\n- Ask for the measure.', agents: ['one', 'two'] };
    expect(sharedSkillSchema.parse(shared)).toEqual({ ...shared, words: [], capabilities: [] });
    for (const wrong of [{ when: ' ' }, { agents: ['one', 'one'] }, { load: 'always' }, { text: 'x\n' }, { words: ['ab'] }]) expect(sharedSkillSchema.safeParse({ ...shared, ...wrong }).success, JSON.stringify(wrong)).toBe(false);
    // The kind of an Artifact holds 64 characters.
    expect((SHARED_SKILL_KIND_PREFIX + sharedSkillIdSchema.parse('a'.repeat(50))).length).toBeLessThanOrEqual(64);
    expect(sharedSkillIdSchema.safeParse('a'.repeat(51)).success).toBe(false);
  });

  it('reads once, refreshes in the background and keeps the last good set', async () => {
    const at = (ms: number) => new Date(Date.UTC(2026, 11, 22) + ms);
    const warn = vi.fn();
    let answer: () => Promise<{ version: number; content: unknown } | null> = () => Promise.reject(new Error('down'));
    const read = vi.fn(() => answer());
    const sets = cachedSkillSets(read, { info: () => undefined, warn });
    // No set yet and the read fails: none is in force, and the next call tries again.
    expect(await sets.current('a', at(0))).toBeNull();
    answer = () => Promise.resolve({ version: 1, content: set() });
    expect((await sets.current('a', at(1)))?.version).toBe(1);
    answer = () => Promise.resolve({ version: 2, content: set() });
    expect((await sets.current('a', at(SKILL_SET_REFRESH_MS)))?.version).toBe(1);
    expect(read).toHaveBeenCalledTimes(2);
    // The refresh is asked for in the background: this call still answers with version 1, the next one with version 2.
    expect((await sets.current('a', at(SKILL_SET_REFRESH_MS + 1)))?.version).toBe(1);
    await vi.waitFor(async () => expect((await sets.current('a', at(SKILL_SET_REFRESH_MS + 2)))?.version).toBe(2));
    // An invalid version never replaces the one in use.
    answer = () => Promise.resolve({ version: 3, content: { schemaVersion: 1, skills: [] } });
    await sets.current('a', at(3 * SKILL_SET_REFRESH_MS));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect((await sets.current('a', at(3 * SKILL_SET_REFRESH_MS + 1)))?.version).toBe(2);
  });
});
