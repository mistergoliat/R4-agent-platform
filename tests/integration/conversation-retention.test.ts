import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORE_REDACTED_COLUMNS, PostgresContactLinks, PostgresProductionStore, PostgresRetention, type Pool, type PoolClient } from '@r4/persistence-postgres';
import { migrateSales } from '@r4-sales/agent';
import { SALES_RETENTION } from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * (ADR-070) Conversation retention against a real PostgreSQL with Core and Sales migrations: a conversation's customer
 * text is anonymized in place (every table that holds it), every other column is left as it was, a dry run changes
 * nothing, the channel filter holds and the append-only protection still refuses every other change.
 */

let db: TestDatabase;
let pool: Pool;
const j = (v: unknown) => JSON.stringify(v);
const hex = (s: string) => createHash('sha256').update(s).digest('hex');

async function ins(c: PoolClient, table: string, row: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(row);
  await c.query(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
}

async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (error) {
    await c.query('rollback');
    throw error;
  } finally {
    c.release();
  }
}

interface Seeded { readonly taskId: string; readonly bindingId: string; readonly channel: string; readonly key: string; readonly recipient: string; readonly secret: string; readonly notice: string }

/** One finished conversation whose every customer-content column carries `secret` (synthetic data only). */
async function seed(channel: string, options: { open?: boolean; handoffOpen?: boolean; linkTo?: Seeded } = {}): Promise<Seeded> {
  const secret = `SECRET-${channel}-${randomUUID()}`;
  const recipient = `contact-${randomUUID()}`;
  const notice = `${secret}@example.test`; // the email left for the reply notice (ADR-081)
  const key = hex(recipient);
  const [task, goal, agentGoal, binding, entry, input, run, snapshot, s1, s2, s3, obs, prop, dec, exe, att, rec, hr, out1, out2] = Array.from({ length: 20 }, () => randomUUID()) as [string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string];
  const now = new Date().toISOString();
  const common = { correlation_id: `c-${task}` };
  await tx(async (c) => {
    await ins(c, 'agent_tasks', { task_id: task, task_type: 'conversation', agent_id: 'probe', agent_version: 1, status: 'completed', root_goal_id: goal, current_goal_id: goal, requested_by_kind: 'service', requested_by_ref: 'test', input: j({ channel }), result: j({ summary: secret }), version: 1, created_at: now, updated_at: now, ...common });
    await ins(c, 'goals', { goal_id: goal, task_id: task, description: 'attend the conversation', success_criteria: ['answered'], status: 'active', origin: 'requester', version: 1, created_at: now, updated_at: now, ...common });
    await ins(c, 'goals', { goal_id: agentGoal, task_id: task, parent_goal_id: goal, description: `quote for ${secret}`, success_criteria: [secret], status: 'active', origin: 'agent', version: 1, created_at: now, updated_at: now, ...common });
    await ins(c, 'channel_conversation_bindings', { binding_id: binding, channel, conversation_key: key, account_ref: 'acct-1', recipient_ref: recipient, task_id: task, status: options.open ? 'open' : 'closed', closed_at: options.open ? null : now, closed_reason: options.open ? null : 'task_terminal', autonomy: 'autonomous', eligibility_reason: 'allowlisted', rollout_fingerprint: 'r', profile: 'probe@1', profile_fingerprint: 'p', last_inbound_at: now, notice_address: notice, notice_address_at: now });
    await ins(c, 'reply_notices', { notice_id: randomUUID(), binding_id: binding, task_id: task, absence_at: now, address: notice, status: 'sent', finished_at: now });
    await ins(c, 'memory_entries', { entry_id: entry, task_id: task, memory_type: 'CONVERSATIONAL', content: j({ text: secret }), occurred_at: now, recorded_at: now, sensitivity: 'NORMAL', recorded_by_kind: 'user', recorded_by_ref: `${channel}:${key.slice(0, 32)}`, ...common });
    await ins(c, 'task_inputs', { input_id: input, task_id: task, external_key: `evt-${input}`, source_ref: `channel:${channel}`, actor_kind: 'user', actor_ref: `${channel}:${key.slice(0, 32)}`, request_hash: hex(secret), memory_entry_id: entry, received_at: now, ...common });
    await ins(c, 'agent_runs', { run_id: run, task_id: task, sequence: 1, agent_id: 'probe', agent_version: 1, status: 'completed', termination_reason: 'completed', termination_code: 'completed', termination_message: '', model_calls: 2, input_tokens: 1200, output_tokens: 80, capability_calls: 1, result: j({ reply: secret }), version: 1, started_at: now, finished_at: now, created_at: now, updated_at: now, ...common });
    await ins(c, 'context_snapshots', { snapshot_id: snapshot, run_id: run, task_id: task, iteration: 1, attempt: 1, agent_id: 'probe', agent_version: 1, compiler_version: 'v1', policy_version: hex('p'), compiled_context: j({ messages: [secret] }), content_hash: hex(secret), input_fingerprint: hex('i'), estimated_tokens: 900, budget_mode: 'unbounded', created_at: now, ...common });
    await ins(c, 'context_snapshot_items', { snapshot_id: snapshot, position: 0, item_id: `memory:${entry}`, source_id: entry, kind: 'memory', authority: 'CONVERSATIONAL', freshness: 'fresh', sensitivity: 'NORMAL', decision: 'included', section: 'conversation', estimated_tokens: 10 });
    await ins(c, 'observations', { observation_id: obs, task_id: task, run_id: run, agent_id: 'probe', source_kind: 'capability', capability_id: 'catalog.search', invocation_id: randomUUID(), outcome: 'succeeded', payload: j({ status: 'ok', items: [secret] }), observed_at: now, provenance: j({ source: 'fixture' }), ...common });
    await ins(c, 'agent_run_steps', { step_id: s1, run_id: run, task_id: task, iteration: 1, lease_generation: 1, decision_type: 'respond', decision: j({ type: 'respond', content: secret }), outcome: 'recorded', input_tokens: 600, output_tokens: 40, context_snapshot_id: snapshot, created_at: now, completed_at: now, ...common });
    await ins(c, 'agent_run_steps', { step_id: s2, run_id: run, task_id: task, iteration: 2, lease_generation: 1, decision_type: 'read_capability', decision: j({ type: 'read_capability', capabilityId: 'catalog.search', arguments: { query: secret } }), outcome: 'observed', invocation_id: (await c.query('select invocation_id from observations where observation_id = $1', [obs])).rows[0].invocation_id, observation_id: obs, created_at: now, completed_at: now, ...common });
    await ins(c, 'agent_run_steps', { step_id: s3, run_id: run, task_id: task, iteration: 3, lease_generation: 1, decision_type: 'propose_action', decision: j({ type: 'propose_action', capabilityId: 'notify.email', arguments: { to: secret } }), outcome: 'recorded', created_at: now, completed_at: now, ...common });
    await ins(c, 'action_proposals', { proposal_id: prop, task_id: task, run_id: run, step_id: s3, iteration: 3, agent_id: 'probe', agent_version: 1, capability_id: 'notify.email', arguments: j({ to: secret }), lease_generation: 1, created_at: now, ...common });
    await ins(c, 'policy_decisions', { decision_id: dec, proposal_id: prop, task_id: task, run_id: run, agent_id: 'probe', agent_version: 1, capability_id: 'notify.email', capability_version: 1, risk_class: 'EXTERNAL_COMMUNICATION', outcome: 'allow', reason_code: 'allowed', rule: 'r', message: 'allowed by rule r', policy_id: 'p', policy_version: 1, policy_hash: hex('policy'), engine_version: 'e1', identity_assurance: 'none', lease_generation: 1, evaluated_at: now, ...common });
    const executionKey = `r4x_${hex(exe).slice(0, 32)}`;
    await ins(c, 'action_executions', { execution_id: exe, proposal_id: prop, policy_decision_id: dec, task_id: task, run_id: run, capability_id: 'notify.email', capability_version: 1, risk_class: 'EXTERNAL_COMMUNICATION', execution_key: executionKey, recovery_strategy: 'idempotent_replay', reconcile_supported: false, max_attempts: 1, initial_backoff_ms: 0, validated_arguments: j({ to: secret }), trusted_context: j({ contact: secret }), status: 'prepared', version: 1, created_at: now, updated_at: now, ...common });
    await ins(c, 'action_execution_attempts', { attempt_id: att, execution_id: exe, attempt_number: 1, kind: 'execute', worker_id: 'w1', lease_generation: 1, started_at: now, finished_at: now, outcome: 'applied', detail: j({ echo: secret }) });
    await ins(c, 'action_receipts', { receipt_id: rec, execution_id: exe, execution_key: executionKey, proposal_id: prop, task_id: task, run_id: run, capability_id: 'notify.email', capability_version: 1, status: 'succeeded', result: j({ sentTo: secret }), obtained_via: 'execute', attempt_id: att, attempt_number: 1, attempts: 1, replayed: false, executed_at: now, recorded_at: now, ...common });
    await ins(c, 'human_requests', { request_id: hr, task_id: task, run_id: run, kind: 'consultation', status: options.handoffOpen ? 'requested' : 'answered', payload: j({ question: secret, initiatedBy: 'agent', blocking: false }), created_at: now, updated_at: now, ...common });
    await ins(c, 'temporal_events', { event_id: randomUUID(), task_id: task, entity_id: hr, event_type: 'consultation.answered', occurred_at: now, actor_ref: 'operator-1', response_key: `rk-${hr}`, data: j({ content: secret, requestId: hr }), ...common });
    await ins(c, 'outbound_messages', { outbound_id: out1, origin: 'agent', response_step_id: s1, task_id: task, run_id: run, binding_id: binding, channel, idempotency_key: `k-${out1}`, content_sha256: hex(secret), status: 'delivered', profile: 'probe@1', ...common });
    await ins(c, 'outbound_messages', { outbound_id: out2, origin: 'operator', task_id: task, binding_id: binding, channel, idempotency_key: `k-${out2}`, content_sha256: hex(secret), body: secret, human_ref: 'operator-1', response_key: `op-${out2}`, author_name: 'Operator', resolution_note: secret, status: 'delivered', profile: 'probe@1', ...common });
    await c.query(`insert into outbound_documents (outbound_id, content_type, filename, sha256, byte_length, bytes) values ($1, 'application/pdf', 'quote.pdf', $2, octet_length(convert_to($3, 'UTF8')), convert_to($3, 'UTF8'))`, [out2, hex(secret), secret]);
    await ins(c, 'inbound_events', { inbound_id: randomUUID(), channel, provider_event_id: `failed-${task}`, status: 'failed', content_kind: 'text', content: secret, content_sha256: hex(secret), conversation_key: key, account_ref: 'acct-1', conversation_ref: recipient, failure_code: 'invalid', settled_at: now, ...common });
    await ins(c, 'customer_feedback', { task_id: task, channel, scope: 'conversation', value: 'mal', comment: secret, event_id: `fb-${task}`, occurred_at: now });
    await ins(c, 'contact_decisions', { source_ref: `follow-up:${task}`, purpose: 'quote_follow_up', channel, conversation_key: key, task_id: task, mode: 'observe', outcome: 'dropped', rule: 'quiet_hours', rules_version: 'v1', text: secret, template: j({ params: [secret] }) });
    await ins(c, 'session_transcripts', { task_id: task, channel, modality: 'voice', event_id: `call-${task}`, started_at: now, ended_at: now, lines: j([{ speaker: 'contact', text: secret }]) });
    if (options.linkTo) {
      const [a, b] = [[channel, key], [options.linkTo.channel, options.linkTo.key]].sort((x, y) => (`${x[0]}|${x[1]}` < `${y[0]}|${y[1]}` ? -1 : 1)) as [[string, string], [string, string]];
      await ins(c, 'contact_links', { a_channel: a[0], a_key: a[1], b_channel: b[0], b_key: b[1], method: 'operator', evidence: j({ taskIds: [task, options.linkTo.taskId] }), reason: `same person: ${secret}`, created_by: 'operator-1' });
    }
    await ins(c, 'sales.workspaces', { task_id: task, version: 1, state: j({ facts: { budget: secret }, delivery: { commune: 'Santiago' }, items: [{ itemKey: 'A1', quantity: 1 }] }), created_at: now, updated_at: now });
    await ins(c, 'sales.workspace_transitions', { execution_key: `wt-${task}`, task_id: task, outcome: 'applied', from_version: 0, to_version: 1, operations: j([{ op: 'record_fact', value: secret }]), changes: j([secret]), result: j({ note: secret }) });
    await ins(c, 'sales.quote_requests', { execution_key: `qr-${task}`, task_id: task, workspace_version: 1, selection: j([{ itemKey: 'A1' }]), delivery: j({ address: secret }) });
    await ins(c, 'sales.quote_autonomous_decisions', { execution_key: `q-${task}`, task_id: task, preview_id: hex(`pv-${task}`), outcome: 'authorized', reason_code: 'eligible', snapshot: j({ customer: { name: secret }, gross: 1000 }), limits: j({ max: 5000 }), measurements: j({ gross: 1000 }), quote_request: j({ customer: { email: secret }, promotion: { code: 'P1' }, lines: [{ itemKey: 'A1' }] }) });
    await ins(c, 'sales.quote_v2_requests', { execution_key: `q-${task}`, task_id: task, workspace_version: 1, request: j({ customer: { email: secret }, lines: [{ itemKey: 'A1', quantity: 1 }] }), request_sha256: hex(`req-${task}`) });
  });
  return { taskId: task, bindingId: binding, channel, key, recipient, secret, notice };
}

const TABLES = async (): Promise<string[]> =>
  (await pool.query<{ t: string }>(`select table_schema || '.' || table_name as t from information_schema.tables where table_schema in ('public', 'sales') and table_type = 'BASE TABLE' order by 1`)).rows.map((r) => r.t);

/** Every row of every table, as text. */
async function dump(): Promise<string> {
  const parts: string[] = [];
  for (const t of await TABLES()) parts.push((await pool.query<{ d: string | null }>(`select string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text) as d from ${t} x`)).rows[0]!.d ?? '');
  return parts.join('\n');
}

const REDACTED: Record<string, readonly string[]> = Object.fromEntries([
  ...Object.entries(CORE_REDACTED_COLUMNS).map(([t, cols]) => [`public.${t}`, cols]),
  ...Object.entries(SALES_RETENTION.columns),
]);

/** Every table with its declared redacted columns removed: what retention must never change. */
async function kept(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of await TABLES()) {
    if (t === 'public.session_transcripts') continue; // deleted, by design (ADR-069 D4)
    out[t] = (await pool.query<{ d: string | null }>(`select string_agg((to_jsonb(x) - $1::text[])::text, E'\\n' order by (to_jsonb(x) - $1::text[])::text) as d from ${t} x`, [REDACTED[t] ?? []])).rows[0]!.d ?? '';
  }
  return out;
}

const retention = () => new PostgresRetention(pool, [SALES_RETENTION]);

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  await pool.query(`insert into agent_definitions (agent_id, version, schema_version, display_name, description, instructions, task_types, capability_scopes, skills, model_requirements, context_policy, budgets, delegation_policy, content_hash, registered_at)
    values ('probe', 1, 1, 'Probe', 'probe', 'probe', '{conversation}', '{}', '{}', '{}', '{}', '{}', '{}', $1, now())`, [hex('probe')]);
});
afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('conversation retention (ADR-070)', () => {
  it('a dry run counts what it would anonymize and changes nothing', async () => {
    const c = await seed('instagram');
    const before = await dump();
    const batches = await retention().sweep({ channels: ['instagram'], dryRun: true, months: 0 });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ conversations: 1, applied: false });
    expect(batches[0]!.rows).toMatchObject({ memory_entries: 1, agent_run_steps: 3, outbound_messages: 1, channel_conversation_bindings: 1, reply_notices: 1, 'sales.quote_v2_requests': 1 });
    expect(await dump()).toBe(before);
    expect(before).toContain(c.secret);
    expect(before).toContain(c.notice);
  });

  it('anonymizes an expired conversation of the listed channel: its text and address are gone, every other column is unchanged', async () => {
    const web = await seed('web');
    const wa = await seed('whatsapp', { linkTo: web });
    const before = await kept();
    const batches = await retention().sweep({ channels: ['whatsapp'], dryRun: false, months: 0 });
    expect(batches.map((b) => b.conversations)).toEqual([1]);
    const rows = batches[0]!.rows;
    for (const t of [...Object.keys(CORE_REDACTED_COLUMNS), ...Object.keys(SALES_RETENTION.columns), 'session_transcripts']) expect(rows[t], t).toBeGreaterThan(0);
    // The redaction clears the notice email itself: nothing is left for the backfill of the same run.
    expect(rows).toMatchObject({ channel_conversation_bindings_backfill: 0, reply_notices_backfill: 0 });

    const after = await dump();
    expect(after).not.toContain(wa.secret);
    expect(after).not.toContain(wa.recipient);
    // The channel filter: the web conversation (also due) is untouched.
    expect(after).toContain(web.secret);
    expect(after).toContain(web.recipient);
    // Metrics: rows, ids, times, statuses, hashes, tokens and costs are exactly as before.
    expect(await kept()).toEqual(before);

    const [b] = (await pool.query('select recipient_ref, redacted_at, notice_address, notice_address_at from channel_conversation_bindings where binding_id = $1', [wa.bindingId])).rows;
    expect(b.recipient_ref).toBe(hex(wa.recipient));
    expect(b.redacted_at).not.toBeNull();
    expect(b).toMatchObject({ notice_address: null, notice_address_at: null });
    expect((await pool.query('select address from reply_notices where binding_id = $1', [wa.bindingId])).rows).toEqual([{ address: '[borrado]' }]);
    expect(after).not.toContain(wa.notice);
    expect(after).toContain(web.notice);
    const [doc] = (await pool.query('select bytes, purged_at from outbound_documents d join outbound_messages o using (outbound_id) where o.task_id = $1', [wa.taskId])).rows;
    expect(doc).toMatchObject({ bytes: null });
    expect(doc.purged_at).not.toBeNull();
    // Structural keys the console counts on survive; the marker says why the rest is gone.
    const steps = (await pool.query<{ decision: unknown }>(`select decision from agent_run_steps where task_id = $1 order by iteration`, [wa.taskId])).rows.map((r) => r.decision);
    expect(steps).toEqual([{ type: 'respond', redacted: 'retention' }, { type: 'read_capability', capabilityId: 'catalog.search', redacted: 'retention' }, { type: 'propose_action', capabilityId: 'notify.email', redacted: 'retention' }]);
    const [human] = (await pool.query('select payload from human_requests where task_id = $1', [wa.taskId])).rows;
    expect(human.payload).toEqual({ initiatedBy: 'agent', blocking: false, redacted: 'retention' });
    const [decision] = (await pool.query('select quote_request, measurements from sales.quote_autonomous_decisions where task_id = $1', [wa.taskId])).rows;
    expect(decision).toEqual({ quote_request: { promotion: { code: 'P1' }, lines: [{ itemKey: 'A1' }], redacted: 'retention' }, measurements: { gross: 1000 } });
    // The thread still lists every turn, without text (the operator's shows the fixed mark).
    const thread = await new PostgresProductionStore(pool).thread(wa.taskId);
    expect(thread.map((e) => [e.kind, e.text])).toEqual(expect.arrayContaining([['contact', null], ['agent', null], ['operator', '[borrado]']]));

    // Idempotent: nothing is due any more on that channel.
    expect(await retention().sweep({ channels: ['whatsapp'], dryRun: false, months: 0 })).toEqual([]);
    // Every channel (R4_RETENTION_CHANNELS unset): the web conversation goes too.
    expect((await retention().sweep({ channels: null, dryRun: false, months: 0 })).map((x) => x.conversations)).toEqual([2]); // web + the dry-run one
    expect(await dump()).not.toContain(web.secret);
  });

  it('is due only 12 months after the last message, with every binding closed, no open handoff and nothing left to send', async () => {
    const recent = await seed('facebook');
    const open = await seed('facebook', { open: true });
    const handoff = await seed('facebook', { handoffOpen: true });
    expect(await retention().sweep({ channels: ['facebook'], dryRun: true })).toEqual([]);
    const due = await retention().sweep({ channels: ['facebook'], dryRun: false, months: 0 });
    expect(due.map((b) => b.conversations)).toEqual([1]);
    const text = await dump();
    expect(text).not.toContain(recent.secret);
    expect(text).toContain(open.secret);
    expect(text).toContain(handoff.secret);
  });

  it('a holder request anonymizes the whole conversation now, only once the case is closed; access returns it before', async () => {
    const c = await seed('whatsapp', { open: true });
    const r = retention();
    expect(JSON.stringify(await r.exportConversationOf(c.taskId))).toContain(c.secret);
    await expect(r.redactConversationOf(c.taskId, { dryRun: false })).rejects.toMatchObject({ code: 'conversation_not_closed' });
    await pool.query(`update channel_conversation_bindings set status = 'closed', closed_at = clock_timestamp(), closed_reason = 'holder_request' where binding_id = $1`, [c.bindingId]);
    const preview = await r.redactConversationOf(c.taskId, { dryRun: true });
    expect(preview).toMatchObject({ channel: 'whatsapp', applied: false, conversations: 1 });
    expect(await dump()).toContain(c.secret);
    expect(await r.redactConversationOf(c.taskId, { dryRun: false })).toMatchObject({ applied: true, conversations: 1 });
    expect(await dump()).not.toContain(c.secret);
    expect(JSON.stringify(await r.exportConversationOf(c.taskId))).not.toContain(c.secret);
    await expect(r.redactConversationOf(c.taskId, { dryRun: false })).rejects.toMatchObject({ code: 'conversation_already_redacted' });
    await expect(r.redactConversationOf(randomUUID(), { dryRun: false })).rejects.toMatchObject({ code: 'conversation_not_found' });
  });

  it('nothing is ever sent to an anonymized conversation', async () => {
    const c = await seed('whatsapp');
    await retention().redactConversationOf(c.taskId, { dryRun: false });
    const id = randomUUID();
    await pool.query(`insert into outbound_messages (outbound_id, origin, task_id, binding_id, channel, idempotency_key, content_sha256, body, human_ref, response_key, status, profile, correlation_id)
      values ($1, 'operator', $2, $3, 'whatsapp', $4, $5, 'hello', 'operator-1', $4, 'pending', 'probe@1', 'c')`, [id, c.taskId, c.bindingId, `late-${id}`, hex('hello')]);
    const claim = await new PostgresProductionStore(pool).claimNextOutbound({
      owner: 'gw', channels: ['whatsapp'], leaseMs: 10_000, holdRecheckMs: 10, customerWindowMs: () => null, deniedNow: () => false, decide: () => ({ kind: 'dispatch' }),
    });
    expect(claim).toMatchObject({ kind: 'cancelled', reason: 'conversation_closed' });
  });

  it('a later run clears the notice email left on a conversation redacted before it was, even with nothing due; a redacted binding never yields it', async () => {
    const c = await seed('web');
    await retention().redactConversationOf(c.taskId, { dryRun: false });
    // What a redaction before the fix left behind (the binding trigger does not guard these columns, nor any reply_notices trigger).
    await pool.query('update channel_conversation_bindings set notice_address = $2, notice_address_at = clock_timestamp() where binding_id = $1', [c.bindingId, c.notice]);
    await pool.query('update reply_notices set address = $2 where binding_id = $1', [c.bindingId, c.notice]);
    expect(await new PostgresContactLinks(pool).keyOfTask(c.taskId)).toEqual({ channel: 'web', phone: null, email: null });

    const before = await dump();
    expect(before).toContain(c.notice);
    const preview = await retention().sweep({ channels: ['web'], dryRun: true });
    expect(preview).toEqual([{ conversations: 0, applied: false, rows: expect.objectContaining({ channel_conversation_bindings: 0, reply_notices: 0, channel_conversation_bindings_backfill: 1, reply_notices_backfill: 1 }) }]);
    expect(await dump()).toBe(before);
    expect(await retention().sweep({ channels: ['whatsapp'], dryRun: false })).toEqual([]); // the channel filter holds
    expect(await dump()).toBe(before);

    expect(await retention().sweep({ channels: ['web'], dryRun: false })).toEqual([{ ...preview[0], applied: true }]);
    expect(await dump()).not.toContain(c.notice);
    expect((await pool.query('select notice_address, notice_address_at from channel_conversation_bindings where binding_id = $1', [c.bindingId])).rows).toEqual([{ notice_address: null, notice_address_at: null }]);
    expect((await pool.query('select address from reply_notices where binding_id = $1', [c.bindingId])).rows).toEqual([{ address: '[borrado]' }]);
    expect(await retention().sweep({ channels: null, dryRun: false })).toEqual([]); // idempotent
  });
});

describe('append-only protection still refuses every other change (ADR-070 D3)', () => {
  let c: Seeded;
  let redacted: Seeded;
  beforeAll(async () => {
    c = await seed('web');
    redacted = await seed('web');
    await retention().redactConversationOf(redacted.taskId, { dryRun: false });
  });

  const refused = async (sql: string, params: unknown[], withFlag = true) => {
    const outcome = await tx(async (x) => {
      if (withFlag) await x.query(`set local r4.redaction = 'retention'`);
      return (await x.query(sql, params)).rowCount;
    }).then((rows) => `applied to ${rows} rows`, (error: { code?: string }) => error.code);
    expect(outcome, sql).toMatch(/^(55000|23514)$/);
  };

  it('without the retention flag, even the exact redaction is refused', async () => {
    await refused(`update memory_entries set content = '{"redacted":"retention"}' where task_id = $1`, [c.taskId], false);
    await refused(`update action_proposals set arguments = '{"redacted":"retention"}' where task_id = $1`, [c.taskId], false);
    await refused(`update sales.quote_v2_requests set request = request - 'customer' || '{"redacted":"retention"}' where task_id = $1`, [c.taskId], false);
    await refused(`update channel_conversation_bindings set recipient_ref = encode(sha256(convert_to(recipient_ref, 'UTF8')), 'hex'), redacted_at = now() where binding_id = $1`, [c.bindingId], false);
  });

  it('with the flag, only content may change, and only towards the marker', async () => {
    const cases: [string, unknown[]][] = [
      [`update memory_entries set content = '{"text":"forged"}' where task_id = $1`, [c.taskId]],
      [`update memory_entries set occurred_at = occurred_at - interval '1 day' where task_id = $1`, [c.taskId]],
      [`update memory_entries set content = '{"redacted":"retention"}', recorded_by_ref = 'x' where task_id = $1`, [c.taskId]],
      [`delete from memory_entries where task_id = $1`, [c.taskId]],
      [`update action_proposals set arguments = '{"redacted":"retention","injected":true}' where task_id = $1`, [c.taskId]],
      [`update action_executions set capability_id = 'other', validated_arguments = '{"redacted":"retention"}' where task_id = $1`, [c.taskId]],
      [`update action_receipts set status = 'failed', result = null where task_id = $1`, [c.taskId]],
      [`update observations set capability_id = 'other' where task_id = $1`, [c.taskId]],
      [`update context_snapshot_items set kind = 'x' where snapshot_id in (select snapshot_id from context_snapshots where task_id = $1)`, [c.taskId]],
      [`update policy_decisions set message = '[borrado]' where task_id = $1`, [c.taskId]],
      [`update task_inputs set external_key = '[borrado]' where task_id = $1`, [c.taskId]],
      [`update temporal_events set event_type = 'x' where task_id = $1`, [c.taskId]],
      [`update human_requests set status = 'cancelled', payload = '{"redacted":"retention"}' where task_id = $1`, [c.taskId]],
      [`update goals set status = 'achieved', description = '[borrado]' where task_id = $1 and origin = 'agent'`, [c.taskId]],
      [`update goal_transitions set kind = 'achieved' where task_id = $1`, [c.taskId]],
      [`update customer_feedback set value = 'bien' where task_id = $1`, [c.taskId]],
      [`update contact_decisions set outcome = 'send' where task_id = $1`, [c.taskId]],
      [`update channel_conversation_bindings set recipient_ref = 'someone-else', redacted_at = now() where binding_id = $1`, [c.bindingId]],
      [`update channel_conversation_bindings set redacted_at = null where binding_id = $1`, [redacted.bindingId]],
      [`update channel_conversation_bindings set redacted_at = now() where binding_id = $1`, [redacted.bindingId]],
      [`delete from channel_conversation_bindings where binding_id = $1`, [c.bindingId]],
      [`update sales.quote_v2_requests set request_sha256 = $2 where task_id = $1`, [c.taskId, hex('forged')]],
      [`update sales.quote_v2_requests set request = '{"redacted":"retention","lines":[]}' where task_id = $1`, [c.taskId]],
      [`update sales.quote_autonomous_decisions set measurements = '{}' where task_id = $1`, [c.taskId]],
      [`update sales.workspace_transitions set to_version = 2, operations = '[]' where task_id = $1`, [c.taskId]],
      [`delete from sales.quote_v2_requests where task_id = $1`, [c.taskId]],
    ];
    for (const [sql, params] of cases) await refused(sql, params);
  });

  it('an open binding is never redacted', async () => {
    const open = await seed('web', { open: true });
    await refused(`update channel_conversation_bindings set recipient_ref = encode(sha256(convert_to(recipient_ref, 'UTF8')), 'hex'), redacted_at = now() where binding_id = $1`, [open.bindingId]);
  });
});
