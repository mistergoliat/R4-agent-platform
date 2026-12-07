/** What the redaction runs on: the Core retention transaction's client (structural: the pack never imports Core persistence). */
interface RetentionClient {
  query(sql: string, values: unknown[]): Promise<{ rowCount: number | null }>;
}

const M = `'{"redacted":"retention"}'::jsonb`;

/** Per Sales table ($1: the conversation's task ids). Quote requests lose their `customer`; lines, totals and measurements stay. */
const STATEMENTS: readonly (readonly [string, string])[] = [
  ['sales.workspaces', `update sales.workspaces set state = r4_retention_redact(state, array['items']) where task_id = any($1::uuid[])`],
  ['sales.workspace_transitions', `update sales.workspace_transitions set operations = '[]', changes = '[]', result = ${M} where task_id = any($1::uuid[])`],
  ['sales.quote_requests', `update sales.quote_requests set delivery = ${M} where task_id = any($1::uuid[])`],
  ['sales.quote_v2_requests', `update sales.quote_v2_requests set request = (request - 'customer') || ${M} where task_id = any($1::uuid[])`],
  ['sales.quote_autonomous_decisions', `update sales.quote_autonomous_decisions
      set snapshot = case when snapshot is null then null else (snapshot - 'customer') || ${M} end,
          quote_request = case when quote_request is null then null else (quote_request - 'customer') || ${M} end
    where task_id = any($1::uuid[]) and (snapshot is not null or quote_request is not null)`],
];

/** (ADR-070 D2) The Sales pack's customer content, anonymized with the conversation's Core rows (same transaction); a Core `RetentionPack`. */
export const SALES_RETENTION = {
  columns: {
    'sales.workspaces': ['state'],
    'sales.workspace_transitions': ['operations', 'changes', 'result'],
    'sales.quote_requests': ['delivery'],
    'sales.quote_v2_requests': ['request'],
    'sales.quote_autonomous_decisions': ['snapshot', 'quote_request'],
  },
  async redact(client: RetentionClient, taskIds: readonly string[]): Promise<Record<string, number>> {
    const rows: Record<string, number> = {};
    for (const [table, sql] of STATEMENTS) rows[table] = (await client.query(sql, [taskIds])).rowCount ?? 0;
    return rows;
  },
};
