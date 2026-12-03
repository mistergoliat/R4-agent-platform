import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresRetention } from '@r4/persistence-postgres';
import { SALES_RETENTION } from '@r4-sales/agent/production';
import { LiveOpsTestbed, say } from '../support/live-ops.js';

/**
 * (ADR-070) A real WhatsApp conversation through the Sales gateway, the worker and the delivery owner (local fake
 * provider, scripted model): after the holder's deletion request, neither the words nor the phone number are anywhere
 * in the database, whatever table the runtime wrote them to.
 */
const CUSTOMER = '56911113333';
const SECRET = 'RETENTION-LIVE-7f3a9c';
let bed: LiveOpsTestbed;

async function everything(): Promise<string> {
  const tables = await bed.rows<{ t: string }>(`select table_schema || '.' || table_name as t from information_schema.tables where table_schema in ('public', 'sales') and table_type = 'BASE TABLE'`);
  const parts: string[] = [];
  for (const { t } of tables) parts.push(...(await bed.rows<{ d: string }>(`select to_jsonb(x)::text as d from ${t} x`)).map((r) => r.d));
  return parts.join('\n');
}

beforeAll(async () => {
  bed = await LiveOpsTestbed.start({ allowlist: [CUSTOMER], autonomy: true });
});
afterAll(async () => {
  await bed.close();
});

describe('conversation retention over a real conversation (ADR-070)', { timeout: 60_000 }, () => {
  it('a deletion request leaves no customer text, no agent text and no phone number behind', async () => {
    bed.next(say(`Claro, anoto ${SECRET}.`));
    expect(await bed.customer(CUSTOMER, 'wamid.ret.1', `hola, mi dato es ${SECRET}`)).toMatchObject({ status: 200 });
    const taskId = await bed.taskOf(CUSTOMER);
    await bed.runAgent();
    await bed.deliver();
    expect(bed.provider.sends.map((s) => s.text)).toEqual([`Claro, anoto ${SECRET}.`]);
    const before = await everything();
    expect(before).toContain(SECRET);
    expect(before).toContain(CUSTOMER);

    const retention = new PostgresRetention(bed.pool, [SALES_RETENTION]);
    await expect(retention.redactConversationOf(taskId, { dryRun: false })).rejects.toMatchObject({ code: 'conversation_not_closed' });
    await bed.pool.query(`update channel_conversation_bindings set status = 'closed', closed_at = clock_timestamp(), closed_reason = 'holder_request' where task_id = $1`, [taskId]);
    expect(await retention.redactConversationOf(taskId, { dryRun: false })).toMatchObject({ channel: 'whatsapp', applied: true, conversations: 1 });

    const after = await everything();
    expect(after).not.toContain(SECRET);
    expect(after).not.toContain(CUSTOMER);
    // The turn is still counted, with its delivery, tokens and timing.
    const thread = await bed.store.thread(taskId);
    expect(thread.map((e) => [e.kind, e.text])).toEqual([['contact', null], ['agent', null]]);
    const [run] = await bed.rows<{ n: number }>('select count(*)::int as n from agent_runs where task_id = $1', [taskId]);
    expect(run!.n).toBeGreaterThan(0);
  });
});
