import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@r4/contracts';
import { BRIDGE_CODE_ALPHABET, bridgeCodeHash } from '@r4/live-ops';
import { SALES_BRIDGE_CODE_PATTERN } from '@r4-sales/agent/production';

/** (ADR-053 F2) The bridge code the store module writes in the prefilled WhatsApp text: «Código: 4F7K». */
describe('bridge code in a contact text', () => {
  it('finds the code in the module wording, any case, with or without accent and colon; hashes it upper-case', () => {
    const h = sha256Hex('4F7K');
    expect(bridgeCodeHash('Hola, vengo del chat de la tienda. Código: 4F7K\nEstoy viendo: Rack', SALES_BRIDGE_CODE_PATTERN)).toBe(h);
    expect(bridgeCodeHash('codigo 4f7k', SALES_BRIDGE_CODE_PATTERN)).toBe(h);
    expect(bridgeCodeHash('CÓDIGO:4F7K.', SALES_BRIDGE_CODE_PATTERN)).toBe(h);
  });

  it('ignores anything that is not exactly 4 characters of the alphabet (no 0, O, 1, I)', () => {
    for (const text of ['Código: 4F7', 'Código: 4F7KZ', 'Código: 4F0K', 'Código: 4FOK', 'Código: 4F1K', 'Código: 4FIK', 'mi código postal es 8320000', 'hola']) {
      expect(bridgeCodeHash(text, SALES_BRIDGE_CODE_PATTERN), text).toBeNull();
    }
    expect(BRIDGE_CODE_ALPHABET).toHaveLength(32);
    expect(BRIDGE_CODE_ALPHABET).not.toMatch(/[01IO]/);
  });

  it('a global pattern does not carry state between texts', () => {
    const global = new RegExp(SALES_BRIDGE_CODE_PATTERN.source, 'gi');
    expect(bridgeCodeHash('Código: 4F7K', global)).toBe(bridgeCodeHash('Código: 4F7K', global));
  });
});
