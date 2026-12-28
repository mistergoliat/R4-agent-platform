import {
  PlatformError,
  RUN_FAILURE_HANDOFF_REASONS,
  agentDecisionSchema,
  fingerprint,
  goalSchema,
  handoffTakeoverSchema,
  humanRequestSchema,
  humanResponseSchema,
  inputSubmissionSchema,
  memoryEntrySchema,
  principalSchema,
  reconciliationPolicySchema,
  statusReasonSchema,
  trustedHumanContextSchema,
  type AgentRun,
  type AgentTask,
  type GoalRejectionCode,
  type Handoff,
  type HandoffTakeover,
  type HumanRequest,
  type HumanResponse,
  type HumanScope,
  type IdGenerator,
  type InputSubmission,
  type LeaseToken,
  type ManageGoalDecision,
  type Principal,
  type ReconciliationPolicy,
  type RunStep,
  type RunTermination,
  type Schedule,
  type ScheduleToken,
  type TaskOwnership,
  type TaskWait,
  type TemporalDecision,
  type TrustedHumanContext,
  type WaitResolution,
} from '@r4/contracts';
import { emitTelemetry, type StructuredLogger, type TelemetryEventName } from '@r4/observability';
import {
  lockOwnedExecution,
  workerPrincipal,
  type ExecutionRuntime,
  type OwnedExecution,
  type RecordStepCommand,
  type RunFailureHandoff,
  type RunFailureHandoffCause,
  type TurnCompletionGuard,
  type TurnCompletionVerdict,
} from './execution-runtime.js';
import { isTerminalTaskStatus } from './lifecycle.js';
import { finishRunWithin, parseOrThrow, transitionTaskWithin, updateTaskOrThrow, type PendingEvent } from './mutations.js';
import type { ExecutionStore, ExecutionUnitOfWork } from './ports.js';
import type { CreateTaskCommand, TaskRuntime } from './task-runtime.js';
import type { ConversationInputRef, TemporalPersistence, TurnObligation } from './temporal-ports.js';

export function temporalOf(uow: ExecutionUnitOfWork): TemporalPersistence {
  if (!uow.temporal) throw new PlatformError('internal', 'temporal_unavailable', 'temporal persistence is required');
  return uow.temporal;
}

export interface TemporalRuntimeOptions {
  store: ExecutionStore;
  execution: ExecutionRuntime;
  ids: IdGenerator;
  logger: StructuredLogger;
  /**
   * Scheduler composition only: the reconciliation policy stamped on
   * reconciliation work the first time it is claimed. There is no default —
   * attempts, backoff and deadline are explicit operator configuration.
   */
  reconciliationPolicy?: ReconciliationPolicy;
  /**
   * (R4-J4-R7-2) Turn Completion Guard mode. `enforce` (default): a silent
   * closing (`complete`, an agent `wait`) facing a pending conversational
   * input is deferred or refused for reconsideration. `observe`: the outcome
   * it would have had is only recorded (`turn.closure.would_*`); behaviour is
   * that of R7-1. It is the first canary gate and the rollback.
   */
  turnGuard?: TurnGuardMode;
  /**
   * (ADR-056 K3) Worker composition: every consultation of the agents this worker runs is without pause, whatever the
   * model wrote in `blocking` (model output is untrusted; L3 showed it omitted), and expires at the pack's `expiry` at
   * the latest (ADR-056: «expiresAt, o el SLA que fije el paquete»; given the decision instant and the task's latest
   * input): the model's `expiresAt` applies only when it is sooner, so the agent always wakes to tell the participant.
   * Absent: the model's `blocking` and `expiresAt` decide.
   */
  consultationsWithoutPause?: { readonly expiry: (at: { readonly now: string; readonly latestInputAt: string | null }) => string };
}

export const TURN_GUARD_MODES = ['enforce', 'observe'] as const;
export type TurnGuardMode = (typeof TURN_GUARD_MODES)[number];

/** (R4-J4-R7-2) The structural verdict on a silent closing (the model interprets the inputs; this checks durable facts). */
type ClosureVerdict =
  | { readonly kind: 'none' }
  | { readonly kind: 'unseen'; readonly input: ConversationInputRef }
  | { readonly kind: 'undelivered'; readonly input: ConversationInputRef }
  | { readonly kind: 'reconsider'; readonly input: ConversationInputRef; readonly obligation: TurnObligation }
  | { readonly kind: 'ratified'; readonly input: ConversationInputRef; readonly obligation: TurnObligation; readonly reconsider: NonNullable<TurnObligation['reconsider']> };

const TURN_REPLY_PENDING = { code: 'turn_reply_pending', message: 'not applied: the latest conversational input has no reply; reconsider it' } as const;
const TURN_CLOSURE_UNDELIVERED = 'turn_closure_undelivered';

/** (G2) No run can fix what the compiler keeps leaving out: a platform fault, so R7-1 hands the task to a person with the notice. */
function closureUndelivered(input: ConversationInputRef): PlatformError {
  return new PlatformError('conflict', TURN_CLOSURE_UNDELIVERED, `a closing needs what the model did not receive: input ${input.inputId} or its reconsideration was left out of the context`);
}

export type TemporalDecisionOutcome = { kind: 'continued' } | { kind: 'suspended'; termination: RunTermination };

const PLATFORM_ACTOR = 'temporal-runtime';

/**
 * (R4-I) Why the platform hands a task to humans on its own initiative:
 * `reason` is a status reason code (also the handoff's reason), `summary`
 * a platform-authored explanation for operators (never model output, never
 * shown to the model).
 */
export interface PlatformHold {
  readonly reason: string;
  readonly summary: string;
}

export interface SubmitInputOptions {
  /** (R4-I) Hold the task for humans before the input is recorded (no autonomous wake). */
  readonly hold?: PlatformHold;
  /**
   * (ADR-055) Record the input without waking the task: the platform already answered it (an opt-out). The input is
   * durable conversation memory and the next input wakes the task as usual. Ignored with `hold`.
   */
  readonly quiet?: boolean;
  /**
   * (ADR-028, amendment 2) A run failure is not a definitive handoff: this input releases the task's platform handoff
   * after a run failure that no human accepted, so the agent gets a new turn. The number is the bound: nothing is
   * released once more than this many such handoffs were opened on the task in the last hour (a failure that keeps
   * repeating stays with humans). Absent or 0: the handoff waits for a human, as before. Ignored with `hold` or `quiet`.
   */
  readonly resumeAfterRunFailure?: number;
}

export interface InputSubmissionResult {
  readonly inputId: string;
  readonly replayed: boolean;
  /** (R4-I) True when this submission placed a new platform hold on the task. */
  readonly held: boolean;
}

/**
 * (R4-I) Release of a platform hold by a trusted platform administration
 * caller — deployment tooling, never a model, never a request body, never a
 * human identity. `reason` is the hold reason code the caller may release
 * (any other open handoff is refused); `note` is the administrator's
 * operational reason, kept as durable evidence.
 */
export interface PlatformHoldRelease {
  readonly reason: string;
  readonly note: string;
  readonly actorRef: string;
  readonly correlationId: string;
}

function parsePlatformHoldRelease(release: PlatformHoldRelease): PlatformHoldRelease {
  parseOrThrow(statusReasonSchema, release.reason);
  if (typeof release.note !== 'string' || release.note.trim().length === 0 || release.note.length > 2000) {
    throw new PlatformError('validation', 'validation_failed', 'releasing a platform hold needs a non-empty note (at most 2000 characters)');
  }
  if (typeof release.actorRef !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(release.actorRef)) {
    throw new PlatformError('validation', 'validation_failed', 'a platform hold release needs a valid actor reference');
  }
  if (typeof release.correlationId !== 'string' || release.correlationId.length === 0 || release.correlationId.length > 200) {
    throw new PlatformError('validation', 'validation_failed', 'a platform hold release needs a correlation id');
  }
  return { reason: release.reason, note: release.note.trim(), actorRef: release.actorRef, correlationId: release.correlationId };
}

/**
 * (R4-I) Cancellation of a task by a trusted platform administration
 * caller (see `cancelTaskByPlatform`): `note` is the administrator's
 * operational reason, kept as durable evidence.
 */
export interface PlatformTaskCancellation {
  readonly note: string;
  readonly actorRef: string;
  readonly correlationId: string;
}

function parsePlatformCancellation(cancellation: PlatformTaskCancellation): PlatformTaskCancellation {
  if (typeof cancellation.note !== 'string' || cancellation.note.trim().length === 0 || cancellation.note.length > 2000) {
    throw new PlatformError('validation', 'validation_failed', 'a platform cancellation needs a non-empty note (at most 2000 characters)');
  }
  if (typeof cancellation.actorRef !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(cancellation.actorRef)) {
    throw new PlatformError('validation', 'validation_failed', 'a platform cancellation needs a valid actor reference');
  }
  if (typeof cancellation.correlationId !== 'string' || cancellation.correlationId.length === 0 || cancellation.correlationId.length > 200) {
    throw new PlatformError('validation', 'validation_failed', 'a platform cancellation needs a correlation id');
  }
  return { note: cancellation.note.trim(), actorRef: cancellation.actorRef, correlationId: cancellation.correlationId };
}

/** (Case idle close) The status reason of a task the platform closed because its conversation went idle. */
export const IDLE_TIMEOUT_REASON = 'idle_timeout';

/** Why a task is not closed as idle: what still needs it. */
export type IdleRefusal = 'not_waiting_for_input' | 'terminal_intent' | 'human_request_open' | 'action_unsettled' | 'delivery_open' | 'approval_pending' | 'recent_input';

/** The durable facts the idle rule reads, under the task row lock. */
export interface IdleFacts {
  readonly status: string;
  readonly waitKind: string | null;
  readonly terminalIntent: boolean;
  /** Human requests (consultation, approval, handoff) still `requested` or `active`. */
  readonly openHumanRequests: number;
  /** Action executions not resolved: prepared, executing or awaiting reconciliation. */
  readonly unsettledActions: number;
  /** Deliveries of the task's output still open: pending (or held), dispatching, or of unknown outcome. */
  readonly openDeliveries: number;
  readonly approvalPending: boolean;
  /** The newest input's receipt time on the temporal clock; the task's creation when it has none. */
  readonly lastActivityAt: string;
  readonly now: string;
  readonly idleForMs: number;
}

/**
 * (Case idle close) A task may be closed as idle only while it is suspended waiting for input (an agent's WAIT_UNTIL
 * is its own timer; a blocked task — human handoff, platform hold, reconciliation — is left to its owner), nothing
 * else needs it (a human request, an unresolved action, an open delivery, an approval to carry out) and its newest
 * input is at least `idleForMs` old. Null: idle.
 */
export function idleRefusal(f: IdleFacts): IdleRefusal | null {
  if (f.status !== 'waiting' || f.waitKind !== 'WAIT_FOR_INPUT') return 'not_waiting_for_input';
  if (f.terminalIntent) return 'terminal_intent';
  if (f.openHumanRequests > 0) return 'human_request_open';
  if (f.unsettledActions > 0) return 'action_unsettled';
  if (f.openDeliveries > 0) return 'delivery_open';
  if (f.approvalPending) return 'approval_pending';
  if (Date.parse(f.now) - Date.parse(f.lastActivityAt) < f.idleForMs) return 'recent_input';
  return null;
}

function parsePlatformHold(hold: PlatformHold): PlatformHold {
  parseOrThrow(statusReasonSchema, hold.reason);
  if (typeof hold.summary !== 'string' || hold.summary.trim().length === 0 || hold.summary.length > 2000) {
    throw new PlatformError('validation', 'validation_failed', 'a platform hold needs a non-empty summary (at most 2000 characters)');
  }
  return { reason: hold.reason, summary: hold.summary };
}

/**
 * Temporal Runtime (R4-E): durable authority over time, waits, wake-ups,
 * human ownership and cognitive goal changes. It never calls a model and
 * never chooses what the agent does next: a wake only makes a task runnable
 * again, and the next run's kernel decides from a freshly compiled context.
 *
 * Every operation is one transaction that row-locks the task first, so waits,
 * inputs, human decisions, takeovers, cancellation and schedule firings of
 * one task are serialized. Time is `r4_now()` (the temporal clock). Human
 * operations require a TrustedHumanContext produced by an authentication
 * adapter — never by a model, never from a request body.
 */
export class TemporalRuntime implements RunFailureHandoff, TurnCompletionGuard {
  readonly #options: TemporalRuntimeOptions;

  constructor(options: TemporalRuntimeOptions) {
    if (options.reconciliationPolicy) parseOrThrow(reconciliationPolicySchema, options.reconciliationPolicy);
    if (options.turnGuard !== undefined && !TURN_GUARD_MODES.includes(options.turnGuard)) {
      throw new PlatformError('validation', 'invalid_turn_guard', `turnGuard must be one of ${TURN_GUARD_MODES.join(', ')}`);
    }
    this.#options = options;
    // R4-J4-R7-2: the Turn Completion Guard of `complete` runs in the transaction that ends the run.
    options.execution.attachTurnCompletionGuard(this);
    // ADR-028: human ownership is this runtime's; the execution runtime hands failed-run tasks over through it.
    options.execution.attachRunFailureHandoff(this);
  }

  // -------------------------------------------------------------------------
  // Read side
  // -------------------------------------------------------------------------

  inspect(taskId: string) {
    return this.#options.store.transaction(async (uow) => {
      const task = await this.lockTask(uow, taskId);
      const p = temporalOf(uow);
      return {
        wait: await p.activeWait(taskId),
        waits: await p.listWaits(taskId),
        humans: await p.listHumans(taskId),
        schedules: await p.listSchedules(taskId),
        events: await p.events(taskId),
        ownership: await this.ownershipWithin(uow, task),
      };
    });
  }

  /** What needs a human: open requests, uncertain effects and reconciliation that ran out of attempts. */
  attention() {
    return this.#options.store.transaction(async (uow) => {
      const p = temporalOf(uow);
      const uncertain = await p.unresolved();
      const exhausted: Schedule[] = [];
      for (const execution of uncertain) {
        const schedule = await p.scheduleFor('reconciliation', execution.executionId);
        if (schedule?.status === 'exhausted') exhausted.push(schedule);
      }
      return {
        requests: (await p.listHumans()).filter((h) => h.status === 'requested' || h.status === 'active'),
        uncertainExecutions: uncertain,
        exhaustedReconciliations: exhausted,
      };
    });
  }

  /** Who may act as owner now. `blocked` alone is never enough: this says why. */
  async ownershipWithin(uow: ExecutionUnitOfWork, task: AgentTask): Promise<TaskOwnership> {
    const p = temporalOf(uow);
    const handoff = await p.activeHandoff(task.taskId);
    const wait = await p.activeWait(task.taskId);
    const intent = await p.terminalIntent(task.taskId);
    const uncertain = await uow.countUncertainActionExecutions(task.taskId);
    const blockedBy: TaskOwnership['blockedBy'][number][] = [];
    if (handoff) blockedBy.push('human_handoff');
    if (uncertain > 0 && task.status !== 'running') blockedBy.push('uncertain_action');
    if (wait?.kind === 'WAIT_FOR_APPROVAL') blockedBy.push('approval');
    else if (wait && !handoff && wait.kind !== 'WAIT_FOR_RECONCILIATION') blockedBy.push('wait');
    const owner: TaskOwnership['owner'] = isTerminalTaskStatus(task.status) ? 'none' : handoff?.status === 'active' ? 'human' : handoff ? 'none' : 'agent';
    return { owner, humanRef: handoff?.status === 'active' ? handoff.humanRef : null, blockedBy, terminalIntent: intent?.targetStatus ?? null };
  }

  // -------------------------------------------------------------------------
  // Agent decisions (under the worker's lease)
  // -------------------------------------------------------------------------

  /**
   * Applies a validated temporal decision atomically with its step. A goal
   * change continues the run (or is refused, recoverably); a wait, a
   * consultation or a handoff request suspends the run and releases the lease.
   */
  async decide(token: LeaseToken, command: RecordStepCommand, decision: TemporalDecision): Promise<TemporalDecisionOutcome> {
    parseOrThrow(agentDecisionSchema, decision);
    if (fingerprint(command.decision) !== fingerprint(decision) || command.outcome !== 'recorded') {
      throw new PlatformError('validation', 'temporal_decision_mismatch', 'the recorded step must contain the proposed temporal decision');
    }
    return this.write(async (uow, events) => {
      const owned = await lockOwnedExecution(uow, token);
      const p = temporalOf(uow);
      const now = await p.now();
      if (decision.type === 'manage_goal') {
        const rejection = await this.#goalRejection(uow, owned.task, decision);
        if (rejection) {
          // Cognitive state, not an effect: a stale or foreign reference is refused and shown back, never fatal.
          await this.#options.execution.appendStepWithin(uow, owned, token, { ...command, outcome: 'refused', error: rejection }, now, events);
          await this.event(uow, owned.task, owned.run.runId, 'goal.change.rejected', now, events, { operation: decision.change.operation, code: rejection.code });
          return { kind: 'continued' };
        }
        await this.#options.execution.appendStepWithin(uow, owned, token, command, now, events);
        await this.#applyGoalChange(uow, owned.task, decision, now, events);
        return { kind: 'continued' };
      }

      // R4-J4-R7-1: a value the model chose that the platform cannot use (a past expiry, an unknown reference) is
      // refused and shown back, like a goal rejection — never a terminal internal failure.
      const rejection = decision.type === 'wait' ? null : await this.#humanRequestRejection(uow, owned.task, decision, now);
      if (rejection) {
        await this.#options.execution.appendStepWithin(uow, owned, token, { ...command, outcome: 'refused', error: rejection }, now, events);
        await this.event(uow, owned.task, owned.run.runId, 'temporal.decision.rejected', now, events, { decisionType: decision.type, code: rejection.code });
        return { kind: 'continued' };
      }

      // (ADR-056 D1) A consultation without pause: recorded with its step, and the run goes on — the agent still has to
      // answer the participant this turn. The human's answer (or its expiry) wakes the task later, like an input.
      if (decision.type === 'request_consultation' && (decision.blocking === false || this.#options.consultationsWithoutPause !== undefined)) {
        const sla = this.#options.consultationsWithoutPause;
        // The pack's SLA is also a ceiling: a far-future expiry from the model (untrusted) never defeats it.
        const ceiling = sla === undefined ? null : sla.expiry({ now, latestInputAt: (await p.idleActivity(owned.task.taskId)).latestInputAt });
        const expiresAt = ceiling === null ? decision.expiresAt ?? null : decision.expiresAt && Date.parse(decision.expiresAt) < Date.parse(ceiling) ? decision.expiresAt : ceiling;
        await this.#options.execution.appendStepWithin(uow, owned, token, command, now, events);
        const requestId = this.#options.ids.next();
        await p.insertHuman({
          requestId, taskId: owned.task.taskId, runId: owned.run.runId, status: 'requested', humanRef: null, createdAt: now, updatedAt: now, correlationId: owned.task.correlationId,
          kind: 'consultation', expiresAt,
          payload: { question: decision.question, contextRefs: decision.contextRefs, ...(decision.options ? { options: decision.options } : {}), blocking: false },
        });
        await this.event(uow, owned.task, requestId, 'consultation.requested', now, events, { blocking: false });
        await this.#replyOnSuccessWithin(uow, owned, token, command, decision, now, events);
        if (expiresAt) await this.scheduleWithin(uow, owned.task, 'human_expiry', requestId, expiresAt, now, events);
        return { kind: 'continued' };
      }

      // R4-J4-R7-2 (Turn Completion Guard): an agent WAIT_FOR_INPUT that leaves the latest conversational input without
      // a reply is refused once for reconsideration; repeated with the episode in context, it is ratified and recorded.
      // WAIT_UNTIL is not a closing: its timer is a verifiable resumption and the input stays pending for the next one.
      // (G2) The platform wait that closes a turn answers only for what its response never received.
      const closing = decision.type === 'wait' && decision.condition.kind === 'WAIT_FOR_INPUT';
      const closure = closing ? await this.#waitClosure(uow, owned.task, command.inputHorizonSnapshotId !== undefined ? command.inputHorizonSnapshotId : (command.contextSnapshotId ?? null), command.origin === 'platform', now, events) : null;
      if (closure?.kind === 'reconsider') {
        const refused = await this.#options.execution.appendStepWithin(uow, owned, token, { ...command, outcome: 'refused', error: TURN_REPLY_PENDING }, now, events);
        await this.#reconsider(uow, owned.task, 'wait', closure, refused.stepId, now, events);
        return { kind: 'continued' };
      }

      const recorded = await this.#options.execution.appendStepWithin(uow, owned, token, command, now, events);
      if (closure?.kind === 'ratified') await this.#closedWithoutReply(uow, owned.task, 'wait', closure, recorded.stepId, now, events);
      let referenceId: string | null = null;
      let kind: TaskWait['kind'];
      let dueAt: string | null = null;
      if (decision.type === 'wait') {
        kind = decision.condition.kind;
        dueAt = decision.condition.kind === 'WAIT_UNTIL' ? decision.condition.until : null;
      } else {
        referenceId = this.#options.ids.next();
        const base = { requestId: referenceId, taskId: owned.task.taskId, runId: owned.run.runId, status: 'requested' as const, humanRef: null, createdAt: now, updatedAt: now, correlationId: owned.task.correlationId };
        const request: HumanRequest =
          decision.type === 'request_consultation'
            ? { ...base, kind: 'consultation', expiresAt: decision.expiresAt ?? null, payload: { question: decision.question, contextRefs: decision.contextRefs, ...(decision.options ? { options: decision.options } : {}) } }
            : { ...base, kind: 'handoff', expiresAt: null, payload: { summary: decision.summary, contextRefs: decision.contextRefs, initiatedBy: 'agent' } };
        await p.insertHuman(request);
        await this.event(uow, owned.task, referenceId, request.kind === 'consultation' ? 'consultation.requested' : 'handoff.requested', now, events);
        await this.#replyOnSuccessWithin(uow, owned, token, command, decision, now, events);
        if (request.expiresAt) await this.scheduleWithin(uow, owned.task, 'human_expiry', referenceId, request.expiresAt, now, events);
        kind = 'WAIT_FOR_HUMAN';
      }
      const reason = decision.type === 'request_handoff' ? 'human_handoff' : 'waiting';
      const active = (await uow.findActiveRun(owned.task.taskId))!;
      const run = await finishRunWithin(uow, active, { status: 'suspended', termination: { reason, code: reason, message: 'task suspended by a structured agent decision' }, correlationId: owned.task.correlationId }, now, events);
      const task = await transitionTaskWithin(uow, this.#options.ids, owned.task, reason === 'human_handoff' ? 'blocked' : 'waiting', reason, workerPrincipal(token.owner), owned.task.correlationId, now, events);
      await uow.releaseLease(token);
      const wait = await this.#openWait(uow, task, run.runId, kind, referenceId, dueAt, now, events);
      if (dueAt) await this.scheduleWithin(uow, task, 'wake', wait.waitId, dueAt, now, events);
      // Input that arrived while the model was deciding must not be stranded behind a stale wait. The
      // turn-closing wait (R4-J1E-R2.2) is judged against the snapshot of the call that drafted the response.
      const horizon = command.inputHorizonSnapshotId !== undefined ? command.inputHorizonSnapshotId : (command.contextSnapshotId ?? null);
      if ((kind === 'WAIT_FOR_INPUT' || kind === 'WAIT_UNTIL') && (await p.hasUnseenInput(task.taskId, horizon))) {
        const woken = await this.wakeWithin(uow, task, wait, 'input', now, events);
        if (woken.status === 'running') await this.cancelSchedulesWithin(uow, woken, now, events, wait.waitId);
      } else if ((kind === 'WAIT_FOR_INPUT' || kind === 'WAIT_UNTIL') && (await p.hasUnseenConsultationOutcome(task.taskId, horizon))) {
        // (ADR-056 D1) The team answered (or the consultation expired) while this run was deciding: never strand it.
        const woken = await this.wakeWithin(uow, task, wait, 'human', now, events);
        if (woken.status === 'running') await this.cancelSchedulesWithin(uow, woken, now, events, wait.waitId);
      }
      return { kind: 'suspended', termination: run.termination! };
    });
  }

  /**
   * (ADR-056 D1) The answer to (or the expiry of) a non-pausing consultation wakes a task that waits for its
   * participant, like an input. A running task sees it in its next context; a human owner keeps the task (wakeWithin).
   */
  async #wakeForConsultation(uow: ExecutionUnitOfWork, task: AgentTask, request: HumanRequest, wait: TaskWait | null | undefined, now: string, events: PendingEvent[]): Promise<void> {
    if (request.kind !== 'consultation' || request.payload.blocking !== false) return;
    if (wait?.kind !== 'WAIT_FOR_INPUT' && wait?.kind !== 'WAIT_UNTIL') return;
    const woken = await this.wakeWithin(uow, task, wait, 'human', now, events);
    if (woken.status === 'running') await this.cancelSchedulesWithin(uow, woken, now, events, wait.waitId);
  }

  /**
   * (ADR-079 D4) The reply a consultation or handoff request carried, recorded
   * verbatim as the turn's response (a token-free platform step, drafted by
   * the request's own model call) in the transaction that registered the
   * request — so it exists only if the request does. A refused request never
   * reaches here: its text is discarded and the agent is asked again.
   */
  async #replyOnSuccessWithin(uow: ExecutionUnitOfWork, owned: OwnedExecution, token: LeaseToken, command: RecordStepCommand, decision: TemporalDecision, now: string, events: PendingEvent[]): Promise<void> {
    if (decision.type !== 'request_consultation' && decision.type !== 'request_handoff') return;
    if (decision.replyOnSuccess === undefined) return;
    const run = (await uow.findActiveRun(owned.task.taskId))!;
    await this.#options.execution.appendStepWithin(uow, { task: owned.task, run }, token, {
      runId: command.runId,
      iteration: command.iteration + 1,
      decision: { type: 'respond', content: decision.replyOnSuccess },
      outcome: 'recorded',
      usage: { inputTokens: 0, outputTokens: 0 },
      origin: 'platform',
      contextSnapshotId: command.contextSnapshotId ?? null,
    }, now, events);
  }

  /** (R4-J4-R7-1) Model-supplied values of a consultation or handoff request the platform refuses, recoverably. */
  async #humanRequestRejection(uow: ExecutionUnitOfWork, task: AgentTask, decision: Exclude<TemporalDecision, ManageGoalDecision | { type: 'wait' }>, now: string): Promise<{ code: 'unknown_evidence' | 'expiry_in_past'; message: string } | null> {
    const known = new Set((await uow.listObservations(task.taskId)).map((o) => o.observationId));
    if (decision.contextRefs.some((id) => !known.has(id))) return { code: 'unknown_evidence', message: 'human context references must be observations of this task' };
    if (decision.type === 'request_consultation' && decision.expiresAt && Date.parse(decision.expiresAt) <= Date.parse(now)) {
      return { code: 'expiry_in_past', message: 'consultation expiry must be in the future' };
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Turn Completion Guard (R4-J4-R7-2; R4_J4_R7_DESIGN §4)
  // -------------------------------------------------------------------------

  /**
   * `complete`, inside the transaction that ends the run (task row locked,
   * step appended). P-2/P-3: an open human request, an uncertain effect or a
   * terminal intent refuse it (`turn_closure_blocked`, a platform fault the
   * kernel records; R7-1 hands the task over). P-1: an input the deciding
   * call never evaluated defers it; one the model did not receive, or a
   * reconsideration left out of its context, refuses it the same way (G2). The
   * frontier without a reply defers it for reconsideration; the same frontier
   * closed again with the episode in context is a ratification by the same
   * model, never a verification.
   */
  async completionWithin(uow: ExecutionUnitOfWork, task: AgentTask, step: RunStep, events: PendingEvent[]): Promise<TurnCompletionVerdict> {
    const p = temporalOf(uow);
    const now = await p.now();
    const humans = await p.listHumans(task.taskId);
    const blocked =
      // A pausing consultation still open was superseded by a takeover or a hold (G2).
      humans.some((h) => h.kind !== 'consultation' && (h.status === 'requested' || h.status === 'active')) ||
      (await uow.countUncertainActionExecutions(task.taskId)) > 0 ||
      (await p.terminalIntent(task.taskId)) !== null;
    // (ADR-056) A consultation without pause outlives the turn that asked it. Ending the task would leave it on the
    // team's list with nobody able to answer it (409 task_terminal), or drop an answer this run never saw.
    const owed = humans.some((h) => h.kind === 'consultation' && h.status === 'requested' && h.payload.blocking === false) || (await p.hasUnseenConsultationOutcome(task.taskId, step.contextSnapshotId));
    const done: TurnCompletionVerdict = owed ? { kind: 'answer_owed' } : { kind: 'complete' };
    const verdict = await this.#closureVerdict(p, task.taskId, step.contextSnapshotId);
    if (this.#options.turnGuard === 'observe') {
      const code = blocked ? 'turn_closure_blocked' : verdict.kind === 'unseen' ? 'turn_input_unseen' : verdict.kind === 'undelivered' ? TURN_CLOSURE_UNDELIVERED : verdict.kind === 'reconsider' ? TURN_REPLY_PENDING.code : null;
      if (code) await this.event(uow, task, verdict.kind === 'none' ? task.taskId : verdict.input.inputId, 'turn.closure.would_defer', now, events, { decision: 'complete', code, stepId: step.stepId });
      return done;
    }
    if (blocked) throw new PlatformError('conflict', 'turn_closure_blocked', 'a task with an open human request, an uncertain effect or a terminal intent cannot complete');
    switch (verdict.kind) {
      case 'none':
        return done;
      case 'unseen':
        return { kind: 'deferred', code: 'turn_input_unseen', inputId: verdict.input.inputId };
      case 'undelivered':
        throw closureUndelivered(verdict.input);
      case 'reconsider':
        await this.#reconsider(uow, task, 'complete', verdict, step.stepId, now, events);
        return { kind: 'deferred', code: TURN_REPLY_PENDING.code, inputId: verdict.input.inputId };
      case 'ratified':
        await this.#closedWithoutReply(uow, task, 'complete', verdict, step.stepId, now, events);
        return done;
    }
  }

  async waitForAnswerWithin(uow: ExecutionUnitOfWork, task: AgentTask, run: AgentRun, step: RunStep, actor: Principal, events: PendingEvent[]): Promise<AgentTask> {
    const p = temporalOf(uow);
    const now = await p.now();
    const waiting = await transitionTaskWithin(uow, this.#options.ids, task, 'waiting', 'waiting', actor, task.correlationId, now, events);
    const wait = await this.#openWait(uow, waiting, run.runId, 'WAIT_FOR_INPUT', null, null, now, events);
    return (await p.hasUnseenConsultationOutcome(task.taskId, step.contextSnapshotId)) ? this.wakeWithin(uow, waiting, wait, 'human', now, events) : waiting;
  }

  /** A `wait` for input. UNSEEN is left to the existing horizon wake (F3); `observe` only records. */
  async #waitClosure(uow: ExecutionUnitOfWork, task: AgentTask, horizon: string | null, platform: boolean, now: string, events: PendingEvent[]): Promise<ClosureVerdict | null> {
    const verdict = await this.#closureVerdict(temporalOf(uow), task.taskId, horizon);
    if (verdict.kind === 'none' || verdict.kind === 'unseen' || (platform && verdict.kind !== 'undelivered')) return null;
    if (this.#options.turnGuard === 'observe') {
      const code = verdict.kind === 'undelivered' ? TURN_CLOSURE_UNDELIVERED : verdict.kind === 'reconsider' ? TURN_REPLY_PENDING.code : null;
      if (code) await this.event(uow, task, verdict.input.inputId, 'turn.closure.would_refuse', now, events, { decision: 'wait', code });
      return null;
    }
    if (verdict.kind === 'undelivered') throw closureUndelivered(verdict.input);
    return verdict;
  }

  async #closureVerdict(p: TemporalPersistence, taskId: string, horizon: string | null): Promise<ClosureVerdict> {
    const o = await p.turnObligation(taskId, horizon);
    if (o.unseen) return { kind: 'unseen', input: o.unseen };
    if (o.undelivered) return { kind: 'undelivered', input: o.undelivered };
    if (o.frontier === null || o.covered) return { kind: 'none' };
    if (o.reconsider === null) return { kind: 'reconsider', input: o.frontier, obligation: o };
    // Informed: the reconsideration of THIS frontier was in the deciding call's context. A newer input is a new frontier.
    if (o.reconsider.shown) return { kind: 'ratified', input: o.frontier, obligation: o, reconsider: o.reconsider };
    // One reconsideration per frontier, and the compiler left this one out: asking again would ask the same call again.
    return { kind: 'undelivered', input: o.frontier };
  }

  async #reconsider(uow: ExecutionUnitOfWork, task: AgentTask, decision: 'complete' | 'wait', verdict: Extract<ClosureVerdict, { kind: 'reconsider' }>, stepId: string, now: string, events: PendingEvent[]): Promise<void> {
    const { input, obligation } = verdict;
    await this.event(uow, task, input.inputId, 'turn.closure.reconsider', now, events, { decision, code: TURN_REPLY_PENDING.code, stepId, memoryItemId: `memory:${input.memoryEntryId}`, receivedAt: input.receivedAt, pendingItemIds: obligation.pending.map((i) => `memory:${i.memoryEntryId}`) });
  }

  /** INV-S4: covers this frontier and what it left unanswered (`inputIds`), nothing later; `basis` says what it is — the same model's ratification. */
  async #closedWithoutReply(uow: ExecutionUnitOfWork, task: AgentTask, decision: 'complete' | 'wait', verdict: Extract<ClosureVerdict, { kind: 'ratified' }>, stepId: string, now: string, events: PendingEvent[]): Promise<void> {
    const { input, obligation, reconsider } = verdict;
    await this.event(uow, task, input.inputId, 'turn.closed_without_reply', now, events, {
      basis: 'model_ratification', decision, stepIds: [reconsider.stepId, stepId], reconsiderEventId: reconsider.eventId, inputIds: obligation.pending.map((i) => i.inputId),
      hadPriorReply: obligation.hadPriorReply, trailingCount: obligation.trailingCount, policy: 'closure.v1',
    });
  }

  /** Recoverable refusals only; anything else (corruption, conflicts) still throws. */
  async #goalRejection(uow: ExecutionUnitOfWork, task: AgentTask, decision: ManageGoalDecision): Promise<{ code: GoalRejectionCode; message: string } | null> {
    const { change } = decision;
    const id = change.operation === 'create' ? change.parentGoalId : change.goalId;
    const target = await uow.lockGoal(id);
    if (!target) return { code: 'goal_not_found', message: `goal ${id} does not exist` };
    if (target.taskId !== task.taskId) return { code: 'goal_task_mismatch', message: `goal ${id} does not belong to this task` };
    if (target.status !== 'active') return { code: 'goal_not_active', message: `goal ${id} is ${target.status}: a closed goal cannot be changed, focused or extended` };
    return null;
  }

  async #applyGoalChange(uow: ExecutionUnitOfWork, task: AgentTask, decision: ManageGoalDecision, now: string, events: PendingEvent[]): Promise<void> {
    const { change } = decision;
    const target = (await uow.lockGoal(change.operation === 'create' ? change.parentGoalId : change.goalId))!;
    let goalId = target.goalId;
    if (change.operation === 'create') {
      // The parent exists, is active and belongs to this task; a fresh child cannot close a cycle.
      const goal = parseOrThrow(goalSchema, {
        goalId: this.#options.ids.next(), taskId: task.taskId, parentGoalId: target.goalId, description: change.description, successCriteria: change.successCriteria,
        status: 'active', origin: 'agent', version: 1, correlationId: task.correlationId, createdAt: now, updatedAt: now,
      });
      await uow.insertGoal(goal);
      goalId = goal.goalId;
      await this.event(uow, task, goal.goalId, 'goal.created', now, events, { parentGoalId: target.goalId });
    } else if (change.operation === 'complete' || change.operation === 'abandon') {
      const status = change.operation === 'complete' ? 'achieved' : 'abandoned';
      if (!(await uow.updateGoal({ ...target, status, version: target.version + 1, updatedAt: now }, target.version))) {
        throw new PlatformError('conflict', 'version_conflict', 'goal changed concurrently');
      }
      await this.event(uow, task, target.goalId, change.operation === 'complete' ? 'goal.completed' : 'goal.abandoned', now, events, { lifetimeMs: Date.parse(now) - Date.parse(target.createdAt) });
    }
    // Closing a goal never moves focus implicitly: the agent returns to the root explicitly.
    if (change.operation === 'focus' || (change.operation === 'create' && change.makeCurrent)) {
      await updateTaskOrThrow(uow, { ...task, currentGoalId: goalId, version: task.version + 1, updatedAt: now }, task.version);
      await this.event(uow, task, goalId, 'goal.focus.changed', now, events, { from: task.currentGoalId });
    }
  }

  // -------------------------------------------------------------------------
  // Inbound input
  // -------------------------------------------------------------------------

  /**
   * Canonical inbound input. Idempotent on (task, source, external key): the
   * same event re-delivered is one durable input and one effective wake. A
   * task waiting for input — or waiting until a time (interruptible) — wakes
   * now; its timer is cancelled so it can never wake the task again.
   */
  async submitInput(taskId: string, input: InputSubmission, actor: Principal, correlationId: string, options: SubmitInputOptions = {}): Promise<InputSubmissionResult> {
    const body = parseOrThrow(inputSubmissionSchema, input);
    const principal = parseOrThrow(principalSchema, actor);
    const hold = options.hold === undefined ? undefined : parsePlatformHold(options.hold);
    return this.write(async (uow, events) => {
      const task = await this.lockTask(uow, taskId);
      return this.#submitInputWithin(uow, events, task, body, principal, correlationId, hold, options.quiet === true, options.resumeAfterRunFailure ?? 0);
    });
  }

  /**
   * (R4-I) Creates a task together with its first canonical input, in ONE
   * transaction: no worker can ever claim the task before the input that
   * motivated it exists (a task created first and fed later could run on an
   * empty conversation). With `hold`, the task is also born held for humans
   * (a platform-initiated handoff, visible in `attention()`), so it is never
   * claimable at all until a human releases it.
   *
   * Idempotent end to end: the task by its creation idempotency key, the
   * input by (task, source, external key). A replay (e.g. a re-delivered
   * inbound event, or a concurrent sibling event of the same new
   * conversation) submits the input to the already existing task.
   */
  async createTaskWithInput(tasks: TaskRuntime, command: CreateTaskCommand, input: InputSubmission, actor: Principal, options: SubmitInputOptions = {}): Promise<InputSubmissionResult & { taskId: string; taskReplayed: boolean }> {
    if (command.idempotencyKey === undefined) throw new PlatformError('validation', 'idempotency_key_required', 'a task created with its first input must carry an idempotency key');
    const body = parseOrThrow(inputSubmissionSchema, input);
    const principal = parseOrThrow(principalSchema, actor);
    const hold = options.hold === undefined ? undefined : parsePlatformHold(options.hold);
    const prepared = await tasks.prepareCreate(command);
    return this.write(async (uow, events) => {
      const created = await tasks.createWithin(uow, prepared, events);
      const task = await this.lockTask(uow, created.taskId);
      const submitted = await this.#submitInputWithin(uow, events, task, body, principal, command.correlationId, hold);
      return { ...submitted, taskId: created.taskId, taskReplayed: created.replayed };
    });
  }

  async #submitInputWithin(uow: ExecutionUnitOfWork, events: PendingEvent[], locked: AgentTask, body: InputSubmission, principal: Principal, correlationId: string, hold: PlatformHold | undefined, quiet = false, resume = 0): Promise<InputSubmissionResult> {
    let task = locked;
    const taskId = task.taskId;
    const p = temporalOf(uow);
    const now = await p.now();
    const hash = fingerprint({ body, principal });
    const existing = await p.input(taskId, body.sourceRef, body.externalKey);
    if (existing) {
      if (existing.requestHash !== hash) throw new PlatformError('conflict', 'idempotency_key_reused', 'input identity already has different content or actor');
      return { inputId: existing.inputId, replayed: true, held: false };
    }
    if (isTerminalTaskStatus(task.status) || (await p.terminalIntent(taskId))) {
      throw new PlatformError('conflict', 'task_not_accepting_input', 'the task is terminal or awaiting its terminal status');
    }
    // (R4-I) A hold is applied BEFORE the input exists, in the same transaction:
    // the input can then never wake the task into autonomous work.
    const held = hold !== undefined && (await this.holdForHumansWithin(uow, task, hold, now, events));
    if (held) task = await this.lockTask(uow, taskId);
    const inputId = this.#options.ids.next();
    const memoryEntryId = this.#options.ids.next();
    // The C2 ingestion seam: what was said is CONVERSATIONAL memory, recorded by the resolved principal.
    await uow.insertMemoryEntry(parseOrThrow(memoryEntrySchema, {
      entryId: memoryEntryId, taskId, memoryType: 'CONVERSATIONAL', occurredAt: body.occurredAt, recordedAt: now, recordedBy: principal, correlationId,
      content: { actor: { role: 'participant', ref: principal.ref }, text: body.content, interactionRef: inputId },
    }));
    await p.insertInput({ inputId, taskId, sourceRef: body.sourceRef, externalKey: body.externalKey, requestHash: hash, memoryEntryId, actorKind: principal.kind, actorRef: principal.ref, receivedAt: now, correlationId, ...(body.context ? { context: body.context } : {}) });
    await this.event(uow, task, inputId, 'task.input.received', now, events, { sourceRef: body.sourceRef });
    if (resume > 0 && !quiet && hold === undefined) await this.#resumeAfterRunFailureWithin(uow, task, resume, now, events);
    const wait = quiet && !held ? null : await p.activeWait(taskId);
    if (wait?.kind === 'WAIT_FOR_INPUT' || wait?.kind === 'WAIT_UNTIL') {
      const woken = await this.wakeWithin(uow, task, wait, 'input', now, events);
      if (woken.status === 'running') await this.cancelSchedulesWithin(uow, task, now, events, wait.waitId);
    }
    return { inputId, replayed: false, held };
  }

  /**
   * (R4-I) A platform-initiated hold: the task is handed to humans with a
   * platform reason code (e.g. autonomy disabled by an operator control, the
   * conversation outside an enabled cohort) — the same durable mechanism as
   * an agent- or operator-requested handoff (E), visible in `attention()`.
   * Any active run is suspended at once (its worker's next fenced write or
   * heartbeat fails), the open wait is superseded and no autonomous claim is
   * possible until a human releases it. A task that already has a requested
   * or active handoff is left as it is (humans already own it): returns false.
   * The summary is platform-authored and never shown to the model.
   */
  async holdForHumansWithin(uow: ExecutionUnitOfWork, locked: AgentTask, hold: PlatformHold, now: string, events: PendingEvent[]): Promise<boolean> {
    const p = temporalOf(uow);
    if (isTerminalTaskStatus(locked.status)) throw new PlatformError('conflict', 'task_terminal', 'a terminal task cannot be held');
    if (await p.activeHandoff(locked.taskId)) return false;
    const active = await uow.findActiveRun(locked.taskId);
    if (active) {
      await finishRunWithin(uow, active, { status: 'suspended', termination: { reason: 'human_handoff', code: 'platform_hold', message: 'the platform handed the task to humans' }, correlationId: locked.correlationId }, now, events);
    }
    const lease = await uow.lockTaskLease(locked.taskId);
    if (lease?.lease) await uow.releaseLease(lease.lease);
    let task = await this.lockTask(uow, locked.taskId);
    const request = parseOrThrow(humanRequestSchema, {
      requestId: this.#options.ids.next(), taskId: task.taskId, runId: active?.runId ?? null, kind: 'handoff', status: 'requested', humanRef: null,
      createdAt: now, updatedAt: now, expiresAt: null, correlationId: task.correlationId,
      payload: { summary: hold.summary, contextRefs: [], initiatedBy: 'platform', reason: hold.reason },
    });
    await p.insertHuman(request);
    await this.event(uow, task, request.requestId, 'handoff.requested', now, events, { initiatedBy: 'platform', reason: hold.reason });
    const wait = await p.activeWait(task.taskId);
    if (wait) {
      await p.finishWait(wait.waitId, 'cancelled', 'handoff', now);
      await this.event(uow, task, wait.waitId, 'task.wait.completed', now, events, { resolution: 'handoff', durationMs: Date.parse(now) - Date.parse(wait.createdAt) });
      await this.cancelSchedulesWithin(uow, task, now, events, wait.waitId);
    }
    if (task.status !== 'blocked') {
      task = await transitionTaskWithin(uow, this.#options.ids, task, 'blocked', hold.reason, { kind: 'system', ref: PLATFORM_ACTOR }, task.correlationId, now, events);
    }
    await this.#openWait(uow, task, active?.runId ?? null, 'WAIT_FOR_HUMAN', request.requestId, null, now, events);
    return true;
  }

  /**
   * (R4-I) The inverse of `holdForHumansWithin`, for a trusted platform
   * caller: the task's open handoff must be platform-initiated with exactly
   * `release.reason` and still `requested` (no human accepted it). It takes
   * the same transition as a human cancelling a requested handoff —
   * `requested → cancelled`, its timers cancelled, its WAIT_FOR_HUMAN woken
   * through `wakeWithin` (so terminal intent, uncertain effects and a newer
   * human owner still win). It never starts a run, never calls a model and
   * never touches delivery: the task only becomes claimable again. Agent-,
   * operator- or differently-caused handoffs are refused untouched.
   */
  async releasePlatformHold(taskId: string, release: PlatformHoldRelease): Promise<HumanRequest> {
    const body = parsePlatformHoldRelease(release);
    return this.write(async (uow, events) => {
      const task = await this.lockTask(uow, taskId);
      const p = temporalOf(uow);
      const now = await p.now();
      if (isTerminalTaskStatus(task.status)) throw new PlatformError('conflict', 'task_terminal', 'the task is already terminal');
      const handoff = await p.activeHandoff(taskId);
      if (!handoff) throw new PlatformError('conflict', 'platform_hold_not_open', 'the task has no open hold (already released or never held)');
      if (handoff.payload.initiatedBy !== 'platform' || handoff.payload.reason !== body.reason) {
        throw new PlatformError('precondition', 'platform_hold_mismatch', `the task's open handoff is not a platform hold for ${body.reason}; it needs a human`);
      }
      if (handoff.status !== 'requested') throw new PlatformError('precondition', 'handoff_owned_by_human', 'a human owns the task; only that human can release it');
      return this.#releaseRequestedHandoffWithin(uow, task, handoff, { outcome: 'platform_release', content: body.note }, 'human', now, events, body.actorRef, body.correlationId);
    });
  }

  /** `requested → cancelled` for a platform handoff nobody accepted: its timers cancelled, its WAIT_FOR_HUMAN woken through `wakeWithin`. */
  async #releaseRequestedHandoffWithin(uow: ExecutionUnitOfWork, task: AgentTask, handoff: Handoff, data: Record<string, unknown>, resolution: WaitResolution, now: string, events: PendingEvent[], actorRef?: string, correlationId?: string): Promise<HumanRequest> {
    const p = temporalOf(uow);
    const updated: HumanRequest = { ...handoff, status: 'cancelled', updatedAt: now };
    await p.updateHuman(updated);
    await this.event(uow, task, handoff.requestId, 'handoff.cancelled', now, events, {
      kind: 'handoff', status: 'cancelled', initiatedBy: 'platform', reason: handoff.payload.reason, ...data, latencyMs: Date.parse(now) - Date.parse(handoff.createdAt),
    }, actorRef, null, correlationId);
    await this.cancelSchedulesWithin(uow, task, now, events, handoff.requestId);
    const wait = await p.activeWait(task.taskId);
    if (wait?.referenceId === handoff.requestId) await this.wakeWithin(uow, task, wait, resolution, now, events);
    return updated;
  }

  /**
   * (ADR-028, amendment 2) The contact wrote again after a run failure handed the task to humans and nobody accepted
   * it: the handoff is released (the same transition as `releasePlatformHold`) and the input wakes the task for a new
   * run on a fresh context. A human owner (`active`), an agent- or operator-opened handoff, a platform hold (kill
   * switch, rollout) and an uncertain effect (`wakeWithin`) all still win. Bounded: with more than `maxPerHour`
   * run-failure handoffs on the task in the last hour, the failure is not transient and the task stays with humans.
   */
  async #resumeAfterRunFailureWithin(uow: ExecutionUnitOfWork, task: AgentTask, maxPerHour: number, now: string, events: PendingEvent[]): Promise<void> {
    const p = temporalOf(uow);
    const afterRunFailure = (h: HumanRequest): h is Handoff => h.kind === 'handoff' && h.payload.initiatedBy === 'platform' && (RUN_FAILURE_HANDOFF_REASONS as readonly string[]).includes(h.payload.reason ?? '');
    const handoff = await p.activeHandoff(task.taskId);
    if (!handoff || handoff.status !== 'requested' || !afterRunFailure(handoff)) return;
    const since = Date.parse(now) - 3_600_000;
    const recent = (await p.listHumans(task.taskId)).filter((h) => afterRunFailure(h) && Date.parse(h.createdAt) >= since).length;
    if (recent > maxPerHour) return;
    await this.#releaseRequestedHandoffWithin(uow, task, handoff, { outcome: 'input_resume', recentRunFailureHandoffs: recent }, 'input', now, events);
  }

  // -------------------------------------------------------------------------
  // Human collaboration
  // -------------------------------------------------------------------------

  /**
   * A human's answer, approval decision or handoff transition. Idempotent on
   * (request, responseKey); exactly one terminal decision per request (the
   * task lock serializes concurrent responses). The human's text is durable
   * evidence with human provenance — never canonical business state.
   */
  async respondHuman(requestId: string, response: HumanResponse, context: TrustedHumanContext): Promise<HumanRequest> {
    const human = parseOrThrow(trustedHumanContextSchema, context);
    const body = parseOrThrow(humanResponseSchema, response);
    return this.write(async (uow, events) => {
      const p = temporalOf(uow);
      const found = await p.human(requestId);
      if (!found) throw new PlatformError('not_found', 'human_request_not_found', 'human request not found');
      const task = await this.lockTask(uow, found.taskId);
      const request = (await p.human(requestId))!;
      const now = await p.now();
      requireScope(human, request.kind === 'consultation' ? 'consultation.answer' : request.kind === 'approval' ? 'approval.decide' : body.outcome === 'requeue' ? 'handoff.reassign' : 'handoff.manage');
      const requestHash = fingerprint({ body, humanRef: human.humanRef });
      const previous = await p.response(requestId, body.responseKey);
      if (previous) {
        if (previous.data.requestHash !== requestHash) throw new PlatformError('conflict', 'idempotency_key_reused', 'human response identity already has different content');
        return request;
      }
      if (request.status === 'requested' && request.expiresAt && Date.parse(request.expiresAt) <= Date.parse(now)) {
        throw new PlatformError('conflict', 'human_request_expired', 'human request deadline has passed');
      }
      if (body.outcome === 'requeue') return this.#requeueWithin(uow, task, request, body, human, requestHash, now, events);
      let status: HumanRequest['status'];
      let event: TelemetryEventName;
      if (body.outcome === 'release' && request.kind === 'handoff' && request.status === 'active') {
        if (request.humanRef !== human.humanRef) throw new PlatformError('precondition', 'human_owner_mismatch', 'only the current operator can release ownership');
        status = 'released';
        event = 'handoff.released';
      } else {
        if (request.status !== 'requested') throw new PlatformError('conflict', 'human_request_terminal', 'request already has an effective decision');
        if (body.outcome === 'cancel') [status, event] = ['cancelled', `${request.kind}.cancelled`];
        else if (request.kind === 'consultation' && body.outcome === 'answer') [status, event] = ['answered', 'consultation.answered'];
        else if (request.kind === 'approval' && body.outcome === 'approve') [status, event] = ['approved', 'approval.approved'];
        else if (request.kind === 'approval' && body.outcome === 'reject') [status, event] = ['rejected', 'approval.rejected'];
        else if (request.kind === 'handoff' && body.outcome === 'accept') [status, event] = ['active', 'handoff.activated'];
        else throw new PlatformError('validation', 'invalid_human_response', 'response does not match the request kind or state');
      }
      if (isTerminalTaskStatus(task.status)) throw new PlatformError('conflict', 'task_terminal', 'the task is already terminal');
      const updated: HumanRequest = { ...request, status, humanRef: human.humanRef, updatedAt: now };
      await p.updateHuman(updated);
      await this.event(uow, task, requestId, event, now, events, {
        requestHash, status, kind: request.kind, outcome: body.outcome, content: body.content, latencyMs: Date.parse(now) - Date.parse(request.createdAt),
      }, human.humanRef, body.responseKey, human.correlationId);
      if (status === 'active') {
        await this.#blockForHuman(uow, task, now, events, human);
        return updated;
      }
      await this.cancelSchedulesWithin(uow, task, now, events, requestId);
      const wait = await p.activeWait(task.taskId);
      if (wait?.referenceId === requestId) await this.wakeWithin(uow, task, wait, 'human', now, events);
      else await this.#wakeForConsultation(uow, task, request, wait, now, events);
      return updated;
    });
  }

  /**
   * (owner 2026-12-10) An active handoff back to the humans' queue, not to the agent: whoever held it no longer does,
   * and anyone may take it next. The lifecycle has one exit from `active` (`released`), so the holder's request is
   * released and a new `requested` handoff, with the same summary, holds the task. The task stays blocked and is
   * never woken: the agent does not resume. Needs `handoff.reassign`, not the holder's identity.
   */
  async #requeueWithin(uow: ExecutionUnitOfWork, task: AgentTask, request: HumanRequest, body: HumanResponse, human: TrustedHumanContext, requestHash: string, now: string, events: PendingEvent[]): Promise<HumanRequest> {
    const p = temporalOf(uow);
    if (request.kind !== 'handoff' || request.status !== 'active') throw new PlatformError('conflict', 'handoff_not_active', 'only an active handoff can go back to the queue');
    if (isTerminalTaskStatus(task.status)) throw new PlatformError('conflict', 'task_terminal', 'the task is already terminal');
    await p.updateHuman({ ...request, status: 'released', updatedAt: now });
    await this.event(uow, task, request.requestId, 'handoff.released', now, events, {
      requestHash, status: 'released', kind: 'handoff', outcome: 'requeue', content: body.content, latencyMs: Date.parse(now) - Date.parse(request.createdAt),
    }, human.humanRef, body.responseKey, human.correlationId);
    await this.cancelSchedulesWithin(uow, task, now, events, request.requestId);
    const queued = parseOrThrow(humanRequestSchema, {
      requestId: this.#options.ids.next(), taskId: task.taskId, runId: request.runId, kind: 'handoff', status: 'requested', humanRef: null,
      createdAt: now, updatedAt: now, expiresAt: null, correlationId: task.correlationId,
      payload: { summary: request.payload.summary, contextRefs: request.payload.contextRefs, initiatedBy: 'operator' },
    });
    await p.insertHuman(queued);
    await this.event(uow, task, queued.requestId, 'handoff.requested', now, events, { initiatedBy: 'operator', requeuedFrom: request.requestId }, human.humanRef);
    const wait = await p.activeWait(task.taskId);
    if (wait) {
      await p.finishWait(wait.waitId, 'cancelled', 'handoff', now);
      await this.event(uow, task, wait.waitId, 'task.wait.completed', now, events, { resolution: 'handoff', durationMs: Date.parse(now) - Date.parse(wait.createdAt) });
    }
    await this.#openWait(uow, task, null, 'WAIT_FOR_HUMAN', queued.requestId, null, now, events);
    return queued;
  }

  /**
   * Operator-initiated handoff: a trusted human takes operational ownership
   * without the agent asking. Any active run is suspended at once (its
   * worker's next fenced write or heartbeat fails), the open wait is
   * superseded, and no autonomous claim is possible until release.
   * Idempotent on `responseKey`.
   */
  async takeOver(taskId: string, takeover: HandoffTakeover, context: TrustedHumanContext): Promise<HumanRequest> {
    const human = parseOrThrow(trustedHumanContextSchema, context);
    const body = parseOrThrow(handoffTakeoverSchema, takeover);
    requireScope(human, 'handoff.manage');
    return this.write(async (uow, events) => {
      let task = await this.lockTask(uow, taskId);
      const p = temporalOf(uow);
      const now = await p.now();
      const requestHash = fingerprint({ body, humanRef: human.humanRef });
      const previous = await p.response(taskId, body.responseKey);
      if (previous) {
        if (previous.data.requestHash !== requestHash) throw new PlatformError('conflict', 'idempotency_key_reused', 'takeover identity already has different content');
        return (await p.human(previous.data.requestId as string))!;
      }
      if (isTerminalTaskStatus(task.status)) throw new PlatformError('conflict', 'task_terminal', 'a terminal task cannot be taken over');
      const existing = await p.activeHandoff(taskId);
      if (existing?.status === 'active') throw new PlatformError('conflict', 'handoff_already_active', 'a human already owns the task');

      const active = await uow.findActiveRun(taskId);
      if (active) {
        await finishRunWithin(uow, active, { status: 'suspended', termination: { reason: 'human_handoff', code: 'operator_takeover', message: 'a human operator took ownership of the task' }, correlationId: task.correlationId }, now, events);
      }
      const locked = await uow.lockTaskLease(taskId);
      if (locked?.lease) await uow.releaseLease(locked.lease);
      let request: HumanRequest;
      if (existing) {
        request = { ...existing, status: 'active', humanRef: human.humanRef, updatedAt: now };
        await p.updateHuman(request);
      } else {
        request = {
          requestId: this.#options.ids.next(), taskId, runId: active?.runId ?? null, kind: 'handoff', status: 'active', humanRef: human.humanRef,
          createdAt: now, updatedAt: now, expiresAt: null, correlationId: task.correlationId, payload: { summary: body.note, contextRefs: [], initiatedBy: 'operator' },
        };
        await p.insertHuman(request);
        await this.event(uow, task, request.requestId, 'handoff.requested', now, events, { initiatedBy: 'operator' }, human.humanRef);
      }
      await this.event(uow, task, taskId, 'handoff.activated', now, events, {
        requestHash, requestId: request.requestId, kind: 'handoff', outcome: 'accept', status: 'active', content: body.note, initiatedBy: existing ? existing.payload.initiatedBy : 'operator',
      }, human.humanRef, body.responseKey, human.correlationId);
      task = (await this.lockTask(uow, taskId));
      await this.#blockForHuman(uow, task, now, events, human, request.requestId);
      return request;
    });
  }

  /** The task is human-owned: supersede whatever it was waiting for and hold it on the handoff. */
  async #blockForHuman(uow: ExecutionUnitOfWork, task: AgentTask, now: string, events: PendingEvent[], human: TrustedHumanContext, handoffId?: string): Promise<void> {
    const p = temporalOf(uow);
    const handoff = handoffId ?? (await p.activeHandoff(task.taskId))?.requestId;
    const wait = await p.activeWait(task.taskId);
    if (wait && wait.referenceId === handoff) return;
    if (wait) {
      await p.finishWait(wait.waitId, 'cancelled', 'handoff', now);
      await this.event(uow, task, wait.waitId, 'task.wait.completed', now, events, { resolution: 'handoff', durationMs: Date.parse(now) - Date.parse(wait.createdAt) });
      await this.cancelSchedulesWithin(uow, task, now, events, wait.waitId);
    }
    let current = task;
    if (current.status !== 'blocked') {
      current = await transitionTaskWithin(uow, this.#options.ids, current, 'blocked', 'human_handoff', { kind: 'user', ref: human.humanRef }, human.correlationId, now, events);
    }
    await this.#openWait(uow, current, null, 'WAIT_FOR_HUMAN', handoff ?? null, null, now, events);
  }

  /**
   * Cancels the task durably: its run, wait, open human requests and timers.
   * An in-flight or uncertain external effect is never treated as not having
   * happened: the task stays `blocked` with a cancellation intent until
   * reconciliation establishes the outcome (then it becomes `cancelled`).
   */
  async cancelTask(taskId: string, context: TrustedHumanContext): Promise<AgentTask> {
    const human = parseOrThrow(trustedHumanContextSchema, context);
    requireScope(human, 'task.cancel');
    const { task } = await this.write((uow, events) =>
      this.#cancelWithin(uow, taskId, { actor: { kind: 'user', ref: human.humanRef }, correlationId: human.correlationId }, events),
    );
    return task;
  }

  /**
   * (R4-I) `cancelTask` for a trusted platform administration caller —
   * deployment tooling, never a model, never a request body, never a human
   * identity. Exactly the same durable transition (run, lease, wait, open
   * human requests, timers, deferred terminal intent under uncertain
   * effects); the actor is the platform reference and the administrator's
   * note is kept as durable evidence. A task already terminal is returned
   * unchanged (`alreadyTerminal`); an unknown task fails with task_not_found.
   * It never touches channel state: whoever bound the task observes it.
   */
  async cancelTaskByPlatform(taskId: string, cancellation: PlatformTaskCancellation): Promise<{ task: AgentTask; alreadyTerminal: boolean }> {
    const body = parsePlatformCancellation(cancellation);
    return this.write((uow, events) =>
      this.#cancelWithin(uow, taskId, { actor: { kind: 'system', ref: body.actorRef }, correlationId: body.correlationId, evidence: { initiatedBy: 'platform', content: body.note } }, events),
    );
  }

  /**
   * (Case idle close) `cancelTaskByPlatform` only if the task is idle (`idleRefusal`), decided in the same transaction
   * and under the same task row lock that an input takes: an input either lands first (the task is no longer waiting,
   * so it is not closed) or finds the task terminal (the caller opens a new task for it). Never both, never lost. The
   * task ends `cancelled` with status reason `idle_timeout`; the rest is exactly a platform cancellation.
   */
  async cancelIdleTaskByPlatform(
    taskId: string,
    cancellation: PlatformTaskCancellation & { readonly idleForMs: number },
  ): Promise<{ task: AgentTask; outcome: 'cancelled' | 'already_terminal' } | { task: AgentTask; outcome: 'not_idle'; refusal: IdleRefusal }> {
    const body = parsePlatformCancellation(cancellation);
    const idleForMs = cancellation.idleForMs;
    if (!Number.isInteger(idleForMs) || idleForMs <= 0) throw new PlatformError('validation', 'validation_failed', 'idleForMs must be a positive integer');
    return this.write(async (uow, events) => {
      const task = await this.lockTask(uow, taskId);
      if (isTerminalTaskStatus(task.status)) return { task, outcome: 'already_terminal' as const };
      const p = temporalOf(uow);
      const now = await p.now();
      const activity = await p.idleActivity(taskId);
      const lastActivityAt = activity.latestInputAt ?? task.createdAt;
      const refusal = idleRefusal({
        status: task.status,
        waitKind: (await p.activeWait(taskId))?.kind ?? null,
        terminalIntent: (await p.terminalIntent(taskId)) !== null,
        openHumanRequests: (await p.listHumans(taskId)).filter((h) => h.status === 'requested' || h.status === 'active').length,
        unsettledActions: activity.unsettledActions,
        openDeliveries: activity.openDeliveries,
        approvalPending: (await p.pendingApprovalProposal(taskId)) !== null,
        lastActivityAt,
        now,
        idleForMs,
      });
      if (refusal) return { task, outcome: 'not_idle' as const, refusal };
      const evidence = { initiatedBy: 'platform', reason: IDLE_TIMEOUT_REASON, content: body.note, lastActivityAt, idleForMs };
      const { task: cancelled } = await this.#cancelWithin(uow, taskId, { actor: { kind: 'system', ref: body.actorRef }, correlationId: body.correlationId, evidence, statusReason: IDLE_TIMEOUT_REASON }, events);
      return { task: cancelled, outcome: 'cancelled' as const };
    });
  }

  async #cancelWithin(
    uow: ExecutionUnitOfWork,
    taskId: string,
    by: { readonly actor: Principal; readonly correlationId: string; readonly evidence?: Record<string, unknown>; readonly statusReason?: string },
    events: PendingEvent[],
  ): Promise<{ task: AgentTask; alreadyTerminal: boolean }> {
    let task = await this.lockTask(uow, taskId);
    const p = temporalOf(uow);
    const now = await p.now();
    if (isTerminalTaskStatus(task.status)) return { task, alreadyTerminal: true };
    // Platform cancellations carry their own correlation; a human's events keep the task's (as before).
    const eventCorrelation = by.evidence ? by.correlationId : task.correlationId;
    const active = await uow.findActiveRun(taskId);
    // Marks any attempt in flight `needs_reconciliation` (and its durable work) in this transaction.
    if (active) await finishRunWithin(uow, active, { status: 'cancelled', correlationId: by.correlationId }, now, events);
    const locked = await uow.lockTaskLease(taskId);
    if (locked?.lease) await uow.releaseLease(locked.lease);
    const wait = await p.activeWait(taskId);
    if (wait) await p.finishWait(wait.waitId, 'cancelled', 'cancelled', now);
    for (const h of await p.listHumans(taskId)) {
      if (h.status !== 'requested' && h.status !== 'active') continue;
      const status = h.status === 'active' ? 'released' : 'cancelled';
      await p.updateHuman({ ...h, status, updatedAt: now });
      await this.event(uow, task, h.requestId, status === 'released' ? 'handoff.released' : `${h.kind}.cancelled`, now, events, { cause: 'task_cancelled', ...by.evidence }, by.actor.ref, null, eventCorrelation);
    }
    await this.cancelSchedulesWithin(uow, task, now, events);
    task = await transitionTaskWithin(uow, this.#options.ids, task, 'cancelled', by.statusReason ?? 'cancelled', by.actor, by.correlationId, now, events);
    await this.event(uow, task, taskId, task.status === 'cancelled' ? 'task.cancelled' : 'task.terminal.deferred', now, events, { targetStatus: 'cancelled', ...by.evidence }, by.actor.ref, null, eventCorrelation);
    return { task, alreadyTerminal: false };
  }

  /**
   * Operator recovery seam for reconciliation that ran out of attempts or
   * time: grants a fresh attempt budget and deadline under the same durable
   * policy. The outcome stays unknown — no human can declare it.
   */
  async rescheduleReconciliation(executionId: string, request: { responseKey: string }, context: TrustedHumanContext): Promise<Schedule> {
    const human = parseOrThrow(trustedHumanContextSchema, context);
    requireScope(human, 'reconciliation.manage');
    return this.write(async (uow, events) => {
      const p = temporalOf(uow);
      const execution = await p.execution(executionId);
      if (!execution) throw new PlatformError('not_found', 'execution_not_found', 'action execution not found');
      const task = await this.lockTask(uow, execution.taskId);
      const schedule = await p.scheduleFor('reconciliation', executionId);
      if (!schedule) throw new PlatformError('internal', 'reconciliation_work_missing', 'uncertain execution has no reconciliation work');
      const now = await p.now();
      const previous = await p.response(schedule.scheduleId, request.responseKey);
      if (previous) return schedule;
      if (schedule.status !== 'exhausted' || !schedule.policy) throw new PlatformError('conflict', 'reconciliation_not_exhausted', `reconciliation is ${schedule.status}`);
      const rescheduled: Schedule = {
        ...schedule, status: 'pending', attempts: 0, dueAt: now, deadlineAt: new Date(Date.parse(now) + schedule.policy.deadlineMs).toISOString(), owner: null, leaseExpiresAt: null, updatedAt: now,
      };
      await p.updateSchedule(rescheduled);
      await this.event(uow, task, schedule.scheduleId, 'reconciliation.rescheduled', now, events, { executionId, previousAttempts: schedule.attempts }, human.humanRef, request.responseKey, human.correlationId);
      return rescheduled;
    });
  }

  // -------------------------------------------------------------------------
  // Scheduler side (claims time, never cognition or capabilities)
  // -------------------------------------------------------------------------

  async claimSchedule(owner: string, leaseMs: number): Promise<Schedule | null> {
    if (!Number.isInteger(leaseMs) || leaseMs <= 0 || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(owner)) {
      throw new PlatformError('validation', 'invalid_scheduler_config', 'valid owner and positive lease duration required');
    }
    return this.write(async (uow, events) => {
      const p = temporalOf(uow);
      let schedule = await p.claimDueSchedule(owner, leaseMs);
      if (!schedule) return null;
      // Claim locks only the schedule row (no task lock afterwards: no inverse lock order).
      const now = await p.now();
      if (schedule.kind === 'reconciliation' && !schedule.policy) {
        const policy = this.#options.reconciliationPolicy;
        if (!policy) throw new PlatformError('precondition', 'reconciliation_policy_required', 'configure reconciliation attempts, backoff and deadline explicitly');
        schedule = { ...schedule, policy, deadlineAt: new Date(Date.parse(schedule.createdAt) + policy.deadlineMs).toISOString() };
        await p.updateSchedule(schedule);
      }
      await p.event({ eventId: this.#options.ids.next(), taskId: schedule.taskId, entityId: schedule.scheduleId, type: 'schedule.claimed', occurredAt: now, correlationId: schedule.correlationId, actorRef: owner, responseKey: null, data: { kind: schedule.kind, generation: schedule.generation, dueAt: schedule.dueAt } });
      events.push(['schedule.claimed', { taskId: schedule.taskId, scheduleId: schedule.scheduleId, kind: schedule.kind, generation: schedule.generation }]);
      return schedule;
    });
  }

  /**
   * Fires a claimed schedule: a timer wakes its wait, an expiry expires its
   * human request, a retry deadline releases its task for claiming, a due
   * reconciliation is dispatched to workers. Fenced by the schedule token:
   * a stale or duplicate firing is refused, so a wake is effective once.
   */
  async fireSchedule(token: ScheduleToken): Promise<void> {
    await this.write(async (uow, events) => {
      const task = await this.lockTask(uow, token.taskId);
      const p = temporalOf(uow);
      const s = await p.lockSchedule(token);
      const now = await p.now();
      const lagMs = Date.parse(now) - Date.parse(s.dueAt);
      if (s.kind === 'reconciliation') {
        if (s.status !== 'claimed') throw new PlatformError('conflict', 'schedule_lease_lost', 'reconciliation is not claimed by the scheduler');
        await p.updateSchedule({ ...s, status: 'dispatched', owner: null, leaseExpiresAt: null, updatedAt: now });
        await this.event(uow, task, s.scheduleId, 'schedule.fired', now, events, { kind: s.kind, generation: s.generation, lagMs, executionId: s.referenceId }, token.owner);
        return;
      }
      await p.updateSchedule({ ...s, status: 'fired', owner: null, leaseExpiresAt: null, updatedAt: now });
      await this.event(uow, task, s.scheduleId, 'schedule.fired', now, events, { kind: s.kind, generation: s.generation, lagMs }, token.owner);
      const wait = await p.activeWait(task.taskId);
      if (s.kind === 'human_expiry') {
        const human = await p.human(s.referenceId);
        if (human?.status === 'requested' && human.expiresAt && Date.parse(human.expiresAt) <= Date.parse(now)) {
          await p.updateHuman({ ...human, status: 'expired', updatedAt: now });
          await this.event(uow, task, human.requestId, human.kind === 'approval' ? 'approval.expired' : 'consultation.expired', now, events);
          if (wait?.referenceId === human.requestId) await this.wakeWithin(uow, task, wait, 'timer', now, events);
          else await this.#wakeForConsultation(uow, task, human, wait, now, events);
        }
      } else if (s.kind === 'wake' && wait?.waitId === s.referenceId) {
        await this.wakeWithin(uow, task, wait, 'timer', now, events);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Shared transitions (callers hold the task lock)
  // -------------------------------------------------------------------------

  /**
   * Satisfies `wait` and makes the task runnable again — unless something
   * still prevents autonomous work: a terminal status or intent, a human
   * owner, or an effect whose outcome is not established. A wake decides
   * nothing: the next run's kernel does, from a fresh context.
   */
  async wakeWithin(uow: ExecutionUnitOfWork, task: AgentTask, wait: TaskWait, resolution: WaitResolution, now: string, events: PendingEvent[]): Promise<AgentTask> {
    const p = temporalOf(uow);
    if (isTerminalTaskStatus(task.status) || (await p.terminalIntent(task.taskId))) return task;
    if (await p.activeHandoff(task.taskId)) return task;
    const uncertain = await p.unresolved(task.taskId);
    if (uncertain.length > 0) {
      // The wait is satisfied, but an effect of the task is still unknown: record what
      // satisfied it and hold the task on reconciliation instead (never autonomous work).
      if (wait.kind === 'WAIT_FOR_RECONCILIATION') return task;
      await p.finishWait(wait.waitId, 'completed', resolution, now);
      await this.event(uow, task, wait.waitId, 'task.wait.completed', now, events, { kind: wait.kind, resolution, durationMs: Date.parse(now) - Date.parse(wait.createdAt) });
      await this.#openWait(uow, task, uncertain[0]!.runId, 'WAIT_FOR_RECONCILIATION', uncertain[0]!.executionId, null, now, events);
      return task;
    }
    await p.finishWait(wait.waitId, 'completed', resolution, now);
    await this.event(uow, task, wait.waitId, 'task.wait.completed', now, events, { kind: wait.kind, resolution, durationMs: Date.parse(now) - Date.parse(wait.createdAt) });
    if (task.status === 'running' || task.status === 'pending') return task;
    const updated = await transitionTaskWithin(uow, this.#options.ids, task, 'running', 'temporal_wake', { kind: 'system', ref: PLATFORM_ACTOR }, task.correlationId, now, events);
    await this.event(uow, updated, wait.waitId, 'task.woken', now, events, { kind: wait.kind, resolution });
    return updated;
  }

  /**
   * After a reconciliation established an outcome: once no effect of the
   * task is uncertain, a deferred terminal status is applied, otherwise a
   * task blocked only by uncertainty becomes runnable (a human owner keeps it).
   */
  async settleAfterReconciliationWithin(uow: ExecutionUnitOfWork, task: AgentTask, now: string, events: PendingEvent[]): Promise<AgentTask> {
    const p = temporalOf(uow);
    if (isTerminalTaskStatus(task.status) || (await uow.countUncertainActionExecutions(task.taskId)) > 0) return task;
    const wait = await p.activeWait(task.taskId);
    const intent = await p.terminalIntent(task.taskId);
    if (intent) {
      if (wait) await p.finishWait(wait.waitId, 'cancelled', 'cancelled', now);
      const actor: Principal = { kind: 'system', ref: PLATFORM_ACTOR };
      const closed = await transitionTaskWithin(uow, this.#options.ids, task, intent.targetStatus, intent.reason, actor, task.correlationId, now, events);
      await this.event(uow, closed, task.taskId, intent.targetStatus === 'cancelled' ? 'task.cancelled' : 'task.terminal.applied', now, events, { targetStatus: intent.targetStatus, reason: intent.reason, deferredMs: Date.parse(now) - Date.parse(intent.requestedAt) });
      return closed;
    }
    if (task.status !== 'blocked' || (await p.activeHandoff(task.taskId))) return task;
    if (wait && wait.kind !== 'WAIT_FOR_RECONCILIATION') return task;
    if (wait) return this.wakeWithin(uow, task, wait, 'reconciliation', now, events);
    const updated = await transitionTaskWithin(uow, this.#options.ids, task, 'running', 'temporal_wake', { kind: 'system', ref: PLATFORM_ACTOR }, task.correlationId, now, events);
    await this.event(uow, updated, task.taskId, 'task.woken', now, events, { resolution: 'reconciliation' });
    return updated;
  }

  /** Opens the task's single wait (the database allows one) and records it. */
  async #openWait(uow: ExecutionUnitOfWork, task: AgentTask, runId: string | null, kind: TaskWait['kind'], referenceId: string | null, dueAt: string | null, now: string, events: PendingEvent[]): Promise<TaskWait> {
    const wait: TaskWait = { waitId: this.#options.ids.next(), taskId: task.taskId, runId, kind, status: 'waiting', resolution: null, referenceId, dueAt, createdAt: now, completedAt: null, correlationId: task.correlationId };
    await temporalOf(uow).insertWait(wait);
    await this.event(uow, task, wait.waitId, 'task.wait.started', now, events, { kind, referenceId, dueAt });
    return wait;
  }

  /**
   * (ADR-028) The human fallback of a run failure: recovery was exhausted,
   * the model failure is not retryable or (R4-J4-R7-1) the platform cannot
   * continue (budget, capability, internal, abandoned run, filtered output:
   * a contingency). The task is not terminated: it
   * becomes `blocked` on a platform-initiated handoff — visible in
   * `attention()` — with a WAIT_FOR_HUMAN, exactly like a handoff the agent
   * asked for. An operator accepts and releases it (autonomy resumes: the
   * next claim starts a new run), cancels the request (same), or cancels the
   * task. The summary is platform-authored codes only (never model output)
   * and is never shown to the model.
   */
  async handOffAfterRunFailureWithin(uow: ExecutionUnitOfWork, task: AgentTask, run: AgentRun, cause: RunFailureHandoffCause, events: PendingEvent[]): Promise<AgentTask> {
    const p = temporalOf(uow);
    const now = await p.now();
    const summary =
      cause.consecutiveFailures !== null
        ? `Run ${run.sequence} failed (${cause.terminationReason}: ${cause.code}); ${cause.consecutiveFailures} consecutive recoverable run failure(s) exhausted automatic recovery. An operator must decide how the task continues.`
        : cause.terminationReason === 'model_failure'
          ? `Run ${run.sequence} failed (${cause.terminationReason}: ${cause.code}); the failure is not retryable, so no automatic run was started. An operator must decide how the task continues.`
          : `Run ${run.sequence} ended (${cause.terminationReason}: ${cause.code}); the platform cannot continue the task autonomously (contingency ${cause.reason}), so no automatic run was started. An operator must decide how the task continues.`;
    const request = parseOrThrow(humanRequestSchema, {
      requestId: this.#options.ids.next(), taskId: task.taskId, runId: run.runId, kind: 'handoff', status: 'requested', humanRef: null,
      createdAt: now, updatedAt: now, expiresAt: null, correlationId: task.correlationId,
      payload: { summary, contextRefs: [], initiatedBy: 'platform', reason: cause.reason },
    });
    await p.insertHuman(request);
    await this.event(uow, task, request.requestId, 'handoff.requested', now, events, {
      initiatedBy: 'platform', reason: cause.reason, runId: run.runId, terminationReason: cause.terminationReason, code: cause.code, consecutiveFailures: cause.consecutiveFailures,
    });
    const blocked = await transitionTaskWithin(uow, this.#options.ids, task, 'blocked', cause.reason, cause.actor, task.correlationId, now, events);
    await this.#openWait(uow, blocked, run.runId, 'WAIT_FOR_HUMAN', request.requestId, null, now, events);
    return blocked;
  }

  /** Records the wait of a task the action runtime just blocked on an uncertain effect. */
  async blockOnUncertainWithin(uow: ExecutionUnitOfWork, task: AgentTask, runId: string, executionId: string, now: string, events: PendingEvent[]): Promise<void> {
    if (await temporalOf(uow).activeWait(task.taskId)) return;
    await this.#openWait(uow, task, runId, 'WAIT_FOR_RECONCILIATION', executionId, null, now, events);
    await this.event(uow, task, executionId, 'reconciliation.scheduled', now, events, { executionId });
  }

  /** Opens the approval wait of a REQUIRE_APPROVAL decision (called by the action runtime in its transaction). */
  async requestApprovalWithin(uow: ExecutionUnitOfWork, task: AgentTask, request: HumanRequest, now: string, events: PendingEvent[]): Promise<void> {
    await temporalOf(uow).insertHuman(request);
    await this.event(uow, task, request.requestId, 'approval.requested', now, events);
    await this.#openWait(uow, task, request.runId, 'WAIT_FOR_APPROVAL', request.requestId, null, now, events);
  }

  async scheduleWithin(uow: ExecutionUnitOfWork, task: AgentTask, kind: Schedule['kind'], referenceId: string, dueAt: string, now: string, events: PendingEvent[]): Promise<Schedule> {
    const s = await temporalOf(uow).insertSchedule({
      scheduleId: this.#options.ids.next(), taskId: task.taskId, kind, referenceId, status: 'pending', dueAt, deadlineAt: null, policy: null, attempts: 0,
      owner: null, generation: 0, leaseExpiresAt: null, createdAt: now, updatedAt: now, correlationId: task.correlationId,
    });
    await this.event(uow, task, s.scheduleId, 'schedule.created', now, events, { kind, dueAt });
    return s;
  }

  /** Cancels pending/claimed timers (all, or those of one reference). Reconciliation work is never cancelled. */
  async cancelSchedulesWithin(uow: ExecutionUnitOfWork, task: AgentTask, now: string, events: PendingEvent[], referenceId?: string): Promise<void> {
    const p = temporalOf(uow);
    for (const s of await p.listSchedules(task.taskId)) {
      if (s.kind === 'reconciliation' || (s.status !== 'pending' && s.status !== 'claimed') || (referenceId !== undefined && s.referenceId !== referenceId)) continue;
      await p.updateSchedule({ ...s, status: 'cancelled', owner: null, leaseExpiresAt: null, updatedAt: now });
      await this.event(uow, task, s.scheduleId, 'schedule.cancelled', now, events, { kind: s.kind });
    }
  }

  /** Durable temporal evidence + telemetry. Telemetry never carries conversational content. */
  async event(
    uow: ExecutionUnitOfWork,
    task: AgentTask,
    entityId: string,
    type: TelemetryEventName,
    now: string,
    events: PendingEvent[],
    data: Record<string, unknown> = {},
    actorRef = PLATFORM_ACTOR,
    responseKey: string | null = null,
    correlationId = task.correlationId,
  ): Promise<void> {
    await temporalOf(uow).event({ eventId: this.#options.ids.next(), taskId: task.taskId, entityId, type, occurredAt: now, correlationId, actorRef, responseKey, data });
    const { content: _content, requestHash: _hash, ...safe } = data;
    events.push([type, { taskId: task.taskId, entityId, correlationId, ...scalarsOf(safe) }]);
  }

  async lockTask(uow: ExecutionUnitOfWork, taskId: string): Promise<AgentTask> {
    const task = await uow.lockTask(taskId);
    if (!task) throw new PlatformError('not_found', 'task_not_found', 'task not found');
    return task;
  }

  /** One transaction; telemetry only after commit. */
  async write<T>(fn: (uow: ExecutionUnitOfWork, events: PendingEvent[]) => Promise<T>): Promise<T> {
    const events: PendingEvent[] = [];
    const result = await this.#options.store.transaction((uow) => fn(uow, events));
    for (const [name, fields] of events) emitTelemetry(this.#options.logger, name, fields);
    return result;
  }
}

function requireScope(human: TrustedHumanContext, scope: HumanScope): void {
  if (!human.scopes.includes(scope)) throw new PlatformError('precondition', 'human_scope_denied', `operator lacks the ${scope} scope`);
}

/** Bounded, non-conversational telemetry fields (numbers, booleans, short codes). */
function scalarsOf(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 64) || v === null));
}
