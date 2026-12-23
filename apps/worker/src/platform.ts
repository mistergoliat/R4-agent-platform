import type { Logger } from 'pino';
import { PlatformError, systemClock, uuidV7Generator, type Clock, type IdGenerator } from '@r4/contracts';
import { AgentKernel } from '@r4/agent-kernel';
import { AgentRegistry } from '@r4/agent-registry';
import { ActionExecutor, type CapabilityRegistry } from '@r4/capability-runtime';
import { ContextCompiler, MemoryContextSource, platformContextSources, type ContextCompactor, type ContextSource, type SkillSetReader } from '@r4/context-compiler';
import { DefaultModelGateway, RequestRateLimiter, type ModelProvider } from '@r4/model-gateway';
import { createLogger } from '@r4/observability';
import {
  PostgresAgentDefinitionStore,
  PostgresExecutionStore,
  PostgresMemoryStore,
  PostgresObservationStore,
  PostgresWorkerPresenceStore,
  coreSchemaHead,
  createPool,
  migrationStatus,
  type Pool,
} from '@r4/persistence-postgres';
import { ActionPolicyEngine, DEFAULT_ACTION_POLICY, type ActionPolicyConfigurationInput } from '@r4/policy-engine';
import { ActionRuntime, ExecutionRuntime, TemporalRuntime, UNPROFILED_RUNTIME, assertBuildRef, workerCompatibility, type ServedAgents, type WorkerExecutionMode } from '@r4/task-runtime';
import { validateWorkerConfig, type WorkerConfig } from './config.js';
import { DurableKernelSession } from './session.js';
import { Reconciler } from './reconciliation.js';
import { Worker, type WorkerAdmission } from './worker.js';
import { WorkerPresence } from './presence.js';

/**
 * What a deployment plugs in. C1 ships no real model provider and no Core
 * capabilities: both are supplied by the composition that runs the worker.
 */
export interface WorkerBindings {
  readonly modelProvider: ModelProvider;
  readonly capabilities: CapabilityRegistry;
  /**
   * R4-C2. Without a compactor, conversation that exceeds the context budget
   * is dropped oldest-first; C2 ships only the deterministic one.
   */
  readonly compactor?: ContextCompactor;
  /** Additional context sources (e.g. domain state owned outside the Core), registered after the platform's. */
  readonly contextSources?: readonly ContextSource[];
  /** (ADR-085) The signed skill sets of the served agents. Absent ⇒ every agent runs with its definition's instructions. */
  readonly skills?: SkillSetReader;
  /**
   * R4-D: the deterministic action policy (typed rule set, versioned and
   * hashed). Defaults to the platform's conservative DEFAULT_ACTION_POLICY.
   */
  readonly actionPolicy?: ActionPolicyConfigurationInput;
  /**
   * (R4-I) Operational admission of new autonomous work (e.g. a production
   * kill switch), asked before every claim. Absent ⇒ always admitted.
   */
  readonly admission?: WorkerAdmission;
  /**
   * (R4-I) What this worker advertises in its durable presence. Absent ⇒
   * `test` mode, unprofiled: such a worker can never satisfy production
   * readiness. Only a composition that proved its mode declares it.
   */
  readonly presence?: WorkerPresenceBinding;
  /**
   * (R4-J4-R6) The agent definitions this composition can execute. The worker claims and reconciles only
   * tasks pinned to one of them; any other task stays durable and visible for a compatible worker or an
   * operator. Absent ⇒ every definition (unprofiled).
   */
  readonly servedAgents?: ServedAgents;
  /** (ADR-056 K3) Every consultation of the served agents is without pause, whatever the model wrote, and expires at `expiry` at the latest. */
  readonly consultationsWithoutPause?: { readonly expiry: (at: { readonly now: string; readonly latestInputAt: string | null }) => string };
}

export interface WorkerPresenceBinding {
  readonly executionMode: WorkerExecutionMode;
  /** Runtime profile version the worker composes (`<profile>@<version>`): half of its execution-contract compatibility. */
  readonly runtimeProfile: string;
  /** Diagnostic build/artifact reference, when the deployment supplies one. */
  readonly buildRef?: string | null;
}

export interface WorkerOverrides {
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** The process's own pool, shared by several platforms (ADR-089): whoever opened it closes it. Absent: one of its own. */
  readonly pool?: Pool;
}

export interface WorkerPlatform {
  readonly worker: Worker;
  readonly execution: ExecutionRuntime;
  readonly temporal: TemporalRuntime;
  readonly presence: WorkerPresence;
  readonly pool: Pool;
  readonly logger: Logger;
  /** Stops the worker (releasing its lease) and closes connections. */
  close(): Promise<void>;
}

/**
 * Composition root of the worker process. Independent of the API: it shares
 * only PostgreSQL. It never migrates and never registers agent definitions —
 * it resolves the pinned versions the API registered.
 */
export async function createWorkerPlatform(config: WorkerConfig, bindings: WorkerBindings, overrides: WorkerOverrides = {}): Promise<WorkerPlatform> {
  validateWorkerConfig(config);
  // R4-J4-R6 EV-2: a production worker must say which definitions it runs; unprofiled it would claim any task.
  if (bindings.presence?.executionMode === 'production' && bindings.servedAgents === undefined) {
    throw new PlatformError('precondition', 'served_agents_required', 'a production worker must declare servedAgents (the agent definitions its profile runs)');
  }
  const logger = overrides.logger ?? createLogger({ service: 'r4-worker', level: config.logLevel });
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? uuidV7Generator(clock);
  const pool = overrides.pool ?? createPool({ connectionString: config.databaseUrl, logger, applicationName: `r4-worker:${config.workerId}`.slice(0, 63), max: config.dbPoolMax });

  try {
    const status = await migrationStatus(pool);
    if (status.pending.length > 0 || status.modified.length > 0) {
      throw new PlatformError('unavailable', 'schema_not_current', `database schema is not current (pending: ${status.pending.join(', ') || 'none'}; modified: ${status.modified.join(', ') || 'none'}); run "npm run db:migrate"`);
    }

    const agents = new AgentRegistry({ store: new PostgresAgentDefinitionStore(pool), clock, logger });
    const observations = new PostgresObservationStore(pool);
    const store = new PostgresExecutionStore(pool);
    const execution = new ExecutionRuntime({ store, ids, clock, logger, maxRunRecoveries: config.maxRunRecoveries, ...(config.maxRunFailureRecoveries === undefined ? {} : { maxRunFailureRecoveries: config.maxRunFailureRecoveries }) });
    const temporal = new TemporalRuntime({ store, execution, ids, logger, ...(config.turnGuard ? { turnGuard: config.turnGuard } : {}), ...(bindings.consultationsWithoutPause ? { consultationsWithoutPause: bindings.consultationsWithoutPause } : {}) });
    // The only authority over effects: policy is evaluated inside the runtime's fenced transactions.
    const actions = new ActionRuntime({ store, authorizer: new ActionPolicyEngine(bindings.actionPolicy ?? DEFAULT_ACTION_POLICY), temporal, ids, clock, logger });
    const rateLimiter = config.modelMaxRequestsPerMinute === undefined ? {} : { rateLimiter: new RequestRateLimiter(config.modelMaxRequestsPerMinute) };
    logger.info({ event: 'model.rate_guard', maxRequestsPerMinute: config.modelMaxRequestsPerMinute ?? 'unlimited' }, 'model request-rate budget');
    const kernel = new AgentKernel({ gateway: new DefaultModelGateway({ provider: bindings.modelProvider, logger, ...rateLimiter, ...(config.modelRetryDelayMs ? { retryDelayMs: config.modelRetryDelayMs } : {}) }), logger });
    const memory = new PostgresMemoryStore(pool);
    const context = new ContextCompiler({
      sources: [...platformContextSources(bindings.skills ? { sets: bindings.skills, memory } : undefined), new MemoryContextSource(memory), ...(bindings.contextSources ?? [])],
      policy: config.context,
      compactor: bindings.compactor ?? null,
      logger,
    });

    // Published only by the loop's own progress — never before boot checks passed and the first cycle completed.
    const presence = new WorkerPresence({
      store: new PostgresWorkerPresenceStore(pool),
      identity: {
        workerId: config.workerId,
        executionMode: bindings.presence?.executionMode ?? 'test',
        compatibility: workerCompatibility(await coreSchemaHead(), bindings.presence?.runtimeProfile ?? UNPROFILED_RUNTIME),
        // The deployment's R4_BUILD_REF (config) wins over a composition-supplied ref; both are diagnostic only.
        buildRef: assertBuildRef(config.buildRef ?? bindings.presence?.buildRef ?? null),
      },
      freshForMs: config.leaseDurationMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      logger,
    });

    const worker = new Worker({
      workerId: config.workerId,
      execution,
      kernel,
      sessions: ({ lease }) =>
        new DurableKernelSession({ lease, execution, agents, capabilities: bindings.capabilities, observations, policy: config.execution, context, actions, temporal, ids, clock, logger }),
      leaseDurationMs: config.leaseDurationMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      pollIntervalMs: config.pollIntervalMs,
      // R4-E: due reconciliation of uncertain effects runs here (capabilities live in the worker), before any claim.
      reconciler: new Reconciler({ actions, executor: new ActionExecutor({ registry: bindings.capabilities, logger }), workerId: config.workerId, leaseDurationMs: config.leaseDurationMs, ...(bindings.servedAgents ? { served: bindings.servedAgents } : {}), logger }),
      ...(bindings.admission ? { admission: bindings.admission } : {}),
      ...(bindings.servedAgents ? { served: bindings.servedAgents } : {}),
      presence,
      logger: logger.child({ workerId: config.workerId }),
    });

    return {
      worker,
      execution,
      presence,
      pool,
      temporal,
      logger,
      async close() {
        await worker.stop();
        if (!overrides.pool) await pool.end();
      },
    };
  } catch (error) {
    if (!overrides.pool) await pool.end().catch(() => undefined);
    throw error;
  }
}
