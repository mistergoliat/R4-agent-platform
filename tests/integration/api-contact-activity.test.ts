import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatform, type ContactActivity, type Platform } from '@r4/api';
import { createSilentLogger } from '@r4/observability';
import { SALES_AGENT_DIR } from '@r4-sales/agent';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';
import type { Pool } from '@r4/persistence-postgres';

/**
 * GET /v1/contact-activity over PostgreSQL: contacts with a message (inbound, or outbound of any origin) in the window,
 * by address, and every opt-out in force. Synthetic numbers and addresses only.
 */
const OWN = 'contact-activity-token-0123456789abcdef0123456789';
const GENERIC = 'console-reader-token-0123456789abcdef0123456789';
const sha = (token: string) => createHash('sha256').update(token).digest('hex');
const key = () => randomBytes(32).toString('hex');

let db: TestDatabase;
let pool: Pool;
let api: Platform;
const at: Record<string, string> = {};
let taskId: string;

/** A binding as ingress and retention leave it; times are «ago» intervals on the temporal clock. */
async function bind(o: { channel: string; key: string; to: string; created: string; inbound: string | null; status?: 'open' | 'closed'; taskId?: string; notice?: string; redacted?: boolean }): Promise<string> {
  const r = await pool.query<{ binding_id: string }>(
    `insert into channel_conversation_bindings (binding_id, channel, conversation_key, account_ref, recipient_ref, task_id, status, autonomy, eligibility_reason, rollout_fingerprint,
       profile, profile_fingerprint, created_at, last_inbound_at, closed_at, notice_address, notice_address_at, redacted_at)
     values (gen_random_uuid(), $1, $2, 'account-test', case when $9 then encode(sha256(convert_to($3, 'UTF8')), 'hex') else $3 end, $4::uuid, $5, 'autonomous', 'test', 'test',
       'test', 'test', r4_now() - $6::interval, r4_now() - $7::interval, case when $5 = 'closed' then r4_now() end, $8::text, case when $8::text is not null then r4_now() end, case when $9 then r4_now() end)
     returning binding_id`,
    [o.channel, o.key, o.to, o.taskId ?? null, o.status ?? 'open', o.created, o.inbound, o.notice ?? null, o.redacted ?? false],
  );
  return r.rows[0]!.binding_id;
}
const iso = async (sql: string, params: unknown[]) => (await pool.query<{ t: Date }>(sql, params)).rows[0]!.t.toISOString();

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  api = await createPlatform(
    { databaseUrl: db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', agentDefinitionsDir: SALES_AGENT_DIR, dbPoolMax: 2, serviceReaderTokenSha256: sha(GENERIC), contactActivityTokenSha256: sha(OWN) },
    { logger: createSilentLogger() },
  );
  taskId = (await api.tasks.createTask({ request: { taskType: 'sales.conversation', agentId: 'sales', goal: { description: 'contact activity test' } }, requestedBy: { kind: 'service', ref: 'contact-activity-test' }, correlationId: 'contact-activity-test' })).view.task.taskId;

  // A: WhatsApp, an older closed conversation and an open one; the newest message is a person's reply from 30 minutes ago.
  const a = key();
  await bind({ channel: 'whatsapp', key: a, to: '56900000001', created: '21 days', inbound: '20 days', status: 'closed' });
  const open = await bind({ channel: 'whatsapp', key: a, to: '56900000001', created: '3 days', inbound: '2 days', taskId });
  at.a = await iso(
    `insert into outbound_messages (outbound_id, origin, task_id, binding_id, channel, idempotency_key, content_sha256, body, status, human_ref, response_key, profile, correlation_id, created_at)
     values (gen_random_uuid(), 'operator', $1, $2, 'whatsapp', 'contact-activity-op-1', repeat('0', 64), 'Texto de prueba del vendedor', 'delivered', 'seller-1', 'rk-1', 'test', 'corr-1', r4_now() - interval '30 minutes')
     returning created_at as t`,
    [taskId, open],
  );
  // B: WhatsApp, recent but redacted by retention. C: WhatsApp, 20 days ago.
  await bind({ channel: 'whatsapp', key: key(), to: '56900000002', created: '2 days', inbound: '1 day', status: 'closed', redacted: true });
  const c = key();
  await bind({ channel: 'whatsapp', key: c, to: '56900000003', created: '20 days', inbound: '20 days' });
  at.c = await iso('select last_inbound_at as t from channel_conversation_bindings where conversation_key = $1', [c]);
  // Web: one visitor left an address, one did not, one left it but was redacted.
  const w1 = key();
  await bind({ channel: 'web', key: w1, to: 'webref-test-0001', created: '6 hours', inbound: '5 hours', notice: 'visitor1@example.test' });
  at.w1 = await iso('select last_inbound_at as t from channel_conversation_bindings where conversation_key = $1', [w1]);
  await bind({ channel: 'web', key: key(), to: 'webref-test-0002', created: '2 hours', inbound: '1 hour' });
  await bind({ channel: 'web', key: key(), to: 'webref-test-0003', created: '3 hours', inbound: '2 hours', status: 'closed', notice: 'gone@example.test', redacted: true });
  // Another channel: no address of the contract's kinds.
  await bind({ channel: 'instagram', key: key(), to: '1234567890123', created: '1 hour', inbound: '10 minutes' });
  // D: opted out 100 days ago (in force). E: opted out and revoked.
  const d = key();
  const e = key();
  await bind({ channel: 'whatsapp', key: d, to: '56900000004', created: '200 days', inbound: '200 days', status: 'closed' });
  await bind({ channel: 'whatsapp', key: e, to: '56900000005', created: '200 days', inbound: '200 days', status: 'closed' });
  at.d = await iso(`insert into contact_opt_outs (channel, conversation_key, source, opted_out_at) values ('whatsapp', $1, 'contact_keyword', r4_now() - interval '100 days') returning opted_out_at as t`, [d]);
  await pool.query(`insert into contact_opt_outs (channel, conversation_key, source, opted_out_at, revoked_at, revoked_by) values ('whatsapp', $1, 'operator', r4_now() - interval '90 days', r4_now() - interval '80 days', 'operator-1')`, [e]);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await pool?.end();
  await db?.drop();
});

const read = (url: string, token = OWN) => api.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

describe('GET /v1/contact-activity', () => {
  it('the generic service reader gets 403', async () => {
    const res = await read('/v1/contact-activity', GENERIC);
    expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([403, 'contact_activity_forbidden']);
  });

  it('default 14 days: one item per conversation with its newest message, opt-outs in force whatever their age; nothing redacted or without an address', async () => {
    const res = await read('/v1/contact-activity');
    expect(res.statusCode).toBe(200);
    const body = res.json<ContactActivity>();
    expect(Date.parse(body.asOf)).not.toBeNaN();
    expect(body).toEqual({
      asOf: body.asOf,
      days: 14,
      items: [
        { channel: 'whatsapp', address: '+56900000001', kind: 'conversation', at: at.a },
        { channel: 'web', address: 'visitor1@example.test', kind: 'conversation', at: at.w1 },
        { channel: 'whatsapp', address: '+56900000004', kind: 'opt_out', at: at.d },
      ],
    });
    for (const never of [taskId, 'Texto de prueba', 'webref-test', 'gone@example.test', '56900000002', '56900000005', 'seller-1']) expect(res.body).not.toContain(never);
  });

  it('days=31 adds the conversation of 20 days ago, still one item per conversation', async () => {
    const body = (await read('/v1/contact-activity?days=31')).json<ContactActivity>();
    expect(body.days).toBe(31);
    expect(body.items.filter((i) => i.address === '+56900000001')).toEqual([{ channel: 'whatsapp', address: '+56900000001', kind: 'conversation', at: at.a }]);
    expect(body.items).toContainEqual({ channel: 'whatsapp', address: '+56900000003', kind: 'conversation', at: at.c });
    expect(body.items).toHaveLength(4);
  });
});
