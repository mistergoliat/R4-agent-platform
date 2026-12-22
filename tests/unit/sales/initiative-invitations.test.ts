import { describe, expect, it } from 'vitest';
import { INITIATIVE_GUIDE } from '../../../agents/sales/src/production/initiative.js';
import { initiativeGuide, initiativeTotals, learnPrompt, SALES_INITIATIVE_GUIDE_KIND, type InitiativeResultRow } from '../../../agents/sales/src/production/initiative-learning.js';
import { artifactReadMode, invitationProblem, invitationsPrompt, invitationsSchema, readInvitations, SALES_INVITATIONS_KIND, startInvitationsPublisher, type ArtifactReader } from '../../../agents/sales/src/production/invitations.js';

/** ADR-086 parts 4 and 5: what a model wrote never reaches the store or the agent without the checks and a signature. */
const registry = (kind: string, versions: { version: number; signed: boolean; content: unknown }[]): ArtifactReader => ({
  current: (k) => Promise.resolve(k === kind ? [...versions].reverse().find((v) => v.signed) ?? null : null),
  versions: (k) => Promise.resolve(k === kind ? [...versions].reverse() : []),
  version: (k, n) => Promise.resolve(k === kind ? versions.find((v) => v.version === n) ?? null : null),
});
const products = [{ key: 'P1', name: 'Cinturón de cuero', kind: 'cinturon' }, { key: 'P2', name: 'Rack', kind: null }];

describe('product invitations', () => {
  it('only a short clean question passes', () => {
    expect(invitationProblem('¿No sabes qué talla de cinturón te queda?')).toBeNull();
    expect(invitationProblem('Hola, ¿te ayudo a ver si este rack cabe en tu espacio?')).toBeNull();
    expect(invitationProblem('Te ayudo con la talla')).toBe('not_a_question');
    expect(invitationProblem('¿Sí?')).toBe('too_short');
    expect(invitationProblem(`¿${'a'.repeat(90)}?`)).toBe('too_long');
    expect(invitationProblem('¿Lo vemos en <b>chat</b>?')).toBe('markup');
    expect(invitationProblem('¿Lo quieres con 20% de descuento?')).not.toBeNull();
    expect(invitationProblem('¿Lo llevas por $19.990 hoy mismo?')).not.toBeNull();
  });
  it('a stored set holds usable invitations only: the edge refuses a whole list for one bad text', () => {
    const ok = (text: string) => invitationsSchema.safeParse({ schemaVersion: 1, items: { P1: text } }).success;
    expect([ok('¿Qué talla te queda?'), ok(' ¿Qué talla te queda? '), ok('¿Qué talla te\u0007 queda?'), ok('Compra ahora mismo'), ok('¿Está a $19.990 todavía?')]).toEqual([true, false, false, false, false]);
  });
  it('an answer counts only for the products asked, once each', () => {
    const r = readInvitations({ items: [{ key: 'P1', text: ' ¿Qué  talla te queda? ' }, { key: 'P1', text: '¿Otra talla más grande?' }, { key: 'P9', text: '¿Un producto ajeno acá?' }, { key: 'P2', text: 'mal' }] }, products);
    expect(r).toEqual({ items: { P1: '¿Qué talla te queda?' }, refused: { unknown_product: 2, too_short: 1 } });
    expect(readInvitations('no es JSON', products)).toEqual({ items: {}, refused: { unreadable_answer: 2 } });
    expect(invitationsPrompt(products)).toContain('Cinturón de cuero');
  });
  it('the edge gets the signed set, again only when it changes or an hour passed, and a failure is retried', async () => {
    const versions = [{ version: 1, signed: true, content: { schemaVersion: 1, items: { P1: '¿Qué talla te queda?' } } }, { version: 2, signed: false, content: { schemaVersion: 1, items: { P2: '¿Cabe en tu espacio?' } } }];
    let at = 0;
    let up = false;
    const sent: unknown[] = [];
    const log: string[] = [];
    const make = (mode: 'signed' | 'latest') => startInvitationsPublisher({
      artifacts: registry(SALES_INVITATIONS_KIND, versions), mode, accountRef: 'tienda', log: (e) => log.push(e), now: () => new Date(at),
      adapter: { publishInvitations: (set) => (sent.push(set), Promise.resolve(up)) },
    });
    const p = make('signed');
    p.stop();
    await new Promise((r) => setTimeout(r, 0));
    up = true;
    await p.tick();
    await p.tick();
    expect(sent).toEqual([1, 2].map(() => ({ accountRef: 'tienda', version: 1, items: [{ productId: 1, text: '¿Qué talla te queda?' }] })));
    expect(log).toEqual(['web.invitations.publish_failed', 'web.invitations.published']);
    at = 60 * 60_000;
    await p.tick();
    expect(sent).toHaveLength(3);
    make('latest').stop();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.at(-1)).toMatchObject({ version: 2 });
  });
  it('the read mode is off unless it is named', () => {
    expect([artifactReadMode({}, 'X'), artifactReadMode({ X: 'signed' }, 'X'), artifactReadMode({ X: 'LATEST' }, 'X')]).toEqual(['off', 'signed', 'latest']);
    expect(() => artifactReadMode({ X: 'on' }, 'X')).toThrow(/off, signed or latest/);
  });
});

describe('the initiative guide and its results', () => {
  const guide = 'Escribe solo si puedes responder algo que la persona dejó pendiente.';
  it('an unsigned guide changes nothing; a signed one is used; a broken read keeps the last good one', async () => {
    const versions = [{ version: 1, signed: false, content: { schemaVersion: 1, guide } }];
    const base = registry(SALES_INITIATIVE_GUIDE_KIND, versions);
    let broken = false;
    const artifacts: ArtifactReader = { ...base, current: (k) => (broken ? Promise.reject(new Error('down')) : base.current(k)) };
    let at = 0;
    const read = initiativeGuide(artifacts, 'signed', () => at);
    expect(await read()).toBe(INITIATIVE_GUIDE);
    versions[0]!.signed = true;
    expect(await read()).toBe(INITIATIVE_GUIDE);
    at += 6 * 60_000;
    expect(await read()).toBe(guide);
    broken = true;
    at += 6 * 60_000;
    expect(await read()).toBe(guide);
    expect(await initiativeGuide(base, 'off')()).toBe(INITIATIVE_GUIDE);
  });
  it('totals are per group and the model never sees an email or a phone', () => {
    const row = (o: Partial<InitiativeResultRow>): InitiativeResultRow => ({ group: 'contactado', kind: 'vuelta', replied: false, quoted: false, optedOut: false, rule: 'allowed', text: 'Hola', ...o });
    const rows = [row({ replied: true, quoted: true, text: 'Te escribo a ana@correo.cl o al +56 9 1234 5678' }), row({ optedOut: true }), row({ group: 'control', replied: true, text: 'no se muestra' })];
    expect(initiativeTotals(rows)).toEqual({ contactado: { conversations: 2, replied: 1, quoted: 1, optedOut: 1 }, control: { conversations: 1, replied: 1, quoted: 0, optedOut: 0 } });
    const prompt = learnPrompt(guide, rows);
    expect(prompt).toContain('[correo] o al [número]');
    expect(prompt).not.toMatch(/ana@|1234|no se muestra/);
  });
});
