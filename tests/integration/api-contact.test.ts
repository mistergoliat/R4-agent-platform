import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatform, type ApiConfig, type Platform } from '@r4/api';
import { createSilentLogger } from '@r4/observability';
import { SALES_AGENT_DIR } from '@r4-sales/agent';
import { LiveOpsTestbed, keyOf, say } from '../support/live-ops.js';

/**
 * ADR-055: GET /v1/contact/decisions, the operator's read of what the contact gate decided. The gate itself (rules,
 * modes, sources) is covered in contact-gate; here only the read: who may open it, its window and what it never returns.
 */
const TOKEN = 'contact-reader-token-0123456789abcdef0123456789ab';
const BEARER = { authorization: `Bearer ${TOKEN}` };
const A = '56933340001';

let bed: LiveOpsTestbed;
let api: Platform;
let taskId: string;

const decide = (sourceRef: string, mode: string, outcome: string, rule: string, text: string, ago = '0 hours') =>
  bed.rows(
    `insert into contact_decisions (source_ref, purpose, channel, conversation_key, task_id, mode, outcome, rule, rules_version, text, decided_at)
     values ($1, 'seguimiento', 'whatsapp', $2, $3, $4, $5, $6, 'test-1', $7, r4_now() - $8::interval)`,
    [sourceRef, keyOf(A), taskId, mode, outcome, rule, text, ago],
  );

beforeAll(async () => {
  bed = await LiveOpsTestbed.start({ allowlist: [A], autonomy: true });
  bed.next(say('Claro, te ayudo.'));
  await bed.customer(A, 'wamid.contact.1', 'Hola, busco una barra');
  await bed.runAgent();
  taskId = await bed.taskOf(A);
  await decide('pack.followup:q1:1', 'observe', 'send', 'allowed', 'Hola, ¿seguiste viendo la barra?', '2 hours');
  await decide('pack.followup:q2:1', 'active', 'stopped', 'opt_out', 'Hola, ¿te quedó alguna duda?', '1 hour');
  await decide('pack.followup:q0:1', 'observe', 'dropped', 'deadline', 'Hola de hace días', '3 days');
  const config: ApiConfig = {
    databaseUrl: bed.db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', agentDefinitionsDir: SALES_AGENT_DIR, dbPoolMax: 2,
    serviceReaderTokenSha256: createHash('sha256').update(TOKEN).digest('hex'), anonymousWrites: 'disabled',
  };
  api = await createPlatform(config, { logger: createSilentLogger() });
}, 120_000);

afterAll(async () => {
  await api?.close();
  await bed?.close();
});

describe('ADR-055 GET /v1/contact/decisions', () => {
  it('opens with the reader token; refuses without it; validates days', async () => {
    const open = await api.app.inject({ method: 'GET', url: '/v1/contact/decisions' });
    expect([open.statusCode, open.json<{ error: { code: string } }>().error.code]).toEqual([422, 'trusted_human_required']);
    for (const q of ['?days=0', '?days=32', '?days=abc', '?other=1']) {
      const bad = await api.app.inject({ method: 'GET', url: `/v1/contact/decisions${q}`, headers: BEARER });
      expect([bad.statusCode, bad.json<{ error: { code: string } }>().error.code], q).toEqual([400, 'validation_failed']);
    }
  });

  it('the decisions of the window, newest first, with the mode, the rule and the text; never the contact key', async () => {
    const res = await api.app.inject({ method: 'GET', url: '/v1/contact/decisions?days=1', headers: BEARER });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      windowDays: 1,
      total: 2,
      decisions: [
        { decidedAt: expect.any(String), sourceRef: 'pack.followup:q2:1', purpose: 'seguimiento', channel: 'whatsapp', taskId, mode: 'active', outcome: 'stopped', rule: 'opt_out', rulesVersion: 'test-1', text: 'Hola, ¿te quedó alguna duda?', enqueued: false },
        { decidedAt: expect.any(String), sourceRef: 'pack.followup:q1:1', purpose: 'seguimiento', channel: 'whatsapp', taskId, mode: 'observe', outcome: 'send', rule: 'allowed', rulesVersion: 'test-1', text: 'Hola, ¿seguiste viendo la barra?', enqueued: false },
      ],
    });
    expect(res.body).not.toContain(keyOf(A));
    expect(res.body).not.toContain(A);
    const week = await api.app.inject({ method: 'GET', url: '/v1/contact/decisions', headers: BEARER });
    expect(week.json<{ windowDays: number; total: number }>()).toMatchObject({ windowDays: 7, total: 3 });
  });
});
