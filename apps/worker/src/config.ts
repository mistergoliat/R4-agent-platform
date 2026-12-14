import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { workerIdSchema } from '@r4/contracts';
import { assertExecutionPolicy, type ExecutionPolicy } from '@r4/agent-kernel';
import { DEFAULT_MAX_RUN_FAILURE_RECOVERIES, TURN_GUARD_MODES, assertBuildRef, assertLeaseTiming, type TurnGuardMode } from '@r4/task-runtime';
import { contextCompilationPolicySchema, type ContextCompilationPolicyInput } from '@r4/context-compiler';

const int = (min: number) => z.coerce.number().int().min(min);

/**
 * Execution policy values are operator configuration with safety-net
 * defaults. Task budgets (bounded by agent ceilings) can only tighten them.
 */
const configSchema = z.object({
  R4_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection string'),
  R4_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  R4_DB_POOL_MAX: int(1).max(100).default(5),
  R4_WORKER_ID: workerIdSchema.optional(),
  R4_WORKER_LEASE_MS: int(100).default(30_000),
  R4_WORKER_HEARTBEAT_MS: int(10).default(10_000),
  R4_WORKER_POLL_MS: int(10).default(1_000),
  R4_EXEC_MAX_ITERATIONS: int(1).default(50),
  R4_EXEC_MAX_MODEL_CALLS: int(1).default(50),
  R4_EXEC_MAX_READ_CALLS: int(0).default(50),
  R4_EXEC_MAX_RUN_DURATION_MS: int(1).default(15 * 60_000),
  R4_EXEC_MODEL_CALL_TIMEOUT_MS: int(1).default(60_000),
  R4_EXEC_MAX_RUN_RECOVERIES: int(0).default(3),
  // ADR-028: new runs after consecutive recoverable run failures before a human takes over (finite).
  R4_EXEC_MAX_RUN_FAILURE_RECOVERIES: int(0).default(DEFAULT_MAX_RUN_FAILURE_RECOVERIES),
  // R4-D: write actions per task. 0 = this worker performs no writes unless the operator opts in.
  R4_EXEC_MAX_WRITE_ACTIONS: int(0).default(0),
  // R4-J4-R7-2 Turn Completion Guard: `observe` only records what it would do (first canary gate and rollback).
  R4_TURN_GUARD: z.enum(TURN_GUARD_MODES).default('enforce'),
  // R4-C2 context compilation policy (operator configuration).
  // Budget (ADR-015): unbounded by default — no R4-imposed limit. `fixed` requires R4_CONTEXT_MAX_TOKENS.
  R4_CONTEXT_BUDGET_MODE: z.enum(['unbounded', 'fixed']).default('unbounded'),
  R4_CONTEXT_MAX_TOKENS: int(1).optional(),
  R4_CONTEXT_RECENT_TURNS: int(1).default(20),
  R4_CONTEXT_COMPACTION_CHUNK: int(1).default(10),
  R4_CONTEXT_EXPIRED_EVIDENCE: z.enum(['include', 'exclude']).default('include'),
  // R4-I: immutable deployment reference (e.g. the deployed Git SHA), supplied by the deployment — never derived here.
  R4_BUILD_REF: z.string().optional(),
  // This process's share of the model provider account's requests per minute (rolling window). Unset or blank = unlimited.
  R4_MODEL_MAX_REQUESTS_PER_MINUTE: z.preprocess((v) => (v === '' ? undefined : v), int(1).max(100_000).optional()),
  // ADR-028 amendment 2: wait before the one retry of a model call the provider failed without an answer (5xx, transport). 0 = no retry.
  R4_MODEL_RETRY_DELAY_MS: int(0).max(60_000).default(2_000),
});

export interface WorkerConfig {
  readonly databaseUrl: string;
  readonly logLevel: z.infer<typeof configSchema>['R4_LOG_LEVEL'];
  readonly dbPoolMax: number;
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  readonly pollIntervalMs: number;
  readonly maxRunRecoveries: number;
  /** ADR-028: recovery runs after consecutive recoverable run failures; defaults to DEFAULT_MAX_RUN_FAILURE_RECOVERIES. */
  readonly maxRunFailureRecoveries?: number;
  /** R4-J4-R7-2: Turn Completion Guard mode; defaults to `enforce`. */
  readonly turnGuard?: TurnGuardMode;
  readonly execution: ExecutionPolicy;
  /** R4-C2: how the Context Compiler selects and bounds each model input. */
  readonly context: ContextCompilationPolicyInput;
  /**
   * (R4-I) Immutable deployment reference (`R4_BUILD_REF`), recorded as
   * `worker_presence.build_ref`. Diagnostic only: never part of
   * compatibility, readiness, leases or fencing. Absent ⇒ null.
   */
  readonly buildRef?: string | null;
  /** Requests per minute this process may start against the model provider (`R4_MODEL_MAX_REQUESTS_PER_MINUTE`). Absent ⇒ unlimited. */
  readonly modelMaxRequestsPerMinute?: number;
  /** Wait before the one retry of a failed provider call (`R4_MODEL_RETRY_DELAY_MS`). Absent or 0 ⇒ no retry. */
  readonly modelRetryDelayMs?: number;
}

/**
 * Default context policy (e.g. for sessions built without a platform): the
 * schema defaults, i.e. an unbounded budget. Equal to what an empty
 * environment yields, so both compile equivalent snapshots.
 */
export const DEFAULT_CONTEXT_POLICY: ContextCompilationPolicyInput = Object.freeze({ budget: { mode: 'unbounded' as const } });

/** Configuration comes only from the environment; invalid config fails the boot. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  if ((c.R4_CONTEXT_BUDGET_MODE === 'fixed') !== (c.R4_CONTEXT_MAX_TOKENS !== undefined)) {
    throw new Error('invalid configuration:\nR4_CONTEXT_MAX_TOKENS must be set exactly when R4_CONTEXT_BUDGET_MODE=fixed');
  }
  const config: WorkerConfig = {
    databaseUrl: c.R4_DATABASE_URL,
    logLevel: c.R4_LOG_LEVEL,
    dbPoolMax: c.R4_DB_POOL_MAX,
    workerId: c.R4_WORKER_ID ?? defaultWorkerId(),
    leaseDurationMs: c.R4_WORKER_LEASE_MS,
    heartbeatIntervalMs: c.R4_WORKER_HEARTBEAT_MS,
    pollIntervalMs: c.R4_WORKER_POLL_MS,
    maxRunRecoveries: c.R4_EXEC_MAX_RUN_RECOVERIES,
    maxRunFailureRecoveries: c.R4_EXEC_MAX_RUN_FAILURE_RECOVERIES,
    turnGuard: c.R4_TURN_GUARD,
    execution: {
      maxIterations: c.R4_EXEC_MAX_ITERATIONS,
      maxModelCalls: c.R4_EXEC_MAX_MODEL_CALLS,
      maxReadCapabilityCalls: c.R4_EXEC_MAX_READ_CALLS,
      maxRunDurationMs: c.R4_EXEC_MAX_RUN_DURATION_MS,
      modelCallTimeoutMs: c.R4_EXEC_MODEL_CALL_TIMEOUT_MS,
      maxWriteActions: c.R4_EXEC_MAX_WRITE_ACTIONS,
    },
    context: {
      budget: c.R4_CONTEXT_MAX_TOKENS === undefined ? { mode: 'unbounded' } : { mode: 'fixed', maxEstimatedTokens: c.R4_CONTEXT_MAX_TOKENS },
      expiredEvidence: c.R4_CONTEXT_EXPIRED_EVIDENCE,
      conversation: { recentTurns: c.R4_CONTEXT_RECENT_TURNS, compaction: { enabled: true, chunkTurns: c.R4_CONTEXT_COMPACTION_CHUNK } },
    },
    // Unset or blank ⇒ null (no build identity); anything else must be a bounded, log-safe reference.
    buildRef: c.R4_BUILD_REF?.trim() || null,
    ...(c.R4_MODEL_MAX_REQUESTS_PER_MINUTE === undefined ? {} : { modelMaxRequestsPerMinute: c.R4_MODEL_MAX_REQUESTS_PER_MINUTE }),
    modelRetryDelayMs: c.R4_MODEL_RETRY_DELAY_MS,
  };
  validateWorkerConfig(config);
  return config;
}

/** Cross-field rules, also applied to programmatic configuration. */
export function validateWorkerConfig(config: WorkerConfig): void {
  workerIdSchema.parse(config.workerId);
  if (config.buildRef !== undefined && config.buildRef !== null) {
    try {
      assertBuildRef(config.buildRef);
    } catch {
      // The value itself is never echoed: a misconfigured variable could hold something sensitive.
      throw new Error('invalid configuration:\nR4_BUILD_REF must be 1-64 characters [A-Za-z0-9._-], starting with a letter or digit');
    }
  }
  assertLeaseTiming({ leaseDurationMs: config.leaseDurationMs, heartbeatIntervalMs: config.heartbeatIntervalMs });
  assertExecutionPolicy(config.execution);
  const context = contextCompilationPolicySchema.safeParse(config.context);
  if (!context.success) throw new Error(`invalid context policy:\n${z.prettifyError(context.error)}`);
  if (!Number.isInteger(config.pollIntervalMs) || config.pollIntervalMs <= 0) {
    throw new Error('pollIntervalMs must be a positive integer');
  }
  // (R4-I) An idle worker renews its presence once per poll cycle: a cycle must fit twice into the freshness window (the lease duration).
  if (config.pollIntervalMs * 2 > config.leaseDurationMs) {
    throw new Error(`pollIntervalMs (${config.pollIntervalMs}) must be at most half of leaseDurationMs (${config.leaseDurationMs})`);
  }
  if (!Number.isInteger(config.maxRunRecoveries) || config.maxRunRecoveries < 0) {
    throw new Error('maxRunRecoveries must be a non-negative integer');
  }
  if (config.maxRunFailureRecoveries !== undefined && (!Number.isInteger(config.maxRunFailureRecoveries) || config.maxRunFailureRecoveries < 0)) {
    throw new Error('maxRunFailureRecoveries must be a non-negative integer');
  }
}

/** host:pid:random — unique per process, stable for its lifetime, log-safe. */
export function defaultWorkerId(): string {
  const host = hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64) || 'host';
  return `${/^[A-Za-z0-9]/.test(host) ? host : `w${host}`}:${process.pid}:${randomBytes(3).toString('hex')}`;
}
