import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRegistry } from '@r4/agent-registry';
import type { TaskRuntime } from '@r4/task-runtime';
import { buildApp, createServiceReader, loadConfig, toContactActivity, type ContactActivity } from '@r4/api';
import { createSilentLogger } from '@r4/observability';

/** GET /v1/contact-activity: its own token only, `days` 1..31 (default 14), and the address of each row. Synthetic data. */
const OWN = 'contact-activity-token-0123456789abcdef0123456789';
const GENERIC = 'console-reader-token-0123456789abcdef0123456789';
const sha = (token: string) => createHash('sha256').update(token).digest('hex');
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const EMPTY: ContactActivity = { asOf: '2026-01-15T12:00:00.000Z', days: 14, items: [] };

function app(withRoute = true) {
  const read = vi.fn((days: number) => Promise.resolve({ ...EMPTY, days }));
  const built = buildApp({
    logger: createSilentLogger(),
    tasks: {} as TaskRuntime,
    agents: {} as AgentRegistry,
    readiness: () => Promise.resolve({ ready: true, checks: {} }),
    serviceReader: createServiceReader(sha(GENERIC))!,
    // Every request is a signed operator: the route must still refuse it.
    humanContext: () => ({ humanRef: 'operator-1', scopes: ['handoff.manage', 'contact.link'], correlationId: 'x' }),
    ...(withRoute ? { contactActivity: { allowed: createServiceReader(sha(OWN), 'R4_CONTACT_ACTIVITY_TOKEN_SHA256')!, read } } : {}),
  });
  return { app: built, read };
}

describe('GET /v1/contact-activity', () => {
  it('opens only with its own token; the generic reader, an operator and no token get 403', async () => {
    const { app: api, read } = app();
    const ok = await api.inject({ method: 'GET', url: '/v1/contact-activity', headers: bearer(OWN) });
    expect([ok.statusCode, ok.json()]).toEqual([200, EMPTY]);
    for (const headers of [bearer(GENERIC), {}, { 'x-r4-console-assertion': 'v1.x.y' }, bearer(`${OWN}x`)]) {
      const res = await api.inject({ method: 'GET', url: '/v1/contact-activity?days=0', headers });
      expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([403, 'contact_activity_forbidden']);
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not exist without its token hash (404)', async () => {
    const res = await app(false).app.inject({ method: 'GET', url: '/v1/contact-activity', headers: bearer(OWN) });
    expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([404, 'route_not_found']);
  });

  it('days: 1..31, default 14; anything else is 400', async () => {
    const { app: api, read } = app();
    for (const [q, days] of [['', 14], ['?days=1', 1], ['?days=31', 31]] as const) {
      const res = await api.inject({ method: 'GET', url: `/v1/contact-activity${q}`, headers: bearer(OWN) });
      expect([res.statusCode, res.json<ContactActivity>().days], q).toEqual([200, days]);
    }
    expect(read.mock.calls.map(([d]) => d)).toEqual([14, 1, 31]);
    for (const q of ['?days=0', '?days=32', '?days=1.5', '?days=abc', '?other=1']) {
      const res = await api.inject({ method: 'GET', url: `/v1/contact-activity${q}`, headers: bearer(OWN) });
      expect([res.statusCode, res.json<{ error: { code: string } }>().error.code], q).toEqual([400, 'validation_failed']);
    }
  });
});

describe('toContactActivity', () => {
  const at = (iso: string) => new Date(iso);
  it('WhatsApp: the number as E.164; web: the notice address; nothing else; one item per address and kind, the newest', () => {
    const out = toContactActivity(14, {
      asOf: at('2026-01-15T12:00:00Z'),
      rows: [
        { kind: 'conversation', channel: 'whatsapp', recipientRef: '56900000001', noticeAddress: null, at: at('2026-01-15T10:00:00Z') },
        { kind: 'conversation', channel: 'web', recipientRef: 'webref-0001', noticeAddress: 'visitor@example.test', at: at('2026-01-14T10:00:00Z') },
        { kind: 'conversation', channel: 'web', recipientRef: 'webref-0002', noticeAddress: null, at: at('2026-01-14T09:00:00Z') },
        { kind: 'conversation', channel: 'web', recipientRef: 'webref-0003', noticeAddress: 'visitor@example.test', at: at('2026-01-13T10:00:00Z') },
        { kind: 'conversation', channel: 'whatsapp', recipientRef: null, noticeAddress: null, at: at('2026-01-12T10:00:00Z') },
        { kind: 'conversation', channel: 'whatsapp', recipientRef: 'a'.repeat(64), noticeAddress: null, at: at('2026-01-12T09:00:00Z') },
        { kind: 'conversation', channel: 'instagram', recipientRef: '1234567890123', noticeAddress: null, at: at('2026-01-11T10:00:00Z') },
        { kind: 'opt_out', channel: 'whatsapp', recipientRef: '+56900000001', noticeAddress: null, at: at('2025-06-01T10:00:00Z') },
      ],
    });
    expect(out).toEqual({
      asOf: '2026-01-15T12:00:00.000Z',
      days: 14,
      items: [
        { channel: 'whatsapp', address: '+56900000001', kind: 'conversation', at: '2026-01-15T10:00:00.000Z' },
        { channel: 'web', address: 'visitor@example.test', kind: 'conversation', at: '2026-01-14T10:00:00.000Z' },
        { channel: 'whatsapp', address: '+56900000001', kind: 'opt_out', at: '2025-06-01T10:00:00.000Z' },
      ],
    });
  });
});

describe('R4_CONTACT_ACTIVITY_TOKEN_SHA256', () => {
  const base = { R4_DATABASE_URL: 'postgres://x' };
  it('is read like the service reader hash, and never shares a token with it', () => {
    expect(loadConfig({ ...base, R4_CONTACT_ACTIVITY_TOKEN_SHA256: sha(OWN) }).contactActivityTokenSha256).toBe(sha(OWN));
    expect(loadConfig(base).contactActivityTokenSha256).toBeUndefined();
    expect(() => loadConfig({ ...base, R4_SERVICE_READER_TOKEN_SHA256: `${sha(GENERIC)},${sha(OWN)}`, R4_CONTACT_ACTIVITY_TOKEN_SHA256: sha(OWN) })).toThrow(/must not share a token/);
    expect(() => createServiceReader('abc', 'R4_CONTACT_ACTIVITY_TOKEN_SHA256')).toThrow(/^R4_CONTACT_ACTIVITY_TOKEN_SHA256 must be 64 lowercase hex/);
  });
});
