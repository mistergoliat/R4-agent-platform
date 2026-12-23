import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAgentDefinitionsFromDirectory } from '@r4/agent-registry';
import { AGENT_DECISION_JSON_SCHEMA, PROTOCOL_INSTRUCTIONS, agentDecisionJsonSchemaFor, protocolInstructionsFor } from '@r4/agent-kernel';
import { NO_DECISION_FEATURES, agentDecisionSchemaFor, baseAgentDecisionSchema, decisionFeaturesOf } from '@r4/contracts';

/**
 * ADR-079 F1 — the decision-protocol extensions live in Core, OFF for every
 * agent whose definition does not declare them. F2 enables them for one Sales
 * web definition only (sales-web v31); F3 (the WhatsApp lane) is a separate
 * phase. Every other shipped agent keeps the base protocol, byte for byte.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (/\.(ts|json)$/.test(name)) out.push(path);
  }
  return out;
}

describe('ADR-079 F1: extensions are off unless a definition declares them', () => {
  it('only the sales-web v31 definition declares replyFirst (F2, web); F3 is a separate phase', () => {
    const declaring = files(join(ROOT, 'agents')).filter((f) => f.endsWith('.json') && /"replyFirst"/.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f).split(sep).join('/'));
    expect(declaring).toEqual(['agents/sales/candidates/sales-web.v31.candidate.json', 'agents/sales/candidates/sales-web.v32.candidate.json', 'agents/sales/candidates/sales-web.v33.candidate.json', 'agents/sales/candidates/sales-web.v34.candidate.json', 'agents/sales/candidates/sales-web.v35.candidate.json', 'agents/sales/candidates/sales-web.v36.candidate.json', 'agents/sales/candidates/sales-web.v38.candidate.json', 'agents/sales/candidates/sales-web.v40.candidate.json', 'agents/sales/candidates/sales-web.v41.candidate.json', 'agents/sales/candidates/sales-web.v42.candidate.json', 'agents/sales/candidates/sales-web.v44.candidate.json', 'agents/sales/candidates/sales-web.v45.candidate.json', 'agents/sales/candidates/sales-web.v46.candidate.json', 'agents/sales/candidates/sales-web.v47.candidate.json', 'agents/sales/candidates/sales-web.v48.candidate.json', 'agents/sales/candidates/sales-web.v49.candidate.json', 'agents/sales/candidates/sales-web.v50.candidate.json', 'agents/sales/candidates/sales-web.v51.candidate.json', 'agents/sales/candidates/sales-web.v52.candidate.json']);
  });

  it('every shipped agent definition renders the base protocol and schema', async () => {
    const loaded = await loadAgentDefinitionsFromDirectory(join(ROOT, 'agents'));
    expect(loaded.length).toBeGreaterThan(0);
    for (const { definition } of loaded) {
      expect(definition.replyFirst).toBeUndefined();
      expect(protocolInstructionsFor(definition.replyFirst)).toBe(PROTOCOL_INSTRUCTIONS);
      expect(agentDecisionJsonSchemaFor(decisionFeaturesOf(definition.replyFirst))).toBe(AGENT_DECISION_JSON_SCHEMA);
    }
  });

  it('without features the parser schema IS the base schema (strict: unknown keys stay invalid)', () => {
    expect(agentDecisionSchemaFor(NO_DECISION_FEATURES)).toBe(baseAgentDecisionSchema);
    expect(baseAgentDecisionSchema.safeParse({ type: 'respond', content: 'x', then: [] }).success).toBe(false);
    expect(baseAgentDecisionSchema.safeParse({ type: 'respond', content: 'x' }).success).toBe(true);
  });

  it('with every feature the schema stays strict: an unknown key is still a violation', () => {
    const all = agentDecisionSchemaFor({ then: true, replyOnSuccess: true, actions: true, replyWith: true });
    expect(all.safeParse({ type: 'respond', content: 'x', then: [{ capabilityId: 'a.b', arguments: {} }] }).success).toBe(true);
    expect(all.safeParse({ type: 'respond', content: 'x', reasoning: 'no' }).success).toBe(false);
    expect(all.safeParse({ type: 'respond', content: 'x', then: [{ capabilityId: 'a.b', arguments: {}, executionKey: 'k' }] }).success).toBe(false);
  });

  it('the kernel still closes the turn itself after a response (and only performs owed platform steps before)', () => {
    const kernel = readFileSync(join(ROOT, 'packages/agent-kernel/src/kernel.ts'), 'utf8');
    expect(kernel).toMatch(/if \(turnResponse\) return this\.#endTurn\(/);
    expect(kernel).toMatch(/if \(platformStep\) \{\s*const performed = await this\.#performPlatformStep\(/);
  });
});
