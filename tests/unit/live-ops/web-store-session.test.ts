import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WebInboundAdapter, describeWebChannelConfig, loadWebChannelConfig, signStoreSessionClaim, verifyStoreSessionClaim } from '@r4-adapters/web';

/** (ADR-084 D1/D2) The store's signed session proof: verified by the web adapter, dropped without effect unless valid. */
const SECRET = 's'.repeat(40);
const KEY = 'k'.repeat(48);
const SHOP = 'shop-prod';
const CONV = 'session-0001';
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const IAT = NOW / 1000 - 30;
const base = { R4_WEB_ACCOUNT_REF: 'shop-qa', R4_WEB_SHARED_SECRET: SECRET, R4_WEB_EDGE_URL: 'http://127.0.0.1:8094' };
const expected = { key: KEY, shop: SHOP, conversationRef: CONV };
const payload = (over: Record<string, unknown> = {}) => ({ v: 1, shop: SHOP, sub: '4711', hint: 'an***@example.com', conv: CONV, iat: IAT, ...over });
const claim = (over: Record<string, unknown> = {}, key = KEY) => signStoreSessionClaim(key, payload(over));
const verify = (c: unknown, now = NOW) => verifyStoreSessionClaim(c, expected, now);

describe('store session claim (ADR-084 D1)', () => {
  it('a valid claim gives the account of that shop, until iat + 10 min', () => {
    expect(verify(claim())).toEqual({
      ok: true, issuedAt: '2026-12-11T14:59:30.000Z',
      account: { issuer: 'store:shop-prod', ref: '4711', hint: 'an***@example.com', until: '2026-12-11T15:09:30.000Z' },
    });
    // An `exp` key is accepted only when it is exactly iat + 600.
    expect(verify(claim({ exp: IAT + 600 })).ok).toBe(true);
    expect(verify(claim({ exp: IAT + 6000 }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('follows the wire format: s1.<b64url payload>.<b64url HMAC-SHA256 over the domain-separated payload>', () => {
    const body = Buffer.from(JSON.stringify(payload())).toString('base64url');
    const mac = createHmac('sha256', KEY).update(`r4-store-session|s1|${body}`).digest('base64url');
    expect(verify(`s1.${body}.${mac}`).ok).toBe(true);
  });

  it('sub null (with hint null) is a valid proof that there is no session: the account is cleared', () => {
    expect(verify(claim({ sub: null, hint: null }))).toEqual({ ok: true, issuedAt: '2026-12-11T14:59:30.000Z', account: null });
  });

  it('a forged signature, another key, or a payload changed after signing is dropped', () => {
    expect(verify(claim({}, 'x'.repeat(48)))).toEqual({ ok: false, reason: 'invalid_signature' });
    const [, body, mac] = claim().split('.');
    const other = Buffer.from(JSON.stringify(payload({ sub: '1' }))).toString('base64url');
    expect(verify(`s1.${other}.${mac!}`)).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(verify(`s1.${body!}.${mac!.slice(0, -1)}`)).toEqual({ ok: false, reason: 'invalid_signature' });
    // The web edge's own secret never signs a store session.
    expect(verify(claim({}, SECRET))).toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('expired (60 s of skew allowed) or issued in the future (more than 60 s) is dropped', () => {
    const at = (iat: number) => verify(claim({ iat }));
    expect(at(NOW / 1000 - 600 - 59).ok).toBe(true);
    expect(at(NOW / 1000 - 600 - 60)).toEqual({ ok: false, reason: 'expired' });
    expect(at(NOW / 1000 + 60).ok).toBe(true);
    expect(at(NOW / 1000 + 61)).toEqual({ ok: false, reason: 'issued_in_future' });
  });

  it('another shop or another conversation is dropped', () => {
    expect(verify(claim({ shop: 'shop-qa' }))).toEqual({ ok: false, reason: 'other_shop' });
    expect(verify(claim({ conv: 'session-0002' }))).toEqual({ ok: false, reason: 'other_conversation' });
  });

  it('malformed or over-long claims are dropped before anything else is read', () => {
    for (const bad of [null, 42, '', 's2.a.b', 's1.a', 's1.a.b.c', 's1.a b.c', `${claim()}=`]) expect(verify(bad), String(bad)).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(claim({ hint: 'x'.repeat(1100) }))).toEqual({ ok: false, reason: 'malformed' });
    const signedJunk = (body: string) => `s1.${Buffer.from(body).toString('base64url')}.${createHmac('sha256', KEY).update(`r4-store-session|s1|${Buffer.from(body).toString('base64url')}`).digest('base64url')}`;
    expect(verify(signedJunk('not json'))).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(signedJunk('[1]'))).toEqual({ ok: false, reason: 'malformed' });
    for (const over of [{ v: 2 }, { extra: 1 }, { sub: '0471' }, { sub: 4711 }, { sub: '12345678901' }, { hint: null }, { sub: null }, { hint: 'ana@example.com' }, { hint: 'an***@ex ample.com' }, { iat: 1.5 }, { iat: String(IAT) }, { conv: 7 }]) {
      expect(verify(claim(over)), JSON.stringify(over)).toEqual({ ok: false, reason: 'malformed' });
    }
    const { iat: _iat, ...noIat } = payload();
    expect(verify(signStoreSessionClaim(KEY, noIat))).toEqual({ ok: false, reason: 'malformed' });
    const { sub: _sub, ...noSub } = payload();
    expect(verify(signStoreSessionClaim(KEY, { ...noSub }))).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('store session configuration', () => {
  it('is off without a key; with one it needs 32–200 characters, another value than the shared secret and the shop', () => {
    expect(loadWebChannelConfig(base, { allowNetwork: false }).storeSession).toBeNull();
    expect(describeWebChannelConfig(loadWebChannelConfig(base, { allowNetwork: false })).storeSession).toBe('off');
    const on = loadWebChannelConfig({ ...base, R4_WEB_STORE_SESSION_KEY: KEY, R4_WEB_STORE_SESSION_SHOP: SHOP }, { allowNetwork: false });
    expect(on.storeSession).toEqual({ key: KEY, shop: SHOP });
    expect(JSON.stringify(describeWebChannelConfig(on))).not.toContain(KEY);
    expect(() => loadWebChannelConfig({ ...base, R4_WEB_STORE_SESSION_KEY: 'short', R4_WEB_STORE_SESSION_SHOP: SHOP }, { allowNetwork: false })).toThrow(/32 to 200/);
    expect(() => loadWebChannelConfig({ ...base, R4_WEB_STORE_SESSION_KEY: 'k'.repeat(201), R4_WEB_STORE_SESSION_SHOP: SHOP }, { allowNetwork: false })).toThrow(/32 to 200/);
    expect(() => loadWebChannelConfig({ ...base, R4_WEB_STORE_SESSION_KEY: SECRET, R4_WEB_STORE_SESSION_SHOP: SHOP }, { allowNetwork: false })).toThrow(/differ from R4_WEB_SHARED_SECRET/);
    expect(() => loadWebChannelConfig({ ...base, R4_WEB_STORE_SESSION_KEY: KEY }, { allowNetwork: false })).toThrow(/R4_WEB_STORE_SESSION_SHOP/);
  });
});

describe('store_session event (ADR-084 D2)', () => {
  const event = (over: Record<string, unknown> = {}) => ({ type: 'store_session', eventId: 'evt-00000s01', accountRef: 'shop-qa', conversationRef: CONV, occurredAt: '2026-12-11T14:59:59.000Z', claim: claim(), ...over });
  const parse = (events: unknown[], env: Record<string, string> = { R4_WEB_STORE_SESSION_KEY: KEY, R4_WEB_STORE_SESSION_SHOP: SHOP }) =>
    new WebInboundAdapter(loadWebChannelConfig({ ...base, ...env }, { allowNetwork: false }), { now: () => NOW }).parse(JSON.stringify({ events }));

  it('a verified claim becomes a verified account of the conversation (never an input); sub null clears it', () => {
    const parsed = parse([event(), event({ eventId: 'evt-00000s02', claim: claim({ sub: null, hint: null }) })]);
    expect(parsed.inbound).toEqual([]);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.verifiedAccounts).toEqual([
      { accountRef: 'shop-qa', conversationRef: CONV, issuedAt: '2026-12-11T14:59:30.000Z', account: { issuer: 'store:shop-prod', ref: '4711', hint: 'an***@example.com', until: '2026-12-11T15:09:30.000Z' } },
      { accountRef: 'shop-qa', conversationRef: CONV, issuedAt: '2026-12-11T14:59:30.000Z', account: null },
    ]);
    expect(parsed.droppedAccountProofs).toBeUndefined();
  });

  it('a claim that does not verify is dropped with its reason only (not rejected, nothing of the claim kept)', () => {
    const parsed = parse([event({ claim: claim({ conv: 'session-0002' }) }), event({ eventId: 'evt-00000s02', claim: claim({}, 'x'.repeat(48)) })]);
    expect(parsed.verifiedAccounts).toBeUndefined();
    expect(parsed.rejected).toEqual([]);
    expect(parsed.droppedAccountProofs).toEqual(['other_conversation', 'invalid_signature']);
  });

  it('without the key every claim is dropped; a malformed event is rejected like any other', () => {
    expect(parse([event()], {})).toMatchObject({ rejected: [], droppedAccountProofs: ['not_configured'] });
    expect(parse([event()], {}).verifiedAccounts).toBeUndefined();
    for (const bad of [{ conversationRef: 'bad ref' }, { claim: 42 }, { claim: undefined }]) {
      expect(parse([event(bad)]).rejected, JSON.stringify(bad)).toEqual([{ providerEventId: 'evt-00000s01', reason: 'invalid_event' }]);
    }
    expect(parse([event({ accountRef: 'other-site' })]).rejected).toEqual([{ providerEventId: 'evt-00000s01', reason: 'foreign_account' }]);
  });
});
