import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { PlatformError, systemClock, uuidV7Generator, type Clock, type IdGenerator } from '@r4/contracts';
import { AgentRegistry } from '@r4/agent-registry';
import { createLogger } from '@r4/observability';
import { PostgresAgentDefinitionStore, PostgresContactLinks, PostgresContactStore, PostgresReplyNotices, PostgresExecutionStore, PostgresProductionStore, PostgresRetention, PostgresTaskRuntimeStore, PostgresTranscripts, PostgresWorkerPresenceStore, checkDatabaseReadiness, coreSchemaHead, createPool, migrationStatus, type Pool, type RetentionPack } from '@r4/persistence-postgres';
import {
  AutonomyControls,
  CONTACT_TURN_INPUT_SOURCE,
  autonomyEnabledFor,
  type ContactTurns,
  CaseIdleCloser,
  ReplyNoticeSweep,
  ChannelIngress,
  ContactSweep,
  DeliveryDispatcher,
  OutboundDeliveryRuntime,
  assertProductionMode,
  assertProductionProfile,
  profileLabel,
  type ContactOptOut,
  type ContactRules,
  type ContactSource,
  type ChannelIngressOptions,
  type ConversationLane,
  type MediaPerception,
  type NoticeText,
  type ConversationTaskFactory,
  type InboundChannelAdapter,
  type OutboundChannelAdapter,
  type ReplyNotifier,
  type ProductionConfig,
  type ProductionProfile,
  type ProductionSecrets,
} from '@r4/live-ops';
import { ExecutionRuntime, TaskRuntime, TemporalRuntime, executionReadinessStatus, workerCompatibility, type ExecutionExpectation } from '@r4/task-runtime';
import type { GatewayConfig } from './config.js';
import { WorkingSignals } from './working-signal.js';
import { assertNoOpenProtection, type GatewayInspection, type GatewayInspectionFactory } from './inspection.js';

/** What the deploying composition plugs in (a pack's production composition). */
export interface GatewayBindings {
  /** The proven production declaration (`loadProductionConfig`). */
  readonly production: { readonly config: ProductionConfig; readonly secrets: ProductionSecrets };
  readonly profile: ProductionProfile;
  readonly inbound: readonly InboundChannelAdapter[];
  readonly outbound: readonly OutboundChannelAdapter[];
  readonly taskFactory: ConversationTaskFactory;
  /** R4-I.1 (ADR-040): the single inbound inspector, by composition. Absent: exactly R4-I, refused while a protection window is open. */
  readonly inspection?: GatewayInspectionFactory;
  /** ADR-041: the agent pack's fallback notice for a run-failure handoff (absent: none is sent). */
  readonly runFailureFallback?: { readonly text: NoticeText };
  /** (ADR-041 extension, F-ADV-2) The pack's notice for a human request the agent opened without replying (absent: none). */
  readonly humanRequestNotice?: { readonly text: NoticeText; readonly profiles: readonly string[] };
  /** ADR-045: one extra profile for an explicit, closed set of allowlisted conversations (absent: exactly R4-I). */
  readonly lane?: ConversationLane;
  /** (Inbound multimodal v1) Image and voice-note perception (absent: media is held as unsupported, exactly as before). */
  readonly media?: { readonly perception: MediaPerception; readonly profiles: readonly string[] };
  /** (ADR-055) The pack's contact rules, opt-out words and sources; used only when R4_PROD_CONTACT_MODE is observe or active. */
  readonly contact?: { readonly rules: ContactRules; readonly optOut: ContactOptOut; readonly source: ContactSource };
  /**
   * (ADR-077) Sources the gate only observes: decided and recorded, never sent. They run whenever composed, with or
   * without R4_PROD_CONTACT_MODE, and turn nothing else on (no opt-out handling, no main source).
   */
  readonly contactObserved?: { readonly rules: ContactRules; readonly sources: readonly ContactSource[] };
  /**
   * (ADR-053 F2) Bridge codes between channels: present = this channel records the codes its adapter reports; with
   * `pattern` (the pack's wording, first group = the code), its texts redeem codes given in another channel. Absent: as before.
   */
  readonly bridge?: { readonly pattern?: RegExp };
  /** (ADR-070) The pack's own tables the conversation-retention job anonymizes with Core's (absent: Core tables only). */
  readonly retention?: RetentionPack;
  /** (ADR-081 D3) The channel's «someone replied» notifier (absent: no notice is ever sent). */
  readonly replyNotice?: { readonly notifier: ReplyNotifier };
  /** (ADR-082 D1) A «mal» of the conversation wakes the agent, for these profiles, with the pack's frame (absent: no rating wakes anything). */
  readonly badRating?: { readonly profiles: readonly string[]; readonly frame: (comment: string | null) => string };
  /** (ADR-067 S3) The fixed answers to a rating and the window of its comment (absent: a rating is only recorded). */
  readonly feedbackReplies?: ChannelIngressOptions['feedbackReplies'];
}

export interface GatewayOverrides {
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** The process's own pool, shared by several platforms (ADR-089): whoever opened it closes it. Absent: one of its own. */
  readonly pool?: Pool;
}

export interface GatewayPlatform {
  readonly app: FastifyInstance;
  readonly pool: Pool;
  readonly ingress: ChannelIngress;
  readonly delivery: OutboundDeliveryRuntime;
  readonly controls: AutonomyControls;
  readonly logger: Logger;
  /** R4-I.1: the composed inbound inspection (null: none, exactly R4-I). */
  readonly inspection: GatewayInspection | null;
  /** Cosmetic working signal (read receipt + typing) while autonomous turns run; null when R4_GATEWAY_WORKING_SIGNAL is off. */
  readonly workingSignals: WorkingSignals | null;
  /** (Case idle close) The idle-case sweep; null when R4_PROD_CASE_IDLE_CLOSE_HOURS is unset or 0 (off). */
  readonly idleClose: CaseIdleCloser | null;
  /** (ADR-055) The contact sweep; null when R4_PROD_CONTACT_MODE is off or the pack composes no contact sources. */
  readonly contact: ContactSweep | null;
  /** Starts the dispatcher (if configured), the unsettled-inbound resume timer and (when on) the idle-case sweep. */
  start(): void;
  /** Graceful: stop claiming, finish the submission in flight, close the server and connections. */
  close(): Promise<void>;
}

const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** Pacing of the idle-case sweep only: which cases are idle is decided on the database temporal clock. */
const IDLE_SWEEP_MS = 60_000;
/** (ADR-081 D3) How often contacts due a «someone replied» notice are looked for. */
const REPLY_NOTICE_SWEEP_MS = 30_000;
/** (ADR-069 D4) Pacing of the session-transcript purge: retention is in days, an hourly pass keeps it to the hour. */
const TRANSCRIPT_PURGE_MS = 3_600_000;
/** (ADR-070 D4) The conversation-retention job runs at start and then daily (retention is in months). */
const RETENTION_SWEEP_MS = 86_400_000;

/**
 * Composition root of the channel gateway (R4-I) — the only process that talks
 * to a channel provider. Refuses to start (fail closed) unless: production is
 * proven; the composed profile is exactly the declared one and valid; every
 * channel of the profile has an inbound and an outbound adapter of the
 * declared kind (a local fake is never a production binding); the schema is
 * current; and the autonomy controls are readable (kill switch state known).
 *
 * Readiness is split on purpose (R4-I):
 *   /health    process liveness only.
 *   /ready     CHANNEL readiness — this gateway can durably accept channel work
 *              (database, schema, controls, channel bindings). Never depends on
 *              workers: an execution outage must not take ingress out of rotation.
 *   /ready/r4  AGGREGATE readiness — channel ready AND at least one fresh,
 *              compatible production worker ready (worker_presence, DB clock).
 */
export async function createGatewayPlatform(config: GatewayConfig, bindings: GatewayBindings, overrides: GatewayOverrides = {}): Promise<GatewayPlatform> {
  const production = assertProductionMode(bindings.production.config);
  const profile = assertProductionProfile(bindings.profile);
  const problems: string[] = [];
  if (profileLabel(profile) !== production.policyProfile) problems.push(`the composed profile ${profileLabel(profile)} is not the declared R4_PROD_POLICY_PROFILE ${production.policyProfile}`);
  // The channel's own provider adapter; (ADR-068) a second ingress of the same channel (its call gateway) has a `route`.
  const inbound = bindings.inbound.find((a) => a.channel === profile.channel.id && a.route === undefined);
  const outbound = bindings.outbound.find((a) => a.channel === profile.channel.id);
  if (!inbound) problems.push(`no inbound adapter for channel ${profile.channel.id}`);
  if (!outbound) problems.push(`no outbound adapter (delivery owner binding) for channel ${profile.channel.id}`);
  else if (outbound.bindingKind !== (profile.channel.status === 'REAL' ? 'real' : 'sandbox')) problems.push(`outbound adapter of ${outbound.channel} is ${outbound.bindingKind} but the profile declares ${profile.channel.status}`);
  if (bindings.lane) {
    try {
      assertProductionProfile(bindings.lane.profile);
    } catch (error) {
      problems.push(`the lane profile is not a valid production profile: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (problems.length > 0) throw new PlatformError('precondition', 'production_composition_refused', `refusing to start the channel gateway:\n- ${problems.join('\n- ')}`);

  const logger = overrides.logger ?? createLogger({ service: 'r4-channel-gateway', level: config.logLevel });
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? uuidV7Generator(clock);
  const pool = overrides.pool ?? createPool({ connectionString: config.databaseUrl, logger, applicationName: `r4-gateway:${config.gatewayId}`.slice(0, 63), max: config.dbPoolMax });
  try {
    const status = await migrationStatus(pool);
    if (status.pending.length > 0 || status.modified.length > 0) {
      throw new PlatformError('unavailable', 'schema_not_current', `database schema is not current (pending: ${status.pending.join(', ') || 'none'}; modified: ${status.modified.join(', ') || 'none'})`);
    }
    const store = new PostgresProductionStore(pool);
    const transcripts = new PostgresTranscripts(pool);
    // Kill switch state must be known before anything is accepted.
    await store.readControls();
    const agents = new AgentRegistry({ store: new PostgresAgentDefinitionStore(pool), clock, logger });
    // ADR-045: a lane whose pinned definition is not registered would fail every one of its messages (FK): refuse to start.
    if (bindings.lane) {
      const probe = bindings.lane.taskFactory.request({ bindingId: 'lane-startup-probe', channel: profile.channel.id });
      if (!(await agents.resolve(probe.agentId, probe.agentVersion))) {
        throw new PlatformError('precondition', 'lane_definition_not_registered', `refusing to start the channel gateway: the lane definition ${probe.agentId}@${probe.agentVersion ?? 'latest'} is not registered (run the lane bootstrap first)`);
      }
    }
    const tasks = new TaskRuntime({ store: new PostgresTaskRuntimeStore(pool), agents, ids, clock, logger });
    const executionStore = new PostgresExecutionStore(pool);
    const execution = new ExecutionRuntime({ store: executionStore, ids, clock, logger, maxRunRecoveries: 0 });
    const temporal = new TemporalRuntime({ store: executionStore, execution, ids, logger });
    // R4-I.1: the composed inspector, or the refusal to start without one while a protection window is open (no override).
    const log = (event: string, fields: Record<string, unknown>) => logger.info({ ...fields, event }, event);
    const inspection = bindings.inspection ? await bindings.inspection({ pool, store, temporal, gatewayId: config.gatewayId, log }) : null;
    if (!inspection) await assertNoOpenProtection(pool);
    const controls = new AutonomyControls({ store, logger });
    const delivery = new OutboundDeliveryRuntime({
      store, adapters: bindings.outbound, config: production, owner: config.gatewayId, logger,
      ...(bindings.runFailureFallback ? { runFailureFallback: bindings.runFailureFallback } : {}),
      ...(bindings.humanRequestNotice ? { humanRequestNotice: bindings.humanRequestNotice } : {}),
    });
    const workingSignals = config.workingSignal ? new WorkingSignals({ adapters: bindings.outbound, store, logger }) : null;
    const idleClose = production.caseIdleCloseHours ? new CaseIdleCloser({ store, temporal, channel: profile.channel.id, idleForMs: production.caseIdleCloseHours * 3_600_000, logger }) : null;
    const replyNotice = bindings.replyNotice ? new ReplyNoticeSweep({ store: new PostgresReplyNotices(pool), notifier: bindings.replyNotice.notifier, channel: profile.channel.id, logger }) : null;
    // The pack's own contact (opt-out words and its source) needs R4_PROD_CONTACT_MODE; observed sources do not.
    const mainContact = production.contactMode && bindings.contact ? { ...bindings.contact, mode: production.contactMode } : null;
    const contacts = mainContact || bindings.contactObserved ? new PostgresContactStore(pool) : null;
    // (ADR-077 T4) The agent's turn for a candidate the agent writes: a system input on its task (idempotent by its
    // source reference), never while the kill switch, the channel switch or the denylist keeps autonomy off.
    const turns: ContactTurns = {
      async open(c, frame, at) {
        if (!autonomyEnabledFor(await controls.state(), c.channel).enabled || production.rollout.denylist.includes(c.conversationKey)) return false;
        try {
          await temporal.submitInput(c.taskId, { externalKey: c.sourceRef, content: frame, sourceRef: CONTACT_TURN_INPUT_SOURCE, occurredAt: at.toISOString() }, { kind: 'system', ref: 'contact' }, `contact:${c.sourceRef}`);
          return true;
        } catch (error) {
          if (error instanceof PlatformError && ['task_not_accepting_input', 'task_terminal'].includes(error.code)) return false;
          throw error;
        }
      },
      state: (taskId, sourceRef) => store.contactTurn(taskId, sourceRef),
      deliverReply: (stepId, text) => store.deliverHeldResponse(stepId, text),
      deliverOnFailure: (requestId, text) => store.deliverOnRunFailure(requestId, text),
      retry: async (c, failure) => {
        await temporal.releasePlatformHold(c.taskId, { reason: failure.reason, note: 'a turn of the platform\'s own initiative failed: retried once', actorRef: 'platform:contact-turn', correlationId: `contact:${c.sourceRef}` });
      },
    };
    const contact = contacts
      ? new ContactSweep({
          store, contacts, logger, turns,
          ...(mainContact ? { source: mainContact.source } : {}),
          ...(bindings.contactObserved ? { observed: bindings.contactObserved.sources } : {}),
          rules: (mainContact ?? bindings.contactObserved!).rules, mode: mainContact?.mode ?? 'observe',
        })
      : null;
    const ingress = new ChannelIngress({
      store, tasks, temporal, controls, adapters: bindings.inbound, delivery, config: production, secrets: bindings.production.secrets, profile, taskFactory: bindings.taskFactory, ids, logger,
      ...(inspection ? { inspector: inspection.inspector } : {}),
      ...(bindings.lane ? { lane: bindings.lane } : {}),
      ...(bindings.media ? { media: bindings.media } : {}),
      ...(contacts && mainContact ? { contact: { store: contacts, optOut: mainContact.optOut } } : {}),
      ...(bindings.badRating ? { badRating: bindings.badRating } : {}),
      ...(bindings.feedbackReplies ? { feedbackReplies: bindings.feedbackReplies } : {}),
      ...(bindings.bridge ? { bridge: { store: new PostgresContactLinks(pool), ...(bindings.bridge.pattern ? { pattern: bindings.bridge.pattern } : {}) } } : {}),
      ...(workingSignals ? { onAutonomousInput: (input: Parameters<WorkingSignals['started']>[0]) => workingSignals.started(input) } : {}),
    });
    const presence = new PostgresWorkerPresenceStore(pool);
    // A worker counts only if it runs in production and composes this exact execution contract.
    const expectedWorker: ExecutionExpectation = { executionMode: 'production', compatibility: workerCompatibility(await coreSchemaHead(), profileLabel(profile)) };
    const dispatcher = new DeliveryDispatcher({ runtime: delivery, pollIntervalMs: production.outbound.pollIntervalMs, logger });

    // The instance is typed by the pino logger it was built with; expose it as a plain FastifyInstance.
    const app = Fastify({ loggerInstance: logger, bodyLimit: MAX_WEBHOOK_BYTES, logController: new Fastify.LogController({ disableRequestLogging: true }) }) as unknown as FastifyInstance;
    // Signatures are computed over the exact bytes received: keep the raw body as a string.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    app.setErrorHandler((error, request, reply) => {
      const status = (error as { statusCode?: number }).statusCode;
      // Infrastructure failure: 5xx so the provider re-delivers (safe: dedupe by provider identity).
      request.log.warn({ err: { name: error instanceof Error ? error.name : 'Error', code: (error as { code?: string }).code } }, 'webhook failed');
      void reply.status(typeof status === 'number' && status >= 400 && status < 500 ? status : 500).send({ error: 'webhook_failed' });
    });
    app.get('/health', (_request, reply) => reply.send({ status: 'ok' }));
    const channelReadiness = async () => {
      const database = await checkDatabaseReadiness(pool);
      const controlsReadable = await store.readControls().then(() => true, () => false);
      return {
        ready: database.ok && controlsReadable,
        checks: {
          database: { ok: database.ok, pendingMigrations: database.pendingMigrations, modifiedMigrations: database.modifiedMigrations },
          autonomyControls: { ok: controlsReadable },
          channel: { id: profile.channel.id, status: profile.channel.status, inbound: Boolean(inbound), outbound: outbound?.bindingKind ?? null },
          profile: profileLabel(profile),
          lane: bindings.lane ? { profile: profileLabel(bindings.lane.profile), conversations: bindings.lane.conversationKeys.length } : null,
          dispatcher: config.dispatch,
          workingSignal: workingSignals !== null,
          caseIdleCloseHours: production.caseIdleCloseHours ?? null,
          retention: config.retention?.mode ?? 'off',
          contact: mainContact ? mainContact.mode : null,
          replyNotice: replyNotice !== null,
          inspection: inspection ? { id: inspection.inspector.id, version: inspection.inspector.version, mode: inspection.mode, degradedReason: inspection.degradedReason } : null,
        },
      };
    };
    // Kill switch state is deliberately NOT part of either: readiness is capability, not current authority.
    const executionReadiness = async () => {
      try {
        const workers = await presence.summarizeWorkers(expectedWorker);
        const status = executionReadinessStatus(workers);
        return { ok: status === 'ready', status, expected: expectedWorker, workers };
      } catch {
        return { ok: false, status: 'unavailable' as const, expected: expectedWorker, workers: null };
      }
    };
    app.get('/ready', async (_request, reply) => {
      const channel = await channelReadiness();
      return reply.status(channel.ready ? 200 : 503).send({ status: channel.ready ? 'ready' : 'not_ready', checks: channel.checks });
    });
    app.get('/ready/r4', async (_request, reply) => {
      const [channel, execution] = await Promise.all([channelReadiness(), executionReadiness()]);
      const ready = channel.ready && execution.ok;
      return reply.status(ready ? 200 : 503).send({
        status: ready ? 'ready' : 'not_ready',
        checks: { channel: { ok: channel.ready, ...channel.checks }, execution },
      });
    });
    app.get<{ Params: { channel: string } }>('/v1/channels/:channel/webhook', (request, reply) => {
      const verified = ingress.verify(request.params.channel, request.query as Record<string, string | undefined>);
      if (verified.status === 200) return reply.status(200).header('content-type', 'text/plain; charset=utf-8').send(String(verified.body.challenge));
      return reply.status(verified.status).send(verified.body);
    });
    app.post<{ Params: { channel: string } }>('/v1/channels/:channel/webhook', async (request, reply) => {
      const raw = typeof request.body === 'string' ? request.body : '';
      const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(',') : v]));
      const result = await ingress.receive(request.params.channel, raw, headers, `inbound-${randomUUID()}`);
      return reply.status(result.status).send(result.body);
    });
    await app.ready();

    let resumeTimer: NodeJS.Timeout | null = null;
    let signalTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;
    let contactTimer: NodeJS.Timeout | null = null;
    let purgeTimer: NodeJS.Timeout | null = null;
    let retentionTimer: NodeJS.Timeout | null = null;
    let noticeTimer: NodeJS.Timeout | null = null;
    let started = false;
    return {
      app, pool, ingress, delivery, controls, logger, inspection, workingSignals, idleClose, contact,
      start() {
        if (started) return;
        started = true;
        if (config.dispatch) dispatcher.start();
        inspection?.start();
        resumeTimer = setInterval(() => {
          void ingress.resumeUnsettled(config.resumeAfterMs).catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'inbound resume failed'));
        }, Math.max(1000, Math.floor(config.resumeAfterMs / 2)));
        if (workingSignals) signalTimer = setInterval(() => void workingSignals.tick().catch(() => undefined), 5_000);
        if (idleClose) {
          // One sweep at a time in this process (a slow sweep is never overlapped by the next tick).
          let sweeping = false;
          idleTimer = setInterval(() => {
            if (sweeping) return;
            sweeping = true;
            idleClose.sweep()
              .catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'idle-case sweep failed'))
              .finally(() => (sweeping = false));
          }, IDLE_SWEEP_MS);
        }
        if (contact) {
          let deciding = false;
          contactTimer = setInterval(() => {
            if (deciding) return;
            deciding = true;
            contact.sweep()
              .catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'contact sweep failed'))
              .finally(() => (deciding = false));
          }, IDLE_SWEEP_MS);
        }
        // (ADR-069 D4) Expired session transcripts are deleted (idempotent: several gateways may run it).
        const purge = () => void transcripts.purge()
          .then((n) => { if (n > 0) logger.info({ purged: n }, 'session transcripts purged'); })
          .catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'session transcript purge failed'));
        purge();
        purgeTimer = setInterval(purge, TRANSCRIPT_PURGE_MS);
        // (ADR-070 D4) Conversations past retention are anonymized (idempotent: several gateways may run it). Counts only in the log.
        const retention = config.retention;
        if (retention && retention.mode !== 'off') {
          const job = new PostgresRetention(pool, bindings.retention ? [bindings.retention] : []);
          let sweeping = false;
          const sweep = () => {
            if (sweeping) return;
            sweeping = true;
            job.sweep({ channels: retention.channels, dryRun: retention.mode === 'dry_run' })
              .then((batches) => { for (const b of batches) logger.info({ event: 'retention.batch', mode: retention.mode, conversations: b.conversations, rows: b.rows, applied: b.applied }, 'conversation retention batch'); })
              .catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'conversation retention failed'))
              .finally(() => (sweeping = false));
          };
          sweep();
          retentionTimer = setInterval(sweep, RETENTION_SWEEP_MS);
        }
        if (replyNotice) {
          let notifying = false;
          noticeTimer = setInterval(() => {
            if (notifying) return;
            notifying = true;
            replyNotice.sweep()
              .catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'reply notice sweep failed'))
              .finally(() => (notifying = false));
          }, REPLY_NOTICE_SWEEP_MS);
        }
      },
      async close() {
        if (resumeTimer) clearInterval(resumeTimer);
        if (idleTimer) clearInterval(idleTimer);
        if (contactTimer) clearInterval(contactTimer);
        if (purgeTimer) clearInterval(purgeTimer);
        if (retentionTimer) clearInterval(retentionTimer);
        if (noticeTimer) clearInterval(noticeTimer);
        if (signalTimer) clearInterval(signalTimer);
        if (started && config.dispatch) await dispatcher.stop();
        await inspection?.stop();
        await app.close();
        if (!overrides.pool) await pool.end();
      },
    };
  } catch (error) {
    if (!overrides.pool) await pool.end().catch(() => undefined);
    throw error;
  }
}
