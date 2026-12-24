import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, checkDatabaseReadiness, migrate, migrationStatus, type Pool } from '@r4/persistence-postgres';
import { createTestDatabase, openPool, type TestDatabase } from '../support/database.js';

// R4-J4-R7-4 R-9: 0013_conversation_binding_history (index) is the Core head, after ADR-041 0012.
const EXPECTED_MIGRATIONS = ['0001_initial_runtime_schema', '0002_execution_kernel', '0003_context_and_memory', '0004_governed_execution', '0005_temporal_human_runtime', '0007_governed_production', '0008_worker_presence', '0009_run_step_origin', '0010_platform_step_decisions', '0011_binding_identity_immutability', '0012_platform_fallback_outbound', '0013_conversation_binding_history', '0014_platform_notice_outbound', '0015_platform_notice_document', '0016_inbound_media', '0017_incident_triage', '0018_knowledge_entries', '0019_agent_drafts', '0020_agent_draft_variants', '0021_outbound_author_name', '0022_binding_presence', '0023_artifacts', '0025_artifact_proposals', '0026_artifact_proposal_resolution', '0027_artifact_version_base', '0028_artifact_facts', '0029_contact_gate', '0031_customer_feedback', '0032_session_transcripts', '0034_contact_links', '0036_step_model_telemetry', '0037_reply_first', '0038_reply_notice', '0039_conversation_retention', '0040_inbound_input_context', '0041_outbound_reply_buttons', '0042_binding_verified_account', '0043_data_use_permissions'];
const EXPECTED_TABLES = [
  'action_execution_attempts', 'action_executions', 'action_proposals', 'action_receipts',
  'agent_definitions',
  // ADR-054 (0019)
  'agent_draft_revisions', 'agent_drafts',
  'agent_run_steps', 'agent_runs', 'agent_task_transitions', 'agent_tasks',
  // ADR-058 (0023)
  'artifact_facts', 'artifact_proposal_events', 'artifact_proposals', 'artifact_signatures', 'artifact_versions',
  // R4-I (0007)
  'autonomy_control_events', 'autonomy_controls', 'channel_conversation_bindings', 'contact_bridge_codes', 'contact_decisions', 'contact_links', 'contact_opt_outs',
  'context_snapshot_items', 'context_snapshots',
  // ADR-067 (0031)
  'customer_feedback',
  // ADR-091 (0043)
  'data_use_permissions',
  'goal_transitions', 'goals', 'human_requests',
  // R4-I (0007)
  'inbound_events',
  // ADR-051 (0017)
  'incident_triage', 'incident_triage_events',
  // ADR-052 (0018)
  'knowledge_entries', 'knowledge_entry_events',
  'memory_entries', 'observations',
  // R4-I (0007)
  'outbound_delivery_attempts', 'outbound_delivery_events', 'outbound_documents', 'outbound_messages',
  'policy_decisions', 'r4_schema_migrations',
  // ADR-081 (0038)
  'reply_notices',
  // R4-E
  'schedules',
  // ADR-069 (0032)
  'session_transcripts',
  'task_inputs', 'task_terminal_intents', 'task_waits', 'temporal_events',
  // R4-I (0008)
  'worker_presence',
];

let db: TestDatabase;
let pool: Pool;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = openPool(db.url);
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('migrations from an empty database', () => {
  it('reports an empty database as not ready with all migrations pending', async () => {
    const status = await migrationStatus(pool);
    expect(status.applied).toEqual([]);
    expect(status.pending).toEqual(EXPECTED_MIGRATIONS);
    expect((await checkDatabaseReadiness(pool)).ok).toBe(false);
  });

  it('applies every migration to an empty database', async () => {
    const { applied } = await migrate(pool);
    expect(applied).toEqual(EXPECTED_MIGRATIONS);

    const tables = await pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(EXPECTED_TABLES);
    expect(await checkDatabaseReadiness(pool)).toMatchObject({ ok: true, reachable: true, pendingMigrations: [] });
  });

  it('is idempotent: re-running applies nothing', async () => {
    expect(await migrate(pool)).toEqual({ applied: [] });
  });

  it('serializes concurrent migrators', async () => {
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    expect(results.flatMap((r) => r.applied)).toEqual([]);
  });

  it('detects an applied migration whose file was edited', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r4-migrations-'));
    try {
      await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
      const file = join(dir, '0001_initial_runtime_schema.sql');
      await writeFile(file, `${await readFile(file, 'utf8')}\n-- sneaky edit\n`);
      expect((await migrationStatus(pool, dir)).modified).toEqual(['0001_initial_runtime_schema']);
      await expect(migrate(pool, { directory: dir })).rejects.toMatchObject({ code: 'migration_modified' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces key invariants at the database level, not only in code', async () => {
    const constraints = await pool.query<{ name: string }>(
      `select indexname as name from pg_indexes where schemaname = 'public'
       union all
       select conname as name from pg_constraint where connamespace = 'public'::regnamespace`,
    );
    const names = constraints.rows.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'agent_runs_one_active_per_task',
        'goals_one_root_per_task',
        'agent_tasks_idempotency_uq',
        'agent_tasks_root_goal_fk',
        'agent_tasks_current_goal_fk',
        // R4-C1
        'agent_tasks_lease_consistency',
        'agent_runs_termination_present',
        'agent_runs_termination_matches_status',
        'agent_run_steps_one_pending_per_run',
        'agent_run_steps_invocation_id_key',
        // R4-C2
        'agent_run_steps_context_snapshot_fk',
        'context_snapshots_run_id_iteration_attempt_key',
        'memory_entries_task_id_derivation_key_key',
      ]),
    );
  });
});
