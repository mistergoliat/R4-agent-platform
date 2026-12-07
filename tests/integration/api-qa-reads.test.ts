import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPlatform, type Platform } from '@r4/api';
import { createSilentLogger } from '@r4/observability';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';
import { REPO_AGENTS_DIR, startTestPlatform, validTaskBody } from '../support/platform.js';
import { testAdminDatabaseUrl } from '../support/env.js';

/**
 * ADR-080: r4-api reads the QA database next to production: six GET routes under /v1/qa/, a SELECT-only role, answers
 * marked "qa", and the two environments never mixed. QA never decides readiness.
 */
const TOKEN = 'console-reader-token-0123456789abcdef0123456789';
const BEARER = { authorization: `Bearer ${TOKEN}` };
const GRANTS = readFileSync(new URL('../../ops/db/qa-readonly-grants.sql', import.meta.url), 'utf8');
const LOGIN = `r4_qa_it_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
const MISSING = '0190f1a2-0000-7000-8000-0000000000ff';

let prodDb: TestDatabase;
let qaDb: TestDatabase;
let qaSeed: Platform;
let platform: Platform;
let unreachable: Platform;
let qaTaskId: string;
let prodTaskId: string;
let qaUrl: string;

const admin = async (url: string, sql: string) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
};
const config = (qaDatabaseUrl?: string) => ({
  databaseUrl: prodDb.url, host: '127.0.0.1', port: 0, logLevel: 'silent' as const, agentDefinitionsDir: REPO_AGENTS_DIR, dbPoolMax: 2,
  serviceReaderTokenSha256: createHash('sha256').update(TOKEN).digest('hex'), ...(qaDatabaseUrl ? { qaDatabaseUrl } : {}),
});
const createTask = async (p: Platform) => (await p.app.inject({ method: 'POST', url: '/v1/tasks', payload: validTaskBody() })).json().task.taskId as string;
const get = (p: Platform, url: string, headers: Record<string, string> = BEARER) => p.app.inject({ method: 'GET', url, headers });
const code = (res: { json: () => unknown }) => (res.json() as { error?: { code: string } }).error?.code;

beforeAll(async () => {
  [prodDb, qaDb] = await Promise.all([createMigratedTestDatabase(), createMigratedTestDatabase()]);
  await admin(qaDb.url, GRANTS);
  await admin(qaDb.url, `create role ${LOGIN} login password '${PASSWORD}' in role r4_readonly`);
  const url = new URL(qaDb.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  qaUrl = url.toString();
  qaSeed = await startTestPlatform(qaDb.url);
  qaTaskId = await createTask(qaSeed);
  platform = await createPlatform(config(qaUrl), { logger: createSilentLogger() });
  prodTaskId = await createTask(platform);
  const gone = new URL(qaDb.url);
  gone.pathname = `/r4_qa_missing_${randomBytes(4).toString('hex')}`;
  unreachable = await createPlatform(config(gone.toString()), { logger: createSilentLogger() });
});
afterAll(async () => {
  await Promise.all([platform?.close(), qaSeed?.close(), unreachable?.close()]);
  await Promise.all([prodDb?.drop(), qaDb?.drop()]);
  await admin(testAdminDatabaseUrl(), `drop role if exists ${LOGIN}`);
});

describe('ADR-080 QA reads', () => {
  it('reads a QA conversation, marked qa in the body and the header', async () => {
    const res = await get(platform, `/v1/qa/tasks/${qaTaskId}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['r4-environment']).toBe('qa');
    expect(res.json()).toMatchObject({ environment: 'qa', task: { taskId: qaTaskId } });
    for (const url of ['/v1/qa/conversations', `/v1/qa/tasks/${qaTaskId}/thread`, `/v1/qa/tasks/${qaTaskId}/outbound`]) {
      const r = await get(platform, url);
      expect([url, r.statusCode, r.json().environment]).toEqual([url, 200, 'qa']);
    }
    for (const url of [`/v1/qa/runs/${MISSING}`, `/v1/qa/runs/${MISSING}/steps`]) {
      const r = await get(platform, url);
      expect([url, r.statusCode, code(r)]).toEqual([url, 404, 'run_not_found']);
    }
  });

  it('never mixes the environments', async () => {
    expect([(await get(platform, `/v1/qa/tasks/${prodTaskId}`)).statusCode, (await get(platform, `/v1/tasks/${qaTaskId}`)).statusCode]).toEqual([404, 404]);
    expect((await get(platform, `/v1/tasks/${prodTaskId}`)).statusCode).toBe(200);
  });

  it('asks for the same reader as production', async () => {
    const res = await get(platform, '/v1/qa/conversations', {});
    expect([res.statusCode, code(res)]).toEqual([422, 'trusted_human_required']);
  });

  it('exposes exactly six GET routes and no write', () => {
    const reads = ['/v1/qa/conversations', '/v1/qa/tasks/:id', '/v1/qa/tasks/:id/thread', '/v1/qa/tasks/:id/outbound', '/v1/qa/runs/:id', '/v1/qa/runs/:id/steps'];
    for (const url of reads) {
      expect(platform.app.hasRoute({ method: 'GET', url })).toBe(true);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) expect(platform.app.hasRoute({ method, url })).toBe(false);
    }
    for (const url of ['/v1/qa/attention', '/v1/qa/metrics', '/v1/qa/controls', '/v1/qa/tasks/:id/operator-messages']) {
      expect(platform.app.hasRoute({ method: 'GET', url }) || platform.app.hasRoute({ method: 'POST', url })).toBe(false);
    }
  });

  it('the QA role can read and cannot write', async () => {
    const pool = openPool(qaUrl);
    try {
      expect((await pool.query('select count(*)::int as n from agent_tasks')).rows[0].n).toBe(1);
      await expect(pool.query('delete from agent_tasks')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await pool.end();
    }
  });

  it('reports QA apart: absent without it, unreachable never fails readiness', async () => {
    const withQa = await get(platform, '/ready', {});
    expect([withQa.statusCode, withQa.json().checks.qa]).toEqual([200, 'ok']);
    const without = await get(qaSeed, '/ready', {});
    expect([without.statusCode, without.json().checks.qa]).toEqual([200, 'absent']);
    expect((await get(qaSeed, '/v1/qa/conversations')).statusCode).toBe(404);
    const down = await get(unreachable, '/ready', {});
    expect([down.statusCode, down.json().checks.qa]).toEqual([200, 'unreachable']);
    const read = await get(unreachable, '/v1/qa/conversations');
    expect([read.statusCode, code(read)]).toEqual([503, 'qa_unavailable']);
  });
});
