import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { PlatformError, systemClock, uuidV7Generator, type Clock, type IdGenerator } from '@r4/contracts';
import { AgentRegistry, loadAgentDefinitionsFromDirectory } from '@r4/agent-registry';
import { createLogger } from '@r4/observability';
import {
  PostgresAgentDefinitionStore,
  PostgresTaskRuntimeStore,
  PostgresExecutionStore,
  PostgresProductionStore,
  PostgresConsoleReads,
  PostgresIncidents,
  PostgresContactLinks,
  PostgresContactStore,
  PostgresFeedback,
  PostgresTranscripts,
  PostgresInsights,
  PostgresAgentDrafts,
  PostgresKnowledge,
  PostgresArtifacts,
  PostgresArtifactFacts,
  checkDatabaseReadiness,
  createPool,
  migrationStatus,
  type Pool,
} from '@r4/persistence-postgres';
import { TaskRuntime, ExecutionRuntime, TemporalRuntime } from '@r4/task-runtime';
import { AutonomyControls, ProductionOperator } from '@r4/live-ops';
import { buildApp, type ReadinessReport, type AppDependencies, type QaReads } from './app.js';
import type { ApiConfig } from './config.js';
import type { PrincipalResolver } from './principal.js';
import { createServiceReader } from './service-reader.js';
import { createConsoleOperatorContext } from './console-operator.js';
import { createCustomerRefLookup, createProfileOf } from './customer-ref.js';
import { toContactActivity } from './contact-activity.js';

export interface Platform {
  readonly app: FastifyInstance;
  readonly pool: Pool;
  readonly tasks: TaskRuntime;
  readonly temporal: TemporalRuntime;
  readonly agents: AgentRegistry;
  /** (R4-I) Operator plane of production conversations. */
  readonly production: ProductionOperator;
  readonly logger: Logger;
  close(): Promise<void>;
}

export interface PlatformOverrides {
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  readonly principal?: PrincipalResolver;
  readonly humanContext?: AppDependencies['humanContext'];
  readonly serviceReader?: AppDependencies['serviceReader'];
  /** Tests: the fetch the Customer Profile lookup uses. */
  readonly customerProfileFetch?: typeof fetch;
}

/**
 * Composition root. Wires durable stores and runtime services. Everything
 * required to resume after a restart lives in PostgreSQL; this function holds
 * no state beyond connections and immutable configuration.
 */
export async function createPlatform(config: ApiConfig, overrides: PlatformOverrides = {}): Promise<Platform> {
  const logger = overrides.logger ?? createLogger({ service: 'r4-api', level: config.logLevel });
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? uuidV7Generator(clock);
  // ADR-050: built before connecting, so a malformed key or operators file fails the boot.
  const humanContext = overrides.humanContext ?? createConsoleOperatorContext({ key: config.consoleOperatorKey, operatorsFile: config.consoleOperatorsFile, deskKey: config.deskOperatorKey, deskOperatorsFile: config.deskOperatorsFile, clock });
  const pool = createPool({ connectionString: config.databaseUrl, logger, applicationName: 'r4-api', max: config.dbPoolMax });
  // ADR-080 D1: a small second pool on the QA database, opened with a SELECT-only role. Nothing of the Core runs on it.
  const qaPool = config.qaDatabaseUrl ? createPool({ connectionString: config.qaDatabaseUrl, logger, applicationName: 'r4-api-qa', max: 2 }) : null;

  try {
    // Schema changes are explicit (`npm run db:migrate`); the API never migrates implicitly.
    const status = await migrationStatus(pool);
    if (status.pending.length > 0 || status.modified.length > 0) {
      throw new PlatformError('unavailable', 'schema_not_current', `database schema is not current (pending: ${status.pending.join(', ') || 'none'}; modified: ${status.modified.join(', ') || 'none'}); run "npm run db:migrate"`);
    }

    const agents = new AgentRegistry({ store: new PostgresAgentDefinitionStore(pool), clock, logger });
    const loaded = await loadAgentDefinitionsFromDirectory(config.agentDefinitionsDir);
    await agents.sync(loaded.map((entry) => entry.definition));

    const tasks = new TaskRuntime({ store: new PostgresTaskRuntimeStore(pool), agents, ids, clock, logger });
    const executionStore = new PostgresExecutionStore(pool);
    const execution = new ExecutionRuntime({ store: executionStore, ids, clock, logger, maxRunRecoveries: 0 });
    const temporal = new TemporalRuntime({ store: executionStore, execution, ids, logger });
    const productionStore = new PostgresProductionStore(pool);
    const production = new ProductionOperator({ store: productionStore, temporal, controls: new AutonomyControls({ store: productionStore, logger }), ids, logger });

    // ADR-080 D4: QA never decides readiness; it is reported apart, and a slow QA (the pool waits 5 s to connect) is
    // cut at 1 s so /ready stays fast for probes with short timeouts.
    const qaState = async (): Promise<'absent' | 'ok' | 'unreachable'> => {
      if (!qaPool) return 'absent';
      let timer: NodeJS.Timeout | undefined;
      const slow = new Promise<'unreachable'>((resolve) => { timer = setTimeout(() => resolve('unreachable'), 1_000); });
      const probe = qaPool.query('select 1').then(() => 'ok' as const, () => 'unreachable' as const);
      return Promise.race([probe, slow]).finally(() => clearTimeout(timer));
    };
    const readiness = async (): Promise<ReadinessReport> => {
      const database = await checkDatabaseReadiness(pool);
      return {
        ready: database.ok,
        checks: {
          database: { ok: database.ok, reachable: database.reachable, pendingMigrations: database.pendingMigrations, modifiedMigrations: database.modifiedMigrations },
          agentDefinitions: { ok: true, loaded: loaded.length },
          qa: await qaState(),
        },
      };
    };

    const serviceReader = overrides.serviceReader ?? createServiceReader(config.serviceReaderTokenSha256);
    const contact = new PostgresContactStore(pool);
    const contactActivityReader = createServiceReader(config.contactActivityTokenSha256, 'R4_CONTACT_ACTIVITY_TOKEN_SHA256');
    const incidents = new PostgresIncidents(pool, clock);
    const contactLinks = new PostgresContactLinks(pool);
    const customerRef = config.customerProfile
      ? createCustomerRefLookup({ ...config.customerProfile, keyOf: (taskId) => contactLinks.keyOfTask(taskId), textsOf: (taskId) => contactLinks.contactTextsOfTask(taskId), ...(overrides.customerProfileFetch ? { fetch: overrides.customerProfileFetch } : {}) }) : undefined;
    const profileOf = config.customerProfile ? createProfileOf({ ...config.customerProfile, ...(overrides.customerProfileFetch ? { fetch: overrides.customerProfileFetch } : {}) }) : undefined;
    const app = buildApp({ logger, tasks, agents, readiness, temporal, production, consoleReads: new PostgresConsoleReads(pool, clock), incidents, feedback: new PostgresFeedback(pool, clock), contactLinks, ...(customerRef ? { customerRef } : {}), ...(profileOf ? { profileOf } : {}), contact, transcripts: new PostgresTranscripts(pool),
      insights: new PostgresInsights(pool, clock, incidents), knowledge: new PostgresKnowledge(pool), drafts: new PostgresAgentDrafts(pool), artifacts: new PostgresArtifacts(pool), facts: new PostgresArtifactFacts(pool),
      ...(qaPool ? { qa: qaReads(qaPool, clock, logger) } : {}),
      ...(serviceReader ? { serviceReader } : {}),
      ...(contactActivityReader ? { contactActivity: { allowed: contactActivityReader, read: async (days: number) => toContactActivity(days, await contact.activity(days)) } } : {}),
      ...(humanContext ? { humanContext } : {}),
      ...(config.anonymousWrites ? { anonymousWrites: config.anonymousWrites } : {}),
      ...(overrides.principal ? { principal: overrides.principal } : {}) });
    await app.ready();

    return {
      app,
      pool,
      tasks,
      temporal,
      agents,
      production,
      logger,
      async close() {
        await app.close();
        await pool.end();
        await qaPool?.end();
      },
    };
  } catch (error) {
    await pool.end().catch(() => undefined);
    await qaPool?.end().catch(() => undefined);
    throw error;
  }
}

/**
 * ADR-080 D2: the six conversation reads on the QA pool, with the same read classes production uses. A failure that is
 * not the platform's own answer (not found, validation) means QA is unavailable: 503, production untouched. The trial
 * chat (ADR-089) serves the same reads over its own database.
 */
export function qaReads(qaPool: Pool, clock: Clock, logger: Logger): QaReads {
  const tasks = new PostgresTaskRuntimeStore(qaPool);
  const production = new PostgresProductionStore(qaPool);
  const reads = new PostgresConsoleReads(qaPool, clock);
  const guard = <T>(read: Promise<T>): Promise<T> =>
    read.catch((error: unknown) => {
      if (error instanceof PlatformError) throw error;
      logger.warn({ err: { message: (error as Error).message, code: (error as { code?: string }).code } }, 'qa read failed');
      throw new PlatformError('unavailable', 'qa_unavailable', 'the QA database is not available');
    });
  const found = <T>(value: T | null | undefined, what: string, id: string): T => {
    if (value == null) throw new PlatformError('not_found', `${what}_not_found`, `${what} ${id} not found`);
    return value;
  };
  return {
    conversations: (limit = 100) => guard(production.conversations(Math.min(Math.max(limit, 1), 500))),
    task: (taskId) => guard(tasks.getTaskView(taskId)).then((view) => found(view, 'task', taskId)),
    thread: async (taskId, after) => {
      const all = await guard(production.thread(taskId));
      return { entries: after ? all.filter((e) => e.cursor > after) : all, cursor: all.at(-1)?.cursor ?? after ?? null };
    },
    outboundForTask: (taskId) => guard(production.outboundForTask(taskId)),
    run: (runId) => guard(tasks.getRun(runId)).then((run) => found(run, 'run', runId)),
    runSteps: (runId) => guard(reads.runSteps(runId)),
  };
}
