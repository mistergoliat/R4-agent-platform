import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_MAX_CHARS, LOAD_SKILL_CAPABILITY_ID } from '@r4/contracts';
import { profileLabel } from '@r4/live-ops';
import * as production from '@r4-sales/agent/production';
import {
  SALES_BRAND_PROFILES,
  SALES_FACEBOOK_PROFILE_V4,
  SALES_FACEBOOK_PROFILE_V5,
  SALES_INSTAGRAM_PROFILE_V4,
  SALES_INSTAGRAM_PROFILE_V5,
  SALES_SOCIAL_SKILLS_PROFILES,
  TRIAL_BOTS,
  loadSalesMetaAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/**
 * (ADR-088) One voice per account: Pesas Chile (one agent per network), HWM, Obelix and Promachine (one agent for both).
 * The text of each is pinned: a registered version never changes, so a changed text needs a new version (and its exam).
 */
const PINNED: Readonly<Record<string, string>> = {
  'sales-instagram@5': '0040720e4eaf',
  'sales-facebook@5': '4e5004c2d4e1',
  'brand-hwm@1': 'ccd6c1d264c7',
  'brand-obelix@1': '2ba37763f11c',
  'brand-promachine@1': '8732793a6c9e',
};
const NAMES: Readonly<Record<string, RegExp>> = { 'brand-hwm@1': /HWM/, 'brand-obelix@1': /Obelix/, 'brand-promachine@1': /Promachine/ };
const load = (label: string) => { const [agentId, version] = label.split('@') as [string, string]; return loadSalesMetaAgentDefinition(agentId, Number(version)); };
const BRANDS = Object.keys(NAMES);

describe('the voices of the accounts (ADR-088)', () => {
  it.each(Object.entries(PINNED))('%s: its text is the one examined, over the shared rules', (label, hash) => {
    const { agentId, version, instructions, ...rest } = load(label);
    expect(`${agentId}@${version}`).toBe(label);
    expect(createHash('sha256').update(instructions).digest('hex').slice(0, 12)).toBe(hash);
    expect(instructions.length).toBeLessThan(AGENT_INSTRUCTIONS_MAX_CHARS);
    // Everything but the text is sales-instagram@4's: task types, scopes, model needs, budgets.
    const { agentId: _a, version: _v, instructions: _i, displayName: _n, description: _d, ...base } = loadSalesMetaAgentDefinition('sales-instagram', 4);
    const { displayName, description, ...mine } = rest;
    expect(mine).toEqual(base);
    expect([displayName, description].every((t) => t.length > 0)).toBe(true);
    // What no voice may loosen.
    for (const rule of ['never claim or imply that you are a person', 'never ask for payment details', 'There are no discounts or special prices', 'Never invent or estimate them', 'you cannot give health guidance', 'Never use request_handoff', 'Always with blocking=false', 'never a phone number, an email, a RUT, an address or a name']) expect(instructions, rule).toContain(rule);
  });

  it('a brand speaks only as itself: never as Pesín nor as another brand, and only of its own products', () => {
    for (const label of BRANDS) {
      const { instructions } = load(label);
      expect(instructions).toMatch(NAMES[label]!);
      expect(instructions).not.toMatch(/Pesín|training buddy/);
      for (const other of BRANDS.filter((l) => l !== label)) expect(instructions, `${label} names ${other}`).not.toMatch(NAMES[other]!);
      expect(instructions).toContain('Solo recomiendas equipos de esta marca');
    }
    for (const label of ['sales-instagram@5', 'sales-facebook@5']) expect(load(label).instructions).not.toMatch(/Cuenta de marca|Solo recomiendas equipos de esta marca/);
  });

  it('only the text changes: capabilities, domains, channel and policy are @4\'s of each network', () => {
    const pairs = [[SALES_INSTAGRAM_PROFILE_V5, SALES_INSTAGRAM_PROFILE_V4], [SALES_FACEBOOK_PROFILE_V5, SALES_FACEBOOK_PROFILE_V4], ...SALES_BRAND_PROFILES.map((p) => [p, p.channel.id === 'instagram' ? SALES_INSTAGRAM_PROFILE_V4 : SALES_FACEBOOK_PROFILE_V4])] as const;
    for (const [next, base] of pairs) {
      const { profileId: _a, version: _b, description: _c, ...mine } = next;
      const { profileId: _d, version: _e, description: _f, ...v4 } = base;
      expect(mine, profileLabel(next)).toEqual(v4);
      expect(salesActionPolicyFor(next)).toBe(salesActionPolicyFor(base));
    }
    expect(SALES_BRAND_PROFILES.map((p) => [profileLabel(p), p.channel.id, salesAgentOf(p)])).toEqual(
      ['hwm', 'obelix', 'promachine'].flatMap((b) => ['instagram', 'facebook'].map((n) => [`brand-${b}-${n}@1`, n, { agentId: `brand-${b}`, version: 1 }])),
    );
  });

  it('(ADR-090) the next version of each one can use skills, and nothing else changes: same text, capabilities, policy and controls', () => {
    const labelSets = Object.entries(production).filter((e): e is [string, ReadonlySet<string>] => e[1] instanceof Set && [...e[1]].every((v) => typeof v === 'string' && v.includes('@')));
    expect(labelSets.length).toBeGreaterThan(15);
    const before = [SALES_INSTAGRAM_PROFILE_V5, SALES_FACEBOOK_PROFILE_V5, ...SALES_BRAND_PROFILES];
    expect(SALES_SOCIAL_SKILLS_PROFILES).toHaveLength(before.length);
    for (const [i, next] of SALES_SOCIAL_SKILLS_PROFILES.entries()) {
      const { version: _a, description: _b, capabilities, ...mine } = next;
      const { version: from, description: _c, capabilities: had, ...base } = before[i]!;
      expect([mine, next.version]).toEqual([base, from + 1]);
      expect(capabilities).toEqual([...had, { capabilityId: LOAD_SKILL_CAPABILITY_ID, domain: 'sales-workspace', effect: 'read' }]);
      expect(salesActionPolicyFor(next)).toBe(salesActionPolicyFor(before[i]!));
      for (const [name, labels] of labelSets) expect(labels.has(profileLabel(next)), `${name}: ${profileLabel(next)}`).toBe(labels.has(profileLabel(before[i]!)));
      const { agentId, version } = salesAgentOf(next);
      const { version: _d, capabilityScopes, skills, ...definition } = loadSalesMetaAgentDefinition(agentId, version);
      const { version: _e, capabilityScopes: hadScopes, skills: hadSkills, ...old } = loadSalesMetaAgentDefinition(agentId, version - 1);
      expect(definition).toEqual(old);
      expect([capabilityScopes, skills, hadSkills]).toEqual([[...hadScopes, 'skills.read'], [agentId], []]);
    }
    // The bots of the trial chat are the ones that can use skills.
    expect(TRIAL_BOTS.every((b) => b.profile.capabilities.some((c) => c.capabilityId === LOAD_SKILL_CAPABILITY_ID))).toBe(true);
  });
});
