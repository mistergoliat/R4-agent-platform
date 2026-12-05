import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresArtifacts, type Pool } from '@r4/persistence-postgres';
import { PRODUCT_GRAPH_KIND, composeNextVersion, importSignedGraph, migrateGraph, readSignedGraph, runCuration, type ProductSheetPort } from '@r4-graph/curator';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * ADR-078 N1: a curator run proposes «Modelo superior» pairs; nothing is applied or signed by itself; a rejected pair
 * stays rejected on the next runs; an approved one enters the next version only when a person builds and signs it.
 * Made-up products and prices.
 */
let db: TestDatabase;
let pool: Pool;
let artifacts: PostgresArtifacts;

const GRAPH = {
  schemaVersion: 1,
  labels: { 'nu:a': 'Se usa con', 'nu:b': 'Se usa con' },
  products: { P1: { n: 'Banco A', act: true, price: 100, kind: 'X' }, P2: { n: 'Banco B', act: true, price: 200, kind: 'X' }, P3: { n: 'Banco C', act: true, price: 300, kind: 'X' } },
  view: { P1: { 'nu:a': ['P2', 'P3'] }, P2: { 'nu:b': ['P1'] }, P3: { 'nu:b': ['P1'] } },
};
const PRICES: Record<string, number> = { P1: 100, P2: 200, P3: 300 };
const catalog: ProductSheetPort = {
  getProductContext(key) {
    const price = PRICES[key];
    if (price === undefined) return Promise.resolve({ status: 'not_found' as const });
    return Promise.resolve({ status: 'found' as const, facts: { name: GRAPH.products[key as 'P1'].n, status: { active: true }, category: { name: 'Bancos' }, specifications: [] }, derived: { availability: { sellability: 'sellable' }, priceSummary: { finalGross: { amount: price } } } });
  },
};
const run = () => runCuration({ pool, artifacts, catalog }, { startedBy: 'oidc:owner', concurrency: 1, tailMisses: 2 });
const upgrades = async (state: 'proposed' | 'rejected' | 'approved' | 'applied') =>
  (await artifacts.proposals(PRODUCT_GRAPH_KIND, state)).filter((p) => (p.evidence as { rule?: string }).rule === 'UPGRADE_CANDIDATE').map((p) => p.fingerprint).sort();

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  artifacts = new PostgresArtifacts(pool);
  await migrateGraph(pool);
  await importSignedGraph(artifacts, { graph: GRAPH, unreviewed: [], signedBy: 'oidc:owner', note: null, correlationId: 'c' });
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('«Modelo superior» through the ADR-058 flow (ADR-078 N1)', () => {
  it('proposes one pair per product; nothing is applied or signed by the curator', async () => {
    const result = await run();
    expect(await upgrades('proposed')).toEqual(['new_or_changed|UPGRADE_CANDIDATE|P1|P2', 'new_or_changed|UPGRADE_CANDIDATE|P2|P3']);
    expect(result.automatic).toEqual({ approved: 0, version: null, applied: 0 });
    expect((await readSignedGraph(artifacts))!.version).toBe(1);
  });

  it('a rejected pair is never proposed again; an approved one is published only when a person signs it', async () => {
    const open = (await artifacts.proposals(PRODUCT_GRAPH_KIND, 'proposed')).filter((p) => (p.evidence as { rule?: string }).rule === 'UPGRADE_CANDIDATE');
    const id = (fp: string) => open.find((p) => p.fingerprint.endsWith(fp))!.proposalId;
    await artifacts.decide({ kind: PRODUCT_GRAPH_KIND, proposalIds: [id('P1|P2')], decision: 'rejected', decidedBy: 'oidc:owner', note: null, correlationId: 'r' });
    await artifacts.decide({ kind: PRODUCT_GRAPH_KIND, proposalIds: [id('P2|P3')], decision: 'approved', decidedBy: 'oidc:owner', note: null, correlationId: 'a' });

    const again = await run();
    expect(again.automatic.version).toBeNull();
    expect(await upgrades('proposed')).toEqual([]);
    expect(await upgrades('rejected')).toEqual(['new_or_changed|UPGRADE_CANDIDATE|P1|P2']);

    const built = (await composeNextVersion(artifacts, { createdBy: 'oidc:owner' }))!;
    expect((await readSignedGraph(artifacts))!.version).toBe(1); // built, not signed
    await artifacts.sign({ kind: PRODUCT_GRAPH_KIND, version: built.version, signedBy: 'oidc:owner', note: null, correlationId: 's' });
    const signed = (await readSignedGraph(artifacts))!;
    expect([signed.graph.view.P2!['up:a'], signed.graph.view.P3!['up:b'], signed.graph.labels['up:a'], signed.graph.labels['up:b']]).toEqual([['P3'], ['P2'], 'Modelo superior', 'Modelo anterior']);
    expect(await upgrades('applied')).toEqual(['new_or_changed|UPGRADE_CANDIDATE|P2|P3']);

    // The next run: P2 has its signed higher model and P1's pair stays rejected.
    await run();
    expect(await upgrades('proposed')).toEqual([]);
  });
});
