import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatform, type ApiConfig, type Platform } from '@r4/api';
import { sha256Hex } from '@r4/contracts';
import { createSilentLogger } from '@r4/observability';
import { PostgresContactLinks } from '@r4/persistence-postgres';
import { SALES_AGENT_DIR } from '@r4-sales/agent';
import { LiveOpsTestbed, keyOf, say } from '../support/live-ops.js';

/**
 * ADR-053 F2 over PostgreSQL and the real WhatsApp gateway composition: a bridge code given in another channel and
 * carried in a WhatsApp text links both contacts (once, in time, never from the issuing channel); a person of the team
 * links two conversations with a reason through r4-api and can undo it; links are append-only.
 */
const KEY = randomBytes(32).toString('base64url');
const ISS = 'https://accounts.google.com';
const SUB = '109876543210987654321';
const TOKEN = 'console-reader-token-0123456789abcdef0123456789';
const CUSTOMER = '56933330001';
const OTHER = '56933330002';
const THIRD = '56933330009'; // only a copied binding (counts by Customer Profile)
const WEB = { channel: 'web', conversationKey: 'a'.repeat(64) };
const hash = (code: string) => sha256Hex(code);

let bed: LiveOpsTestbed;
let api: Platform;
let store: PostgresContactLinks;
const cpAsked: string[] = [];

beforeAll(async () => {
  bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER, OTHER], autonomy: true });
  store = new PostgresContactLinks(bed.pool);
  const dir = mkdtempSync(join(tmpdir(), 'r4-links-'));
  const operatorsFile = join(dir, 'operators.json');
  writeFileSync(operatorsFile, JSON.stringify([{ issuer: ISS, subject: SUB, operatorRef: 'camila', scopes: ['contact.link', 'handoff.manage'] }]), { mode: 0o600 });
  const config: ApiConfig = {
    databaseUrl: bed.db.url, host: '127.0.0.1', port: 0, logLevel: 'silent', agentDefinitionsDir: SALES_AGENT_DIR, dbPoolMax: 2,
    serviceReaderTokenSha256: createHash('sha256').update(TOKEN).digest('hex'), consoleOperatorKey: KEY, consoleOperatorsFile: operatorsFile, anonymousWrites: 'disabled',
    customerProfile: { url: 'http://cp.test', token: 'cp-token-0123456789abcdef' },
  };
  const customerProfileFetch = ((url: string) => {
    cpAsked.push(url);
    const answer = url.endsWith(`phone=${CUSTOMER}`) || url.endsWith('email=cliente%40example.invalid') ? { status: 'found', customerRef: 'uc_0001' }
      : url.endsWith(`phone=${THIRD}`) || url.endsWith('email=otro%40example.invalid') ? { status: 'found', customerRef: 'uc_0003' }
      : url.endsWith('invoice=204512') ? { status: 'found', customerRef: 'uc_0002', matchedBy: 'invoice', source: 'web' } : { status: 'not_found' };
    return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
  }) as typeof fetch;
  api = await createPlatform(config, { logger: createSilentLogger(), customerProfileFetch });
}, 120_000);

afterAll(async () => {
  await api?.close();
  await bed?.close();
});

function assertion(path: string, body: string, scopes: string[]): string {
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({ v: 1, iss: ISS, sub: SUB, scopes, method: 'POST', path, bodySha256: createHash('sha256').update(body).digest('hex'), iat, exp: iat + 60, jti: randomUUID() }),
  ).toString('base64url');
  return `v1.${payload}.${createHmac('sha256', Buffer.from(KEY, 'base64url')).update(`v1.${payload}`).digest('base64url')}`;
}
const post = (path: string, body: object, scopes = ['contact.link']) => {
  const payload = JSON.stringify(body);
  return api.app.inject({ method: 'POST', url: path, payload, headers: { 'content-type': 'application/json', 'x-r4-console-assertion': assertion(path, payload, scopes) } });
};
const links = () => bed.rows<{ method: string; a_channel: string; b_channel: string; reason: string | null; created_by: string; revoked_at: Date | null }>('select method, a_channel, b_channel, reason, created_by, revoked_at from contact_links order by created_at');

describe('bridge code', () => {
  it('recorded by hash with a window limit; an active hash is not given twice', async () => {
    const other = { channel: 'web', conversationKey: 'b'.repeat(64) };
    expect(await store.recordBridgeCode(other, hash('2222'))).toBe('recorded');
    expect(await store.recordBridgeCode({ ...other, conversationKey: 'c'.repeat(64) }, hash('2222'))).toBe('duplicate');
    expect(await store.recordBridgeCode(other, hash('3333'))).toBe('recorded');
    expect(await store.recordBridgeCode(other, hash('4444'))).toBe('recorded');
    expect(await store.recordBridgeCode(other, hash('5555'))).toBe('limited');
    expect(await bed.rows('select code_sha256 from contact_bridge_codes where code_sha256 = $1', ['2222'])).toEqual([]); // never in clear
  });

  it('a WhatsApp text carrying the code links both contacts once; the message still reaches the agent', async () => {
    expect(await store.recordBridgeCode(WEB, hash('4F7K'))).toBe('recorded');
    bed.next(say('¡Hola! Te ayudo por aquí.'));
    await bed.customer(CUSTOMER, 'wamid.link.1', 'Hola, vengo del chat de la tienda. Código: 4f7k\nEstoy viendo: Rack R-300');
    await bed.runAgent();
    expect(await links()).toEqual([expect.objectContaining({ method: 'bridge_code', a_channel: 'web', b_channel: 'whatsapp', reason: null, created_by: 'contact', revoked_at: null })]);
    const [code] = await bed.rows<{ redeemed_channel: string; redeemed_key: string }>('select redeemed_channel, redeemed_key from contact_bridge_codes where code_sha256 = $1', [hash('4F7K')]);
    expect(code).toEqual({ redeemed_channel: 'whatsapp', redeemed_key: keyOf(CUSTOMER) });
    expect(JSON.stringify(bed.model.requests.at(-1))).toContain('Código: 4f7k');
    expect(await bed.taskOf(CUSTOMER)).toMatch(/^[0-9a-f-]{36}$/);
    // Used: the same code from another contact links nothing.
    await bed.customer(OTHER, 'wamid.link.2', 'Código: 4F7K');
    expect(await links()).toHaveLength(1);
  });

  it('never from the issuing channel, never once expired', async () => {
    expect(await store.recordBridgeCode({ channel: 'whatsapp', conversationKey: 'd'.repeat(64) }, hash('7XYZ'))).toBe('recorded');
    await bed.customer(OTHER, 'wamid.link.3', 'Código: 7XYZ');
    expect(await store.recordBridgeCode({ channel: 'web', conversationKey: 'e'.repeat(64) }, hash('9ABC'))).toBe('recorded');
    await bed.rows(`update contact_bridge_codes set created_at = clock_timestamp() - interval '20 minutes', expires_at = clock_timestamp() - interval '10 minutes' where code_sha256 = $1`, [hash('9ABC')]);
    await bed.customer(OTHER, 'wamid.link.4', 'Código: 9ABC');
    expect(await links()).toHaveLength(1);
  });
});

describe('a person of the team links and undoes (r4-api, contact.link)', () => {
  it('links two conversations with a reason, reads the person, revokes once; the record is append-only', async () => {
    const [a, b] = [await bed.taskOf(CUSTOMER), await bed.taskOf(OTHER)];
    expect((await post('/v1/contacts/links', { taskIdA: a, taskIdB: b, reason: 'ok' })).statusCode).toBe(400);
    expect((await post('/v1/contacts/links', { taskIdA: a, taskIdB: b, reason: 'me lo confirmó por teléfono' }, ['handoff.manage'])).statusCode).toBe(422);
    const created = await post('/v1/contacts/links', { taskIdA: a, taskIdB: b, reason: 'me lo confirmó por teléfono' });
    expect(created.statusCode).toBe(201);
    const linkId = (created.json()).link.linkId;
    expect((await post('/v1/contacts/links', { taskIdA: b, taskIdB: a, reason: 'otra vez' })).statusCode).toBe(200);

    const person = await api.app.inject({ method: 'GET', url: `/v1/tasks/${a}/person`, headers: { authorization: `Bearer ${TOKEN}` } });
    const contacts = (person.json()).contacts;
    expect(contacts, JSON.stringify(contacts)).toHaveLength(3);
    expect(contacts[0]).toMatchObject({ channel: 'whatsapp', taskIds: [a], link: null });
    expect(contacts, JSON.stringify(contacts)).toContainEqual(expect.objectContaining({ channel: 'web', taskIds: [], link: expect.objectContaining({ method: 'bridge_code', createdBy: 'contact' }) }));
    expect(contacts).toContainEqual(expect.objectContaining({ channel: 'whatsapp', taskIds: [b], link: expect.objectContaining({ method: 'operator', createdBy: 'oidc:camila', reason: 'me lo confirmó por teléfono' }) }));

    const revoke = (reason: string) => post(`/v1/contacts/links/${linkId}/revoke`, { reason });
    expect((await revoke('me equivoqué de cliente')).statusCode).toBe(200);
    expect((await revoke('de nuevo')).statusCode).toBe(409);
    const after = (await api.app.inject({ method: 'GET', url: `/v1/tasks/${b}/person`, headers: { authorization: `Bearer ${TOKEN}` } })).json();
    expect(after.contacts).toHaveLength(1);

    await expect(bed.rows(`update contact_links set created_by = 'otro' where link_id = $1`, [linkId])).rejects.toThrow(/append-only/);
    await expect(bed.rows(`update contact_links set revoked_at = null, revoked_by = null, revoke_reason = null where link_id = $1`, [linkId])).rejects.toThrow(/append-only/);
    await expect(bed.rows('delete from contact_links where link_id = $1', [linkId])).rejects.toThrow(/append-only/);
  });

  it('counts contacts per channel in a window, those linked across two channels, and people by link or Customer Profile; counts only', async () => {
    const customerTask = await bed.taskOf(CUSTOMER);
    // A contact's conversation, copied from the WhatsApp one (the testbed has no web channel); `extra` overrides columns.
    const webContact = async (conversationKey: string, daysAgo: number, extra: Record<string, unknown> = {}) => {
      const [task, goal] = [randomUUID(), randomUUID()];
      await bed.rows(`with t as (
          insert into agent_tasks select * from jsonb_populate_record(null::agent_tasks, (select to_jsonb(t) from agent_tasks t where task_id = $1)
            || jsonb_build_object('task_id', $2::uuid, 'idempotency_key', $2::text, 'root_goal_id', $3::uuid, 'current_goal_id', $3::uuid)) returning task_id)
        insert into goals select * from jsonb_populate_record(null::goals, (select to_jsonb(g) from goals g where g.task_id = $1 and g.parent_goal_id is null)
          || jsonb_build_object('goal_id', $3::uuid, 'task_id', (select task_id from t)))`, [customerTask, task, goal]);
      await bed.rows(`insert into channel_conversation_bindings select * from jsonb_populate_record(null::channel_conversation_bindings,
        (select to_jsonb(b) from channel_conversation_bindings b where task_id = $1)
        || jsonb_build_object('binding_id', gen_random_uuid(), 'channel', 'web', 'conversation_key', $2::text, 'task_id', $3::uuid, 'created_at', clock_timestamp() - make_interval(days => $4::int))
        || $5::jsonb)`,
      [customerTask, conversationKey, task, daysAgo, JSON.stringify(extra)]);
      return task;
    };
    const notice = (address: string) => ({ notice_address: address, notice_address_at: new Date().toISOString() });
    await webContact(WEB.conversationKey, 0); // linked to CUSTOMER by the bridge code above
    const secondBrowser = await webContact('f'.repeat(64), 1);
    await webContact('b'.repeat(64), 20); // only in the 30-day window
    await store.linkTasks(secondBrowser, customerTask, 'el mismo cliente desde otro computador', 'oidc:camila');
    await webContact('c'.repeat(64), 2, notice('cliente@example.invalid')); // CUSTOMER again, by profile: not a second person
    await webContact('d'.repeat(64), 3, notice('otro@example.invalid')); // THIRD by profile only
    await webContact('e'.repeat(64), 3, { channel: 'whatsapp', recipient_ref: THIRD });

    const read = (query: string, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => api.app.inject({ method: 'GET', url: `/v1/contacts/channels${query}`, headers });
    const week = (await read('?days=7')).json();
    expect(week).toMatchObject({
      days: 7, channels: [{ channel: 'web', contacts: 4 }, { channel: 'whatsapp', contacts: 3 }], linked: [{ channels: ['web', 'whatsapp'], contacts: [2, 1] }],
      people: [{ channels: ['web', 'whatsapp'], people: 2, byLink: 1, byProfile: 1 }], profileMatch: 'ok',
    });
    expect((await read('')).json()).toMatchObject({ days: 30, channels: [{ channel: 'web', contacts: 5 }, { channel: 'whatsapp', contacts: 3 }], linked: [{ channels: ['web', 'whatsapp'], contacts: [2, 1] }] });
    expect(JSON.stringify(week)).not.toMatch(/[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-|5693333|example\.invalid|uc_000/); // no key, no task, no number, no email, no ref
    // Without Customer Profile: joined by links alone, and it says so.
    expect(await store.contactsByChannel(7)).toMatchObject({ people: [{ channels: ['web', 'whatsapp'], people: 1, byLink: 1, byProfile: 0 }], profileMatch: 'off' });
    expect(await store.contactsByChannel(7, () => Promise.reject(new Error('down')))).toMatchObject({ people: [{ people: 1 }], profileMatch: 'unavailable' });
    expect((await read('?days=7', {})).statusCode).toBe(422);
    expect((await read('?days=0')).statusCode).toBe(400);
    expect((await read('?days=32')).statusCode).toBe(400);
    cpAsked.length = 0; // the next test counts its own CP calls
  });
});

describe('customer of a conversation (Ventas customer record)', () => {
  it('a reader gets only the Customer Profile reference; the number never leaves R4', async () => {
    const [a, b] = [await bed.taskOf(CUSTOMER), await bed.taskOf(OTHER)];
    const read = (task: string, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => api.app.inject({ method: 'GET', url: `/v1/tasks/${task}/customer`, headers });
    expect((await read(a, {})).statusCode).toBe(422); // no reader credential: refused like /person
    const found = await read(a);
    expect(found.json()).toEqual({ status: 'found', customerRef: 'uc_0001', matchedBy: 'whatsapp' });
    expect(found.body).not.toContain(CUSTOMER.slice(-8));
    expect((await read(b)).json()).toEqual({ status: 'not_found', matchedBy: 'whatsapp' });
    expect(cpAsked).toEqual([`http://cp.test/v1/unified-customers/resolve?phone=${CUSTOMER}`, `http://cp.test/v1/unified-customers/resolve?phone=${OTHER}`]);
    expect((await read('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('an invoice number the customer wrote, or the seller typed, is resolved apart from the channel', async () => {
    const b = await bed.taskOf(OTHER);
    await bed.customer(OTHER, 'wamid.invoice.1', 'Hola, mi factura es la 204512 y no me llega');
    const read = (query = '') => api.app.inject({ method: 'GET', url: `/v1/tasks/${b}/customer${query}`, headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await read()).json()).toEqual({ status: 'not_found', matchedBy: 'whatsapp', invoice: { number: '204512', from: 'conversation', status: 'found', customerRef: 'uc_0002', source: 'web' } });
    expect((await read('?invoice=1002&source=pos')).json()).toMatchObject({ invoice: { number: '1002', from: 'seller', status: 'not_found' } });
    expect(cpAsked.at(-1)).toBe('http://cp.test/v1/unified-customers/resolve?invoice=1002&source=pos');
    expect((await read('?invoice=20451x')).statusCode).toBe(400);
    expect((await read('?invoice=1&source=sap')).statusCode).toBe(400);
  });
});
