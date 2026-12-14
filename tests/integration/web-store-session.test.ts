import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayPlatform, type GatewayPlatform } from '@r4/channel-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresProductionStore, type Pool } from '@r4/persistence-postgres';
import { loadProductionConfig } from '@r4/live-ops';
import { signStoreSessionClaim, signWebBody } from '@r4-adapters/web';
import { migrateSales } from '@r4-sales/agent';
import { composeSalesWebGateway, runProductionBootstrap } from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * ADR-084 D2 (F3) over PostgreSQL and the real web gateway composition: migration 0042 applies, a verified store session
 * is written only on the conversation's OPEN binding, a proof without a session clears the account, and a proof that
 * does not verify, is stale or has no open binding changes nothing.
 */
const SECRET = 'w'.repeat(40);
const KEY = 'k'.repeat(48);
const SHOP = 'shop-prod';

let db: TestDatabase;
let pool: Pool;
let gateway: GatewayPlatform;
let store: PostgresProductionStore;
let seq = 0;

const post = async (events: unknown[]) => {
  const body = JSON.stringify({ events });
  const ts = String(Date.now());
  const r = await gateway.app.inject({ method: 'POST', url: '/v1/channels/web/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-r4-web-timestamp': ts, 'x-r4-web-signature': signWebBody(SECRET, ts, body) } });
  expect(r.statusCode).toBe(200);
  return r.json<Record<string, unknown>>();
};
const message = (conv: string) => ({ type: 'message', eventId: `evt-msg-${(seq += 1)}`, accountRef: 'shop-test', conversationRef: conv, occurredAt: new Date().toISOString(), text: 'hola' });
const nowS = () => Math.floor(Date.now() / 1000);
const session = (conv: string, over: Record<string, unknown> = {}, key = KEY) => ({
  type: 'store_session', eventId: `evt-ss-${(seq += 1)}`, accountRef: 'shop-test', conversationRef: conv, occurredAt: new Date().toISOString(),
  claim: signStoreSessionClaim(key, { v: 1, shop: SHOP, sub: '4711', hint: 'an***@example.com', conv, iat: nowS(), ...over }),
});
type Row = { status: string; verified_account_issuer: string | null; verified_account_ref: string | null; verified_account_hint: string | null; verified_account_until: Date | null; verified_account_at: Date | null };
const binding = async (conv: string): Promise<Row & { task_id: string }> => {
  const r = await pool.query<Row & { task_id: string }>(
    `select task_id, status, verified_account_issuer, verified_account_ref, verified_account_hint, verified_account_until, verified_account_at
       from channel_conversation_bindings where channel = 'web' and recipient_ref = $1 order by created_at desc limit 1`,
    [conv],
  );
  return r.rows[0]!;
};

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  const env = {
    R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: 'sales-web@33', R4_PROD_ROLLOUT_PERCENT: '100', R4_PROD_IDENTITY_HASH_KEY: 'h'.repeat(40),
    R4_PROD_ALLOW_NETWORK: 'false', R4_DATABASE_URL: db.url,
    R4_WEB_ACCOUNT_REF: 'shop-test', R4_WEB_SHARED_SECRET: SECRET, R4_WEB_EDGE_URL: 'http://127.0.0.1:9',
    R4_WEB_STORE_SESSION_KEY: KEY, R4_WEB_STORE_SESSION_SHOP: SHOP,
  };
  const lines: string[] = [];
  expect(await runProductionBootstrap(env, { out: (l) => lines.push(l), err: (l) => lines.push(l) }), lines.join('\n')).toBe(0);
  gateway = await createGatewayPlatform(
    { databaseUrl: db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', dbPoolMax: 4, gatewayId: 'web-gateway-084', dispatch: false, resumeAfterMs: 1000, workingSignal: false },
    composeSalesWebGateway({ pool, production: loadProductionConfig(env), env }).bindings,
    { logger: createSilentLogger() },
  );
  store = new PostgresProductionStore(pool);
}, 120_000);

afterAll(async () => {
  await gateway?.close();
  await pool?.end();
  await db?.drop();
});

describe('store session on the binding (ADR-084 D2)', { timeout: 60_000 }, () => {
  it('migration 0042 adds the five nullable columns; an existing binding reads as no account', async () => {
    const cols = await pool.query<{ column_name: string; is_nullable: string }>(
      `select column_name, is_nullable from information_schema.columns where table_name = 'channel_conversation_bindings' and column_name like 'verified_account_%' order by column_name`,
    );
    expect(cols.rows).toEqual(['at', 'hint', 'issuer', 'ref', 'until'].map((c) => ({ column_name: `verified_account_${c}`, is_nullable: 'YES' })));
    await post([message('session-0001')]);
    const b = await binding('session-0001');
    expect(b).toMatchObject({ status: 'open', verified_account_ref: null, verified_account_at: null });
    expect(await store.verifiedAccountByTask(b.task_id)).toEqual({ channel: 'web', status: 'open', account: null });
  });

  it('a verified claim is written on the open binding; a claim without a session clears the account', async () => {
    await post([message('session-0002')]);
    expect(await post([session('session-0002')])).toMatchObject({ accounts: 1 });
    const set = await binding('session-0002');
    expect(set).toMatchObject({ verified_account_issuer: 'store:shop-prod', verified_account_ref: '4711', verified_account_hint: 'an***@example.com' });
    expect(set.verified_account_until!.getTime()).toBeGreaterThan(Date.now() + 500_000);
    expect(await store.verifiedAccountByTask(set.task_id)).toMatchObject({ channel: 'web', status: 'open', account: { issuer: 'store:shop-prod', ref: '4711', hint: 'an***@example.com' } });

    expect(await post([session('session-0002', { sub: null, hint: null })])).toMatchObject({ accounts: 1 });
    const cleared = await binding('session-0002');
    expect(cleared).toMatchObject({ verified_account_issuer: null, verified_account_ref: null, verified_account_hint: null, verified_account_until: null });
    expect(cleared.verified_account_at!.getTime()).toBeGreaterThanOrEqual(set.verified_account_at!.getTime());
    expect(await store.verifiedAccountByTask(set.task_id)).toEqual({ channel: 'web', status: 'open', account: null });
  });

  it('an older claim re-sent after a newer one, a forged one or one of another conversation changes nothing', async () => {
    await post([message('session-0003')]);
    await post([session('session-0003', { sub: null, hint: null })]);
    const before = await binding('session-0003');
    expect(await post([session('session-0003', { iat: nowS() - 120 })])).toMatchObject({ accounts: 0 });
    expect(await post([session('session-0003', {}, 'x'.repeat(48))])).not.toHaveProperty('accounts');
    expect(await post([session('session-0003', { conv: 'session-0002' })])).not.toHaveProperty('accounts');
    expect(await binding('session-0003')).toEqual(before);
  });

  it('without an open binding nothing is written: a conversation never opened, or a closed one', async () => {
    expect(await post([session('session-0404')])).toMatchObject({ accounts: 0 });
    expect((await pool.query(`select count(*)::int as n from channel_conversation_bindings where verified_account_at is not null and recipient_ref = 'session-0404'`)).rows[0]).toEqual({ n: 0 });

    await post([message('session-0005')]);
    const open = await binding('session-0005');
    await pool.query(`update channel_conversation_bindings set status = 'closed', closed_at = clock_timestamp(), closed_reason = 'test_closed' where task_id = $1`, [open.task_id]);
    expect(await post([session('session-0005')])).toMatchObject({ accounts: 0 });
    expect(await binding('session-0005')).toMatchObject({ status: 'closed', verified_account_ref: null, verified_account_at: null });
    expect(await store.verifiedAccountByTask(open.task_id)).toEqual({ channel: 'web', status: 'closed', account: null });
  });

  it('nothing of the claim lands in the inbound record: it is never an input', async () => {
    const r = await pool.query<{ n: number }>(`select count(*)::int as n from inbound_events where provider_event_id like 'evt-ss-%'`);
    expect(r.rows[0]).toEqual({ n: 0 });
  });
});
