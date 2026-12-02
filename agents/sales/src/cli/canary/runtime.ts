import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from 'pino';
import { createPlatform, registerAgentDefinitions } from '@r4/api';
import { PlatformError, systemClock, uuidV7Generator, type Clock } from '@r4/contracts';
import type { CatalogPort, QuoteV2Service, ShippingService } from '@r4-adapters/domains';
import {
  AutonomyControls,
  ChannelIngress,
  DeliveryDispatcher,
  OutboundDeliveryRuntime,
  ProductionConfigError,
  conversationKey,
  declaredExecutionMode,
  loadProductionConfig,
  profileLabel,
  rolloutEligibility,
  type IngestOutcome,
  type ProductionConfig,
  type ProductionProfile,
  type ProductionSecrets,
} from '@r4/live-ops';
import type { ModelProvider } from '@r4/model-gateway';
import { PostgresKnowledge, PostgresObservationStore, PostgresProductionStore, createPool, migrate, migrationStatus, type Pool } from '@r4/persistence-postgres';
import { createSchedulerPlatform, type SchedulerConfig, type SchedulerPlatform } from '@r4/scheduler';
import { createWorkerPlatform, type WorkerConfig, type WorkerPlatform } from '@r4/worker';
import { SALES_AGENT_DIR, SALES_MIGRATIONS_DIR, isSalesCandidateDefinition, loadSalesAgentDefinition } from '../../definition.js';
import { SALES_AGENT_ID } from '../../ids.js';
import { migrateSales } from '../../migrate.js';
import { SALES_HUMAN_REQUEST_NOTICE_PROFILES, SALES_HUMAN_REQUEST_NOTICE_TEXT, SALES_RUN_FAILURE_FALLBACK_TEXT, composeSalesProductionWorker, loadPromotionalQuotes, loadQuoteRecovery, salesConversationTaskFactory, type SalesProductionWorkerOptions } from '../../production/composition.js';
import { SALES_PRODUCTION_PROFILE_V4 } from '../../production/profile-v4.js';
import { SALES_PRODUCTION_PROFILE_V5, isAutonomousQuoteProfile } from '../../production/profile-v5.js';
import { SALES_PRODUCTION_PROFILE_V6, isConfirmedIntentProfile } from '../../production/profile-v6.js';
import { SALES_PRODUCTION_PROFILE_V7 } from '../../production/profile-v7.js';
import { SALES_PRODUCTION_PROFILE_V8, isCustomerIdentityProfile, salesProductionAgentVersion } from '../../production/profile-v8.js';
import { canaryIngressInspector } from '../../production/gateway-identity.js';
import { IDENTITY_VERIFICATION_MIGRATIONS_DIR, migrateIdentityVerification } from '@r4-adapters/identity-verification';
import { loadAutonomousQuoteLimits, loadAutonomousQuoteLimitsV6, type AutonomousQuoteLimits, type AutonomousQuoteLimitsV6 } from '../../capabilities/autonomy-limits.js';
import { loadQuoteParityGuard, type QuoteParityGuard } from '../../capabilities/parity-guard.js';
import type { ApprovalInspection } from '../../production/approvals.js';
import { SALES_PRODUCTION_PROFILE_V12, assertF1CanaryWriteCeiling, isF1CanaryProfile } from '../../production/profile-v12.js';
import { SALES_PRODUCTION_PROFILE_V14 } from '../../production/profile-v14.js';
import { SALES_PRODUCTION_PROFILE_V16 } from '../../production/profile-v16.js';
import { SALES_PRODUCTION_PROFILE_V17 } from '../../production/profile-v17.js';
import { SALES_PRODUCTION_PROFILE_V18 } from '../../production/profile-v18.js';
import { SALES_PRODUCTION_PROFILE_V19 } from '../../production/profile-v19.js';
import { SALES_PRODUCTION_PROFILE_V20 } from '../../production/profile-v20.js';
import { SALES_PRODUCTION_PROFILE_V21 } from '../../production/profile-v21.js';
import { SALES_PRODUCTION_PROFILE_V22 } from '../../production/profile-v22.js';
import { SALES_PRODUCTION_PROFILE_V23 } from '../../production/profile-v23.js';
import { SALES_PRODUCTION_PROFILE_V24 } from '../../production/profile-v24.js';
import { SALES_PRODUCTION_PROFILE_V25 } from '../../production/profile-v25.js';
import { SALES_PRODUCTION_PROFILE_V26 } from '../../production/profile-v26.js';
import { SALES_PRODUCTION_PROFILE_V27 } from '../../production/profile-v27.js';
import { SALES_PRODUCTION_PROFILE_V28 } from '../../production/profile-v28.js';
import { SALES_PRODUCTION_PROFILE_V29 } from '../../production/profile-v29.js';
import { SALES_PRODUCTION_PROFILE_V30 } from '../../production/profile-v30.js';
import { SALES_PRODUCTION_PROFILE_V31 } from '../../production/profile-v31.js';
import { isQuoteLaneProfile, isSalesLaneProfile } from '../../production/profile-v15.js';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { openApprovalInspection } from '../approval-inspection.js';
import { CaptureOutboundAdapter, SYNTHETIC_ACCOUNT, SYNTHETIC_INBOUND_ADAPTER, syntheticConversationRef, syntheticInbound } from './channel.js';
import { assertCanaryGatewayLive, assertUninspectedCanaryAllowed, parseCanaryTestHosts } from './identity.js';
import { CANARY_ACTOR, CanaryAdmission, SYNTHETIC_CHANNEL, assertIsolatedCanaryDatabase, foreignTraffic, markCanaryDatabase, readCanaryDatabase } from './isolation.js';

/** The governed-approval profile the canary was built for (J3D). */
export const CANARY_PROFILE: ProductionProfile = SALES_PRODUCTION_PROFILE_V4;
/**
 * Profiles the canary may run: v4 (human approval, J3D), v5 (autonomous issuance, R4-J3E), v6 (confirmed intent, R4-J3E-B),
 * v7 (deterministic offer, R4-J3E-C1) and v8 (Customer and identity verification, R4-J4-R4; prepared for J4-R5, not run).
 * Never one a production worker runs today.
 */
export const CANARY_PROFILES: readonly ProductionProfile[] = Object.freeze([SALES_PRODUCTION_PROFILE_V4, SALES_PRODUCTION_PROFILE_V5, SALES_PRODUCTION_PROFILE_V6, SALES_PRODUCTION_PROFILE_V7, SALES_PRODUCTION_PROFILE_V8, SALES_PRODUCTION_PROFILE_V12, SALES_PRODUCTION_PROFILE_V14, SALES_PRODUCTION_PROFILE_V16, SALES_PRODUCTION_PROFILE_V17, SALES_PRODUCTION_PROFILE_V18, SALES_PRODUCTION_PROFILE_V19, SALES_PRODUCTION_PROFILE_V20, SALES_PRODUCTION_PROFILE_V21, SALES_PRODUCTION_PROFILE_V22, SALES_PRODUCTION_PROFILE_V23, SALES_PRODUCTION_PROFILE_V24, SALES_PRODUCTION_PROFILE_V25, SALES_PRODUCTION_PROFILE_V26, SALES_PRODUCTION_PROFILE_V27, SALES_PRODUCTION_PROFILE_V28, SALES_PRODUCTION_PROFILE_V29, SALES_PRODUCTION_PROFILE_V30, SALES_PRODUCTION_PROFILE_V31]);

const DATABASE_URL = /^postgres(ql)?:\/\//;

/** A proven canary environment: production declaration for sales-production@4 to @7 plus a dedicated database. */
export interface CanaryEnvironment {
  readonly databaseUrl: string;
  readonly production: { readonly config: ProductionConfig; readonly secrets: ProductionSecrets };
  /** The canary profile the environment declared (R4_PROD_POLICY_PROFILE). */
  readonly profile: ProductionProfile;
  /** (R4-J3E) The configured limits of autonomous issuance; present exactly for an autonomous profile (v5; v6 and v7 with total units and the confirmation window). */
  readonly autonomousQuoteLimits: AutonomousQuoteLimits | AutonomousQuoteLimitsV6 | null;
  /** (R4-J5 F1, P-1) The parity-verified SKU set (R4_QUOTE_PARITY_*), or null when not configured; @12 refuses to compose without it. */
  readonly quoteParity: QuoteParityGuard | null;
  /** (F1-COMMERCIAL-POLICY-v3) R4_F1_PROMOTIONAL_QUOTES=enabled (default off). */
  readonly promotionalQuotes: boolean;
  /** (M3) R4_SALES_QUOTE_RECOVERY=enabled (default off). */
  readonly quoteRecovery: boolean;
  /**
   * (R4-J4-R5 preparation) R4_CANARY_CONTEXT_EXPIRED_EVIDENCE: the expired-evidence policy every canary worker of this
   * environment must run (null: not declared, the worker's own). Required and `exclude` for @8 (owner decision: the J4
   * canary only; production unchanged); an @7 arm of a paired comparison declares the same value.
   */
  readonly contextExpiredEvidence: 'include' | 'exclude' | null;
  /** (R4-J4-R5 preparation) R4_CANARY_TEST_HOSTS: the closed allowlist of synthetic test hosts (@8 only; empty = loopback only). */
  readonly testHosts: readonly string[];
}

function sameDatabase(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.hostname === y.hostname && (x.port || '5432') === (y.port || '5432') && x.pathname === y.pathname;
  } catch {
    return a === b;
  }
}

/**
 * Reads the canary environment from the process environment only. The
 * canary database comes from `R4_CANARY_DATABASE_URL` (never from
 * `R4_DATABASE_URL`, which on a production host names the production
 * database); the two must not name the same database.
 */
export function loadCanaryEnvironment(env: Readonly<Record<string, string | undefined>>): CanaryEnvironment {
  if (declaredExecutionMode(env) !== 'production') throw new ProductionConfigError('production_mode_not_declared', 'the canary composes the production Sales worker: R4_EXECUTION_MODE must be "production"');
  const production = loadProductionConfig(env);
  const profile = CANARY_PROFILES.find((p) => profileLabel(p) === production.config.policyProfile);
  if (!profile) {
    throw new ProductionConfigError('invalid_production_config', `the Sales canary runs ${CANARY_PROFILES.map(profileLabel).join(' or ')} only (R4_PROD_POLICY_PROFILE=${production.config.policyProfile})`);
  }
  let autonomousQuoteLimits: AutonomousQuoteLimits | AutonomousQuoteLimitsV6 | null = null;
  if (isAutonomousQuoteProfile(profile)) {
    try {
      autonomousQuoteLimits = isConfirmedIntentProfile(profile) ? loadAutonomousQuoteLimitsV6(env) : loadAutonomousQuoteLimits(env);
    } catch (error) {
      throw new ProductionConfigError('production_config_incomplete', (error as Error).message);
    }
  }
  let quoteParity: QuoteParityGuard | null;
  try {
    quoteParity = loadQuoteParityGuard(env);
  } catch (error) {
    throw new ProductionConfigError('invalid_production_config', (error as Error).message);
  }
  const databaseUrl = env.R4_CANARY_DATABASE_URL;
  if (!databaseUrl || !DATABASE_URL.test(databaseUrl)) throw new ProductionConfigError('production_config_incomplete', 'R4_CANARY_DATABASE_URL (postgres://) of the dedicated canary database is required');
  if (env.R4_DATABASE_URL && sameDatabase(env.R4_DATABASE_URL, databaseUrl)) {
    throw new ProductionConfigError('canary_shares_production_database', 'R4_CANARY_DATABASE_URL names the same database as R4_DATABASE_URL; the canary needs its own database');
  }
  const evidence = env.R4_CANARY_CONTEXT_EXPIRED_EVIDENCE?.trim();
  if (evidence !== undefined && evidence !== '' && evidence !== 'include' && evidence !== 'exclude') throw new ProductionConfigError('invalid_production_config', 'R4_CANARY_CONTEXT_EXPIRED_EVIDENCE must be "include" or "exclude"');
  const contextExpiredEvidence = evidence === 'include' || evidence === 'exclude' ? evidence : null;
  const testHosts = parseCanaryTestHosts(env.R4_CANARY_TEST_HOSTS);
  if (isCustomerIdentityProfile(profile)) {
    if (contextExpiredEvidence !== 'exclude') throw new ProductionConfigError('production_config_incomplete', `the J4 canary of ${profileLabel(profile)} runs R4_CANARY_CONTEXT_EXPIRED_EVIDENCE=exclude (owner decision; production is unchanged)`);
  } else if (testHosts.length > 0) {
    throw new ProductionConfigError('invalid_production_config', `R4_CANARY_TEST_HOSTS is for the Customer and identity owners of sales-production@8; ${profileLabel(profile)} has none`);
  }
  return { databaseUrl, production, profile, autonomousQuoteLimits, quoteParity, promotionalQuotes: loadPromotionalQuotes(env), quoteRecovery: loadQuoteRecovery(env), contextExpiredEvidence, testHosts };
}

function canaryPool(canary: CanaryEnvironment, logger: Logger, name: string): Pool {
  return createPool({ connectionString: canary.databaseUrl, logger, applicationName: `r4-sales-canary:${name}`, max: 2 });
}

export interface CanaryInitReport {
  readonly canaryId: string;
  readonly database: string;
  readonly markerCreated: boolean;
  readonly migrations: { readonly core: readonly string[]; readonly sales: readonly string[]; readonly identityVerification: readonly string[] };
  readonly definitions: { readonly registered: readonly string[]; readonly unchanged: readonly string[] };
  readonly autonomy: 'enabled' | 'already_enabled';
}

/**
 * Initializes (or re-initializes, idempotently) the dedicated canary
 * database: marker first (so a partial init is resumable and never
 * mistaken for anything else), then Core and Sales migrations with the
 * platform migrator, the Sales definitions through the Agent Registry, and
 * global autonomy in THIS database (attributed to platform:sales-canary).
 */
export async function initCanary(canary: CanaryEnvironment, logger: Logger): Promise<CanaryInitReport> {
  const pool = canaryPool(canary, logger, 'init');
  try {
    const marker = await markCanaryDatabase(pool);
    const core = await migrate(pool, { logger });
    const sales = await migrateSales(pool, logger);
    // (R4-J4-R5 preparation) Every canary database carries the identity-verification schema: the same database serves
    // @8 and its rollback to @7, whose guard reads it. Inert without a gateway composing the inspector.
    const identityVerification = await migrateIdentityVerification(pool);
    const canaryId = await assertIsolatedCanaryDatabase(pool);
    const definitions = await registerAgentDefinitions({ databaseUrl: canary.databaseUrl, directory: SALES_AGENT_DIR, agentIds: [SALES_AGENT_ID], migrationDirectories: [SALES_MIGRATIONS_DIR], logger });
    // (R4-J5 F1) A canary-only profile pinned to a candidate definition registers it here, in this isolated database only.
    const pinned = salesProductionAgentVersion(canary.profile);
    if (isSalesCandidateDefinition(pinned)) {
      const dir = mkdtempSync(join(tmpdir(), 'r4-sales-candidate-'));
      try {
        writeFileSync(join(dir, `sales.v${pinned}.agent.json`), JSON.stringify(loadSalesAgentDefinition(pinned)));
        await registerAgentDefinitions({ databaseUrl: canary.databaseUrl, directory: dir, agentIds: [SALES_AGENT_ID], migrationDirectories: [SALES_MIGRATIONS_DIR], logger });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const controls = new AutonomyControls({ store: new PostgresProductionStore(pool), logger });
    const enabled = (await controls.state()).globalEnabled;
    if (!enabled) await controls.set({ scope: 'global', autonomyEnabled: true, reason: 'isolated Sales canary database (synthetic traffic only)', changedBy: CANARY_ACTOR, correlationId: `sales-canary:${canaryId}:init` });
    return {
      canaryId, database: (await readCanaryDatabase(pool)).database, markerCreated: marker.created,
      migrations: { core: core.applied, sales: sales.applied, identityVerification: identityVerification.applied }, definitions: { registered: definitions.registered, unchanged: definitions.unchanged }, autonomy: enabled ? 'already_enabled' : 'enabled',
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

async function assertCurrentSchema(pool: Pool): Promise<void> {
  for (const directory of [undefined, SALES_MIGRATIONS_DIR, IDENTITY_VERIFICATION_MIGRATIONS_DIR]) {
    const status = await migrationStatus(pool, directory);
    if (status.pending.length > 0 || status.modified.length > 0) throw new PlatformError('unavailable', 'schema_not_current', 'the canary database schema is not current; run "sales:canary init"');
  }
}

/** The conversation key of a synthetic conversation (for the canary environment's rollout allowlist). */
export function syntheticConversationKey(canary: CanaryEnvironment, conversation: string): string {
  return conversationKey(canary.production.secrets.identityHashKey, SYNTHETIC_CHANNEL, SYNTHETIC_ACCOUNT, syntheticConversationRef(conversation));
}

/**
 * One synthetic customer message, through the REAL channel ingress
 * (`ChannelIngress.ingest`: durable inbound → binding with rollout
 * eligibility → Sales task opened by the production task factory, i.e. a
 * `provisional` service requester, pinned to the profile's definition →
 * canonical input). Only the transport is synthetic. The Task and Temporal
 * runtimes come from the platform's public composition root (`createPlatform`,
 * never listening, with no operator identity adapter).
 */
export async function sendSynthetic(
  canary: CanaryEnvironment,
  message: { readonly conversation: string; readonly text: string; readonly eventId?: string },
  logger: Logger,
  clock: Clock = systemClock,
  /** (R4-J4-R5 preparation) @8 only: the gateway-role environment holding the code keyring. */
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<IngestOutcome & { readonly conversationKey: string }> {
  const pool = canaryPool(canary, logger, 'send');
  let platform: Awaited<ReturnType<typeof createPlatform>> | null = null;
  try {
    const canaryId = await assertIsolatedCanaryDatabase(pool);
    await assertCurrentSchema(pool);
    const key = syntheticConversationKey(canary, message.conversation);
    const eligibility = rolloutEligibility(canary.production.config.rollout, key);
    if (!eligibility.eligible) {
      throw new PlatformError('precondition', 'synthetic_conversation_not_eligible', `the synthetic conversation is ${eligibility.reason} in the canary rollout; add its key to the canary environment's R4_PROD_ROLLOUT_ALLOWLIST (sales:canary identity-key --conversation ${message.conversation})`);
    }
    // (R4-J4-R5 preparation) @8 ingests only through the inbound inspector, while the single canary gateway runs; any
    // other profile ingests without it, and therefore only after a complete rollback (ADR-040 addendum).
    const inspected = isCustomerIdentityProfile(canary.profile);
    if (inspected) await assertCanaryGatewayLive(pool);
    else await assertUninspectedCanaryAllowed(pool);
    const inspector = inspected ? await canaryIngressInspector(pool, env, (event, fields) => logger.info({ event, ...fields }, 'canary ingress')) : null;
    const ids = uuidV7Generator(clock);
    const store = new PostgresProductionStore(pool);
    platform = await createPlatform({ databaseUrl: canary.databaseUrl, host: '127.0.0.1', port: 0, logLevel: 'silent', agentDefinitionsDir: SALES_AGENT_DIR, dbPoolMax: 2 }, { logger, clock, ids });
    const ingress = new ChannelIngress({
      store, tasks: platform.tasks, temporal: platform.temporal, controls: new AutonomyControls({ store, logger }),
      adapters: inspected ? [SYNTHETIC_INBOUND_ADAPTER] : [],
      ...(inspector ? { inspector } : {}),
      // The synthetic channel has no provider, hence no provider status notifications.
      delivery: { applyProviderStatus: () => Promise.reject(new PlatformError('precondition', 'synthetic_channel_has_no_provider', 'the synthetic channel has no provider status')) },
      config: canary.production.config, secrets: canary.production.secrets, profile: canary.profile,
      taskFactory: salesConversationTaskFactory(pool, salesProductionAgentVersion(canary.profile)), ids, logger,
    });
    const outcome = await ingress.ingest(syntheticInbound({ ...message, canaryId }), `sales-canary:${canaryId}:${randomUUID()}`);
    return { ...outcome, conversationKey: key };
  } finally {
    await platform?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}

export interface CanaryRuntimeOptions {
  readonly modelProvider: ModelProvider;
  readonly catalog: CatalogPort & { readonly bindingKind: string };
  /** (Quote V2 lane canary) The Catalog V2 Discover binding of a lane profile (@14): the same Catalog V2 adapter. */
  readonly catalogDiscover?: CatalogDiscoverPort;
  readonly shipping: ShippingService & { readonly bindingKind: string };
  readonly quotes: QuoteV2Service & { readonly bindingKind: string };
  readonly worker: WorkerConfig;
  /** The generic scheduler over the canary database (WAIT_UNTIL, expiries, reconciliation dispatch); null only in tests that drive time themselves. */
  readonly scheduler: SchedulerConfig | null;
  /** JSONL file receiving every captured outbound message (or a function of the canary id). */
  readonly captureFile: string | ((canaryId: string) => string);
  readonly logger: Logger;
  /** How often the running canary re-proves its isolation (it stops on a violation). */
  readonly isolationCheckMs?: number;
  /** (R4-J4-R4) Passed through to the worker composition. Only tests use it: loadCanaryEnvironment does not accept sales-production@8 (the J4-R5 canary is not built). */
  readonly customer?: SalesProductionWorkerOptions["customer"];
  /** (ADR-062 O1) The desk ingest a profile that records opportunities (@27) requires; without it that profile refuses to compose. */
  readonly deskIngest?: SalesProductionWorkerOptions["deskIngest"];
}

export interface CanaryRuntime {
  readonly canaryId: string;
  readonly worker: WorkerPlatform;
  readonly scheduler: SchedulerPlatform | null;
  readonly delivery: OutboundDeliveryRuntime;
  readonly capture: CaptureOutboundAdapter;
  /** Starts claiming, firing schedules and capturing outbound. */
  start(): void;
  /** Resolves when the runtime stopped because its isolation no longer held. */
  readonly violation: Promise<string>;
  close(): Promise<void>;
}

/**
 * The canary processes in one: the real production Sales worker
 * composition for the canary profile — sales-production@4 to @7 — (model,
 * Catalog, Shipping, Quote V2, the profile's action policy, ActionExecutor, persistence, recovery),
 * the generic scheduler, and the real delivery owner whose only adapter
 * captures to a local file. Every component points at the canary database
 * only; the worker's admission re-proves isolation before each claim.
 */
export async function startCanaryRuntime(canary: CanaryEnvironment, options: CanaryRuntimeOptions): Promise<CanaryRuntime> {
  if (!sameDatabase(options.worker.databaseUrl, canary.databaseUrl) || (options.scheduler && !sameDatabase(options.scheduler.databaseUrl, canary.databaseUrl))) {
    throw new PlatformError('precondition', 'canary_database_mismatch', 'the canary worker and scheduler must use the canary database');
  }
  const { logger } = options;
  // (R4-J5 F1) The F1 canary worker runs with the owner-approved write ceiling (1..SALES_F1_CANARY_MAX_WRITE_ACTIONS), never 0 and never looser.
  if (isF1CanaryProfile(canary.profile) || isQuoteLaneProfile(canary.profile)) assertF1CanaryWriteCeiling(options.worker.execution.maxWriteActions, profileLabel(canary.profile));
  const pool = canaryPool(canary, logger, 'composition');
  let worker: WorkerPlatform | null = null;
  let scheduler: SchedulerPlatform | null = null;
  try {
    const canaryId = await assertIsolatedCanaryDatabase(pool);
    await assertCurrentSchema(pool);
    // (R4-J4-R5 preparation) The declared expired-evidence policy, identical for every arm of a paired comparison.
    if (canary.contextExpiredEvidence !== null && (options.worker.context.expiredEvidence ?? 'include') !== canary.contextExpiredEvidence) {
      throw new PlatformError('precondition', 'canary_expired_evidence_mismatch', `the canary environment declares R4_CANARY_CONTEXT_EXPIRED_EVIDENCE=${canary.contextExpiredEvidence}; the canary worker must run it`);
    }
    if (isCustomerIdentityProfile(canary.profile)) {
      if (!options.customer) throw new PlatformError('precondition', 'canary_customer_config_missing', `${profileLabel(canary.profile)} needs the worker's R4_CUSTOMER_* configuration`);
      await assertCanaryGatewayLive(pool);
    } else {
      await assertUninspectedCanaryAllowed(pool);
    }
    const store = new PostgresProductionStore(pool);
    const knowledge = new PostgresKnowledge(pool);
    const composed = composeSalesProductionWorker({ canary: true, pool, store, storeKnowledge: () => knowledge.signed(), production: canary.production, modelProvider: options.modelProvider, logger, catalog: options.catalog, ...(isSalesLaneProfile(canary.profile) && options.catalogDiscover ? { catalogDiscover: options.catalogDiscover } : {}), shipping: options.shipping, quotes: options.quotes, ...(canary.autonomousQuoteLimits ? { autonomousQuoteLimits: canary.autonomousQuoteLimits } : {}), ...(canary.quoteParity ? { quoteParity: canary.quoteParity } : {}), ...(canary.promotionalQuotes ? { promotionalQuotes: true } : {}), ...(canary.quoteRecovery ? { quoteRecovery: true } : {}), ...(options.customer ? { customer: { ...options.customer, allowedHosts: canary.testHosts } } : {}), ...(options.deskIngest ? { deskIngest: options.deskIngest, taskObservations: new PostgresObservationStore(pool) } : {}) });
    worker = await createWorkerPlatform(options.worker, { ...composed.bindings, admission: new CanaryAdmission(pool, composed.controls) }, { logger });
    scheduler = options.scheduler ? await createSchedulerPlatform(options.scheduler, { logger }) : null;
    const capture = new CaptureOutboundAdapter(typeof options.captureFile === 'string' ? options.captureFile : options.captureFile(canaryId));
    const delivery = new OutboundDeliveryRuntime({ store, adapters: [capture], config: canary.production.config, owner: `sales-canary:${canaryId}:${hostname().slice(0, 32)}:${process.pid}`, logger, runFailureFallback: { text: SALES_RUN_FAILURE_FALLBACK_TEXT }, humanRequestNotice: { text: SALES_HUMAN_REQUEST_NOTICE_TEXT, profiles: SALES_HUMAN_REQUEST_NOTICE_PROFILES } });
    const dispatcher = new DeliveryDispatcher({ runtime: delivery, pollIntervalMs: canary.production.config.outbound.pollIntervalMs, logger });
    let started = false;
    let closed = false;
    let watch: NodeJS.Timeout | null = null;
    let reportViolation: (code: string) => void = () => undefined;
    const violation = new Promise<string>((resolve) => {
      reportViolation = resolve;
    });
    const w = worker;
    const s = scheduler;
    const runtime: CanaryRuntime = {
      canaryId, worker: w, scheduler: s, delivery, capture, violation,
      start() {
        if (started) return;
        started = true;
        w.worker.start();
        s?.scheduler.start();
        dispatcher.start();
        watch = setInterval(() => {
          void assertIsolatedCanaryDatabase(pool).catch((error: unknown) => {
            const code = error instanceof PlatformError ? error.code : 'canary_isolation_unverifiable';
            logger.error({ event: 'sales_canary.isolation_violated', code }, 'canary isolation no longer holds; stopping');
            void runtime.close().finally(() => reportViolation(code));
          });
        }, options.isolationCheckMs ?? 10_000);
      },
      async close() {
        if (closed) return;
        closed = true;
        if (watch) clearInterval(watch);
        if (started) await dispatcher.stop();
        await w.close().catch(() => undefined);
        await s?.close().catch(() => undefined);
        await pool.end().catch(() => undefined);
      },
    };
    return runtime;
  } catch (error) {
    await worker?.close().catch(() => undefined);
    await scheduler?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    throw error;
  }
}

/** Proves the canary database is isolated and current (before an operator decision on it). */
export async function assertCanaryReady(canary: CanaryEnvironment, logger: Logger): Promise<string> {
  const pool = canaryPool(canary, logger, 'ready');
  try {
    const canaryId = await assertIsolatedCanaryDatabase(pool);
    await assertCurrentSchema(pool);
    return canaryId;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/** Read-only approval inspection over the canary database (after proving isolation). */
export async function openCanaryApprovals(canary: CanaryEnvironment, logger: Logger): Promise<{ readonly inspection: ApprovalInspection; readonly close: () => Promise<void> }> {
  const pool = canaryPool(canary, logger, 'approvals');
  try {
    await assertIsolatedCanaryDatabase(pool);
  } finally {
    await pool.end().catch(() => undefined);
  }
  return openApprovalInspection({ databaseUrl: canary.databaseUrl, migrationDirectories: [SALES_MIGRATIONS_DIR], logger });
}

/** What the canary database holds now (counts only; no conversation text). */
export async function canaryStatus(canary: CanaryEnvironment, logger: Logger): Promise<Record<string, unknown>> {
  const pool = canaryPool(canary, logger, 'status');
  try {
    const state = await readCanaryDatabase(pool);
    const isolation = await assertIsolatedCanaryDatabase(pool).then(() => 'verified', (error: unknown) => (error instanceof PlatformError ? error.code : 'unverifiable'));
    if (!state.canaryId) return { database: state.database, canaryId: null, isolation };
    const count = async (sql: string) => Object.fromEntries((await pool.query<{ k: string; n: string }>(sql)).rows.map((r) => [r.k, Number(r.n)]));
    return {
      database: state.database,
      canaryId: state.canaryId,
      isolation,
      foreignTraffic: await foreignTraffic(pool),
      autonomy: (await new AutonomyControls({ store: new PostgresProductionStore(pool), logger }).state()).globalEnabled ? 'enabled' : 'disabled',
      tasks: await count('select status as k, count(*)::text as n from agent_tasks group by 1'),
      // R4-J4-R6 EV-2: open tasks per pinned definition. After a rollback, those not pinned to the running
      // profile's definition wait here (never run by its worker) until a compatible worker or an operator takes them.
      openTasksByDefinition: await count(`select agent_id || '@' || agent_version as k, count(*)::text as n from agent_tasks where status in ('pending', 'running', 'waiting', 'blocked') group by 1`),
      openHumanRequests: await count(`select kind as k, count(*)::text as n from human_requests where status in ('requested', 'active') group by 1`),
      outbound: await count('select status as k, count(*)::text as n from outbound_messages group by 1'),
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}
