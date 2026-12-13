import { describe, expect, it } from 'vitest';
import { createProfileOf } from '@r4/api';
import { peopleByPair, type SeenContact } from '@r4/persistence-postgres';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('people across channels (ADR-053, owner 2026-12-11)', () => {
  it('joins contacts by link or by the same profile ref, each person once; byLink wins when both join', () => {
    // 0 web ─link─ 1 whatsapp ; 2 web ~ref A~ 1 (same person again: no double count)
    // 3 web ~ref B~ 4 whatsapp (profile only) ; 5 web ─link─ 6 web (same channel: not across)
    // 7 whatsapp ~ref C~ alone ; 8 instagram ─link─ 4 (that person spans three channels)
    const channels = ['web', 'whatsapp', 'web', 'web', 'whatsapp', 'web', 'web', 'whatsapp', 'instagram'];
    const links = [[0, 1], [5, 6], [8, 4]] as const;
    const refs = [null, 'A', 'A', 'B', 'B', null, null, 'C', null];
    expect(peopleByPair(channels, links, refs)).toEqual([
      { channels: ['instagram', 'web'], people: 1, byLink: 0, byProfile: 1 },
      { channels: ['instagram', 'whatsapp'], people: 1, byLink: 1, byProfile: 0 },
      { channels: ['web', 'whatsapp'], people: 2, byLink: 1, byProfile: 1 },
    ]);
    expect(peopleByPair(channels, links, refs.map(() => null))).toEqual([
      { channels: ['instagram', 'whatsapp'], people: 1, byLink: 1, byProfile: 0 },
      { channels: ['web', 'whatsapp'], people: 1, byLink: 1, byProfile: 0 },
    ]);
    expect(peopleByPair([], [], [])).toEqual([]);
  });
});

describe('profile of each contact by Customer Profile', () => {
  const contacts: SeenContact[] = [
    { channel: 'whatsapp', recipientRef: '56933330001', noticeAddress: null },
    { channel: 'web', recipientRef: 'v'.repeat(64), noticeAddress: 'ana@example.invalid' },
    { channel: 'web', recipientRef: 'w'.repeat(64), noticeAddress: 'ana@example.invalid' }, // the same key: asked once
    { channel: 'web', recipientRef: 'x'.repeat(64), noticeAddress: null }, // no key
    { channel: 'whatsapp', recipientRef: null, noticeAddress: null }, // redacted
    { channel: 'instagram', recipientRef: '1234', noticeAddress: null }, // not a phone
  ];

  it('asks each distinct key once (phone for WhatsApp, the notice email for web) and maps refs back', async () => {
    const asked: string[] = [];
    const profileOf = createProfileOf({ url: 'http://cp.test/', token: 'cp-token-0123456789abcdef', fetch: ((url: string) => {
      asked.push(url);
      return Promise.resolve(json({ status: 'found', customerRef: 'uc_1', matchedBy: url.includes('phone=') ? 'phone' : 'email' }));
    }) as typeof fetch });
    expect(await profileOf(contacts)).toEqual({ refs: ['uc_1', 'uc_1', 'uc_1', null, null, null], status: 'ok' });
    expect(asked.sort()).toEqual(['http://cp.test/v1/unified-customers/resolve?email=ana%40example.invalid', 'http://cp.test/v1/unified-customers/resolve?phone=56933330001']);
    expect(await profileOf([contacts[3]!])).toEqual({ refs: [null], status: 'ok' }); // nothing to ask
  });

  it('not found is an answer; a failure, a refusal or the time budget leave it partial or unavailable, never an error', async () => {
    const answer = (byKey: (url: string) => Promise<Response>) => createProfileOf({ url: 'http://cp.test', token: 'cp-token-0123456789abcdef', budgetMs: 200, fetch: byKey as typeof fetch });
    const notFound = answer(() => Promise.resolve(json({ status: 'not_found' })));
    expect(await notFound(contacts)).toEqual({ refs: [null, null, null, null, null, null], status: 'ok' });
    const half = answer((url) => Promise.resolve(url.includes('phone=') ? json({ status: 'found', customerRef: 'uc_1' }) : new Response('{}', { status: 503 })));
    expect(await half(contacts)).toEqual({ refs: ['uc_1', null, null, null, null, null], status: 'partial' });
    const down = answer(() => Promise.reject(new Error('ECONNREFUSED')));
    expect((await down(contacts)).status).toBe('unavailable');
    const hung = answer((_url) => new Promise<Response>(() => undefined));
    const started = Date.now();
    expect((await hung(contacts)).status).toBe('unavailable');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a hung call ends at the budget too (the signal aborts it)', async () => {
    const profileOf = createProfileOf({ url: 'http://cp.test', token: 'cp-token-0123456789abcdef', budgetMs: 100, fetch: ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch });
    expect(await profileOf(contacts)).toEqual({ refs: [null, null, null, null, null, null], status: 'unavailable' });
  });
});
