import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_MAX_CHARS, LOAD_SKILL_CAPABILITY_ID, consultationDecisionSchema, skillInstructions } from '@r4/contracts';
import { loadedSkills } from '@r4/context-compiler';
import { profileFingerprint, profileLabel } from '@r4/live-ops';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import * as production from '@r4-sales/agent/production';
import {
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V51,
  SALES_WEB_PROFILE_V52,
  loadSalesWebAgentDefinition,
  loadSalesWebSkills,
  readSkillFile,
  salesActionPolicyFor,
  salesAgentOf,
  skillChanges,
  withSkills,
} from '@r4-sales/agent/production';

/** (ADR-085 + ADR-087) sales-web@52 = sales-web@51 whose rules are skills; the store's block travels as one more skill. */
const file = (name: string) => readSkillFile(JSON.parse(readFileSync(new URL(`../../agents/sales/skills/${name}.skills.json`, import.meta.url), 'utf8')));
const base = loadSalesWebSkills();
const set = withSkills(withSkills(base, file('sales-web-asesoria')), file('sales-web-v52'));
const skill = (id: string) => set.skills.find((s) => s.id === id)!;
const lines = (text: string) => text.split('\n').filter((l) => l !== '');
const load = (text: string) => loadedSkills(set, { texts: [text], observations: [] }).map((s) => s.id);

describe('sales-web@52: sales-web@51 whose rules are skills', () => {
  it('the profile of @51 plus skills.load, in every label-keyed control of @51; not a canary profile', () => {
    const { version: _a, description: _b, capabilities: next, ...rest } = SALES_WEB_PROFILE_V52;
    const { version: _c, description: _d, capabilities: prev, ...before } = SALES_WEB_PROFILE_V51;
    expect(rest).toEqual(before);
    expect(next).toEqual([...prev, { capabilityId: LOAD_SKILL_CAPABILITY_ID, domain: 'sales-workspace', effect: 'read' }]);
    expect(profileFingerprint(SALES_WEB_PROFILE_V52)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V51));
    expect(salesAgentOf(SALES_WEB_PROFILE_V52)).toEqual({ agentId: 'sales-web', version: 52 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V52)).toBe(salesActionPolicyFor(SALES_WEB_PROFILE_V51));
    const labelSets = Object.entries(production).filter((e): e is [string, ReadonlySet<string>] => e[1] instanceof Set && [...e[1]].every((v) => typeof v === 'string' && v.includes('@')));
    expect(labelSets.length).toBeGreaterThan(15);
    for (const [name, labels] of labelSets) expect(labels.has('sales-web@52'), name).toBe(labels.has('sales-web@51'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@52');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@52');
  });

  it('definition v52 = v51 plus the name of its set and the scope: without a set in force it runs as @51', () => {
    const { version: _va, description: _da, capabilityScopes: sa, skills: ka, ...ra } = loadSalesWebAgentDefinition(51);
    const { version: _vb, description: _db, capabilityScopes: sb, skills: kb, ...rb } = loadSalesWebAgentDefinition(52);
    expect(rb).toEqual(ra);
    expect(sb).toEqual([...sa, 'skills.read']);
    expect([ka, kb]).toEqual([[], ['sales-web']]);
  });
});

describe('its skill set (the first set + sales-web-asesoria + sales-web-v52)', () => {
  it('adds the store and changes only two skills; every call still fits', () => {
    expect(skillChanges(withSkills(base, file('sales-web-asesoria')), set)).toEqual({ added: ['tienda-fisica'], removed: [], changed: ['consultas', 'precios-especiales'] });
    expect(skillInstructions(set).length).toBeLessThan(33_000);
    expect(skillInstructions(set).length).toBeLessThan(AGENT_INSTRUCTIONS_MAX_CHARS);
  });

  it('the store skill is the block of @51, line by line, in every call', () => {
    const instructions = loadSalesWebAgentDefinition(51).instructions;
    const at = instructions.indexOf('Physical store\n');
    expect(skill('tienda-fisica').load).toBe('always');
    expect(lines(skill('tienda-fisica').text)).toEqual(lines(instructions.slice(at, instructions.indexOf('Capabilities\n'))));
  });

  it('says the length of a consultation option that the platform enforces', () => {
    const options = (length: number) => consultationDecisionSchema.safeParse({ type: 'request_consultation', question: '¿Tiene estacionamiento?', contextRefs: [], options: ['a'.repeat(length), 'No'] }).success;
    const said = Number(/short answers of at most (\d+) characters/.exec(skill('consultas').text)![1]);
    expect([options(said), options(said + 1)]).toEqual([true, false]);
  });

  it('big buyers are asked once how to reach them; every line of the previous rule stays', () => {
    const before = lines(base.skills.find((s) => s.id === 'precios-especiales')!.text);
    const after = lines(skill('precios-especiales').text);
    expect(before.filter((l) => !after.includes(l))).toEqual([]);
    const added = after.filter((l) => !before.includes(l)).join('\n');
    expect(added).toContain('¿A qué teléfono o correo te contactan?');
    expect(added).toContain('Ask once');
    expect(added).toContain('channel.notice_address.set');
    expect(added).toContain('never put them in any record');
    expect(load('somos distribuidores')).toEqual(['precios-especiales']);
  });
});
