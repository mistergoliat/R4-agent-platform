import { describe, expect, it } from 'vitest';
import { FixtureCatalog } from '@r4-adapters/domains';
import { SIGNED_UPGRADE_NOTE, catalogCapabilities, catalogProductsContextCapability, productContextOutput } from '@r4-sales/agent';
import { signedUpgradeOf, type GraphFile } from '../../../agents/sales/src/capabilities/catalog-build-step.js';

/**
 * (ADR-078 D2) The signed higher model: the store graph's relation of kind `up` ([up, a, b] = «b is the higher model of
 * a», published as view[a]['up:a'] ∋ b). A product read carries derived.signedUpgrade only when that relation exists.
 */
const GRAPH: GraphFile = {
  products: {
    'BENCH-FLAT': { n: 'Banco plano', act: true, price: 69_990, kind: 'BENCH' },
    'BENCH-FID': { n: 'Banco ajustable FID', act: true, price: 139_990, kind: 'BENCH' },
    'BAR-OLY15': { n: 'Barra técnica 15 kg', act: true, price: 109_990, kind: 'OLY_BAR' },
    'BAR-OLY20': { n: 'Barra olímpica 20 kg', act: false, price: 129_990, kind: 'OLY_BAR' },
    'RACK-HR50': { n: 'Half Rack', act: true, price: 219_990, kind: 'SQUAT_RACK' },
  },
  view: {
    'BENCH-FLAT': { 'up:a': ['BENCH-FID'] },
    'BENCH-FID': { 'up:b': ['BENCH-FLAT'] },
    // The higher model is inactive: no upgrade.
    'BAR-OLY15': { 'up:a': ['BAR-OLY20'] },
    // Another relation kind is never an upgrade.
    'RACK-HR50': { 'sub:a': ['BENCH-FID'], 'up:b': ['BENCH-FLAT'] },
  },
  labels: {},
};
const call = { signal: new AbortController().signal, execution: { taskId: 't', correlationId: 'c' } } as never;

describe('signedUpgradeOf', () => {
  it('only a signed up relation from the product, to an active product', () => {
    expect(signedUpgradeOf(GRAPH, 'BENCH-FLAT')).toBe('BENCH-FID');
    expect(signedUpgradeOf(GRAPH, 'BENCH-FID')).toBeNull();
    expect(signedUpgradeOf(GRAPH, 'BAR-OLY15')).toBeNull();
    expect(signedUpgradeOf(GRAPH, 'RACK-HR50')).toBeNull();
    expect(signedUpgradeOf(GRAPH, 'KB-16')).toBeNull();
  });
});

describe('catalog.get_product_context with the signed graph', () => {
  const upgrades = (key: string) => signedUpgradeOf(GRAPH, key);
  const read = async (key: string, options: Parameters<typeof catalogCapabilities>[1]) => {
    const [, productContext] = catalogCapabilities(new FixtureCatalog(), options);
    return productContextOutput.parse(await productContext.handler({ productKey: key }, call));
  };

  it('adds derived.signedUpgrade (the key only) when the graph has the relation; nothing otherwise', async () => {
    const withUp = await read('BENCH-FLAT', { upgrades });
    expect(withUp.status === 'found' && withUp.derived.signedUpgrade).toEqual({ productKey: 'BENCH-FID' });
    for (const key of ['BENCH-FID', 'BAR-OLY15', 'RACK-HR50']) {
      const view = await read(key, { upgrades });
      expect(view.status === 'found' && 'signedUpgrade' in view.derived, key).toBe(false);
    }
  });

  it('a profile without the signed graph never gets it, and its description does not mention it', async () => {
    const view = await read('BENCH-FLAT', {});
    expect(view.status === 'found' && 'signedUpgrade' in view.derived).toBe(false);
    expect(catalogCapabilities(new FixtureCatalog(), {})[1].definition.description).not.toContain('signedUpgrade');
    expect(catalogCapabilities(new FixtureCatalog(), { stockCount: true, upgrades })[1].definition.description.endsWith(SIGNED_UPGRADE_NOTE)).toBe(true);
    // The batch read returns the same field, so it carries the same note (only with the signed graph).
    expect(catalogProductsContextCapability(new FixtureCatalog(), { upgrades }).definition.description.endsWith(SIGNED_UPGRADE_NOTE)).toBe(true);
    expect(catalogProductsContextCapability(new FixtureCatalog(), {}).definition.description).not.toContain('signedUpgrade');
    // Same capability version with or without it.
    expect(catalogCapabilities(new FixtureCatalog(), { stockCount: true, upgrades })[1].definition.version).toBe(catalogCapabilities(new FixtureCatalog(), { stockCount: true })[1].definition.version);
  });

  it('the batch read carries it per product, exactly as the single read', async () => {
    const batch = catalogProductsContextCapability(new FixtureCatalog(), { upgrades });
    const out = (await batch.handler({ productKeys: ['BENCH-FLAT', 'BENCH-FID'] }, call)) as { products: { status: string; derived?: { signedUpgrade?: unknown } }[] };
    expect(out.products.map((p) => p.derived?.signedUpgrade ?? null)).toEqual([{ productKey: 'BENCH-FID' }, null]);
  });
});
