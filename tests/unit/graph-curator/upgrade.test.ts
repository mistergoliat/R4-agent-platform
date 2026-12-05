import { describe, expect, it } from 'vitest';
import { AUTO_RULES, PRODUCT_GRAPH_KIND, RELATION_LABELS, UPGRADE_AREA, applyChanges, changeOf, curate, fingerprintOf, presentProposal, productGraphSchema, upgradeCandidates, withoutRepeats, type CatalogFact } from '@r4-graph/curator';
import type { ArtifactProposal } from '@r4/persistence-postgres';

/**
 * ADR-078 Decision 2 (N1): «Modelo superior». For each sellable graph product, the sellable product of the same deepest
 * category with the nearest higher price, at most one, no cap on the jump; proposed for a person to sign, never applied
 * by the curator itself. Made-up products and prices.
 */
const product = (n: string, price: number) => ({ n, act: true, price, kind: 'X' });
const graph = productGraphSchema.parse({
  schemaVersion: 1,
  labels: { 'nu:a': 'Se usa con', 'nu:b': 'Se usa con' },
  products: {
    P1: product('Banco básico', 100), P2: product('Banco medio', 150), P3: product('Banco medio bis', 150), P4: product('Banco tope', 9000),
    P5: product('Rack chico', 120), P6: product('Banco agotado', 130), P7: product('Banco inactivo', 140), P8: product('Banco sin precio', 1),
  },
  view: { P1: { 'nu:a': ['P5'] }, P5: { 'nu:b': ['P1'] } },
});
const sheet = (name: string, price: number | null, over: Partial<CatalogFact> = {}): CatalogFact => ({ name, active: true, sellable: true, category: 'Bancos', price, specs: {}, ...over });
const catalog = new Map<string, CatalogFact | 'not_found' | 'failed'>([
  ['P1', sheet('Banco básico | Marca', 100)],
  ['P2', sheet('Banco medio', 150)],
  ['P3', sheet('Banco medio bis', 150)],
  ['P4', sheet('Banco tope', 9000)],
  ['P5', sheet('Rack chico', 120, { category: 'Racks' })], // cheaper-than-P2 but another category
  ['P6', sheet('Banco agotado', 130, { sellable: false })],
  ['P7', sheet('Banco inactivo', 140, { active: false, sellable: false })],
  ['P8', sheet('Banco sin precio', null)],
  ['P9', sheet('Banco nuevo fuera del grafo', 110)], // not a graph product: the curator does not consider it
]);
const pairs = (g = graph) => upgradeCandidates(g, catalog).map((f) => `${f.productKey}→${f.relatedKey}`);

describe('«Modelo superior» proposal rule (ADR-078 N1)', () => {
  it('same category, nearest higher price, one per product, no cap on the jump; only sellable graph products', () => {
    // P1 → P2 (150; P3 ties at 150, the lowest key wins; P5 is cheaper but in «Racks»; P6 unsellable, P7 inactive,
    // P8 has no price, P9 is not in the graph). P2 and P3 → P4 (60× the price: no cap). P4 is the top: none.
    expect(pairs()).toEqual(['P1→P2', 'P2→P4', 'P3→P4']);
    expect(upgradeCandidates(graph, catalog)[0]).toMatchObject({ task: 'new_or_changed', rule: 'UPGRADE_CANDIDATE', evidence: { category: 'Bancos', price: 100, upgradePrice: 150 } });
  });

  it('a product alone in its category, or without a category, gets none', () => {
    const lone = new Map(catalog);
    lone.set('P1', sheet('Banco básico', 100, { category: null }));
    expect(upgradeCandidates(graph, lone).map((f) => f.productKey)).not.toContain('P1');
    expect(upgradeCandidates(graph, catalog).map((f) => f.productKey)).not.toContain('P5'); // alone in «Racks»
  });

  it('a product that already has a signed «Modelo superior» gets no other proposal', () => {
    const signed = applyChanges(graph, [{ op: 'add_relations', relations: [[UPGRADE_AREA, 'P1', 'P3']] }]);
    expect(pairs(signed)).toEqual(['P2→P4', 'P3→P4']);
  });

  it('is part of a curator run, as a change a person approves: add_relations up, never an automatic rule', () => {
    const f = curate(graph, catalog).find((x) => x.rule === 'UPGRADE_CANDIDATE' && x.productKey === 'P1')!;
    expect(fingerprintOf(f)).toBe('new_or_changed|UPGRADE_CANDIDATE|P1|P2'); // one per pair: a decision on it stands
    expect(changeOf(f).change).toEqual({ op: 'add_relations', relations: [['up', 'P1', 'P2']] });
    expect(AUTO_RULES.has('UPGRADE_CANDIDATE')).toBe(false);
  });

  it('a rejected pair is not proposed again, even from another fingerprint', () => {
    const rejected: ArtifactProposal = {
      proposalId: 'r', kind: PRODUCT_GRAPH_KIND, baseVersion: 1, source: 'graph-curator:r1', fingerprint: 'new_or_changed|UPGRADE_CANDIDATE|P1|P2', summary: 's',
      evidence: { rule: 'UPGRADE_CANDIDATE' }, change: { op: 'add_relations', relations: [['up', 'P1', 'P2']] }, state: 'rejected',
      createdAt: '2026-12-05T00:00:00Z', decidedBy: 'oidc:owner', decidedAt: '2026-12-05T00:00:00Z', decisionNote: null, appliedVersion: null,
    };
    const again = { fingerprint: 'other|P1|P2', summary: 's', evidence: {}, change: { op: 'add_relations', relations: [['up', 'P1', 'P2']] } as never };
    expect(withoutRepeats([rejected], [again]).proposals).toEqual([]);
  });

  it('signing it publishes b as the higher model of a: view[a][up:a] ∋ b, labelled «Modelo superior» / «Modelo anterior»', () => {
    const g = applyChanges(graph, [{ op: 'add_relations', relations: [['up', 'P1', 'P2']] }]);
    expect(g.view.P1).toEqual({ 'nu:a': ['P5'], 'up:a': ['P2'] });
    expect(g.view.P2).toEqual({ 'up:b': ['P1'] });
    expect([g.labels['up:a'], g.labels['up:b']]).toEqual(['Modelo superior', 'Modelo anterior']);
    expect(RELATION_LABELS).toEqual({ 'up:a': 'Modelo superior', 'up:b': 'Modelo anterior' });
    expect(graph.labels['up:a']).toBeUndefined(); // the input is not mutated
  });

  it('reads as a yes/no question for the person who signs', () => {
    expect(presentProposal(graph, { summary: 's', change: { op: 'add_relations', relations: [['up', 'P1', 'P2']] } }, new Map())).toMatchObject({
      group: 'changes', yes: 'approve', question: '¿«Banco medio» es el modelo superior de «Banco básico»?',
      products: [{ key: 'P1', name: 'Banco básico', price: 100, active: true }, { key: 'P2', name: 'Banco medio', price: 150, active: true }],
    });
  });
});
