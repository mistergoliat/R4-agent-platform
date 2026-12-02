import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresKnowledge, type Pool } from '@r4/persistence-postgres';
import { SalesStoreKnowledgeContextSource } from '@r4-sales/agent';
import type { ContextSourceRequest } from '@r4/context-compiler';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * ADR-076: what a Sales knowledge profile reads from the ADR-052 knowledge base — only the signed entries (proposed,
 * verified and retired never), by topic; expiry is applied by the reader at compile time (America/Santiago).
 */
let db: TestDatabase;
let pool: Pool;
let knowledge: PostgresKnowledge;
const curator = { humanRef: 'curator', scopes: ['knowledge.curate', 'knowledge.sign'] };

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  knowledge = new PostgresKnowledge(pool);
});
afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

async function entry(topic: string, to: 'proposed' | 'verified' | 'signed' | 'retired', expiresAt: string | null = null): Promise<string> {
  const { entryId } = await knowledge.propose({ topic, statement: `Dato de prueba: ${topic}.`, source: 'fixture', sourceRef: null, expiresAt }, 'curator', 'it');
  const path = { proposed: [], verified: ['verified'], signed: ['verified', 'signed'], retired: ['verified', 'signed', 'retired'] }[to] as ('verified' | 'signed' | 'retired')[];
  for (const step of path) await knowledge.transition(entryId, step, 'fixture', curator, 'it');
  return entryId;
}

describe('ADR-076 signed store knowledge read', () => {
  it('signed() returns only signed entries, by topic; the source then drops the expired one', async () => {
    await entry('Zeta firmada', 'signed');
    await entry('Propuesta', 'proposed');
    await entry('Verificada', 'verified');
    await entry('Retirada', 'retired');
    await entry('Alfa firmada', 'signed');
    await entry('Vencida firmada', 'signed', '2026-12-01');
    const signed = await knowledge.signed();
    expect(signed.map((e) => [e.topic, e.state, e.expiresAt])).toEqual([['Alfa firmada', 'signed', null], ['Vencida firmada', 'signed', '2026-12-01'], ['Zeta firmada', 'signed', null]]);

    const source = new SalesStoreKnowledgeContextSource(() => knowledge.signed(), { info: () => undefined, warn: () => undefined });
    const [item] = await source.load({ now: new Date('2026-12-02T15:00:00.000Z'), execution: { task: { taskId: '0190e7a0-0000-7000-8000-000000000001', taskType: 'sales.conversation', createdAt: '2026-12-02T14:00:00.000Z' } } } as unknown as ContextSourceRequest);
    expect((item!.content as { entries: { topic: string }[] }).entries.map((e) => e.topic)).toEqual(['Alfa firmada', 'Zeta firmada']);
  });
});
