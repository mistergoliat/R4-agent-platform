import { PlatformError } from '@r4/contracts';
import { emitTelemetry, type StructuredLogger } from '@r4/observability';
import type { ReplyButton } from './channel.js';
import type { ProductionStore } from './ports.js';

/**
 * (ADR-055) The contact gate: whether a message on the platform's own initiative (not an answer to the contact) may go
 * out, decided by owner rules every source obeys. Answers never pass through it. Core knows purposes only as strings
 * from the pack; it never learns what the subject of a message is.
 */

/** `observe` decides and records only; `active` sends. */
export type ContactMode = 'observe' | 'active';

/** The owner's rules (ADR-055 Decision 2, revision 1). Versioned: every decision records `version`. */
export interface ContactRules {
  readonly version: string;
  readonly timeZone: string;
  /** ISO weekdays (1 = Monday … 7 = Sunday) with service, and the local span `[from, to)` as minutes of the day. */
  readonly days: readonly number[];
  readonly fromMinute: number;
  readonly toMinute: number;
  /** At most one message per `minGapMs`, and `maxPerWindow` per `windowMs` (all sources). */
  readonly minGapMs: number;
  readonly maxPerWindow: number;
  readonly windowMs: number;
  /** The channel's free-text window after the contact's last message (e.g. 24 h). */
  readonly freeTextWindowMs: number;
  /** (ADR-055 rev. 2) The pack's work calendar, when it has one: true while a day off or a day closed early stops service. */
  readonly closed?: (at: Date) => boolean;
}

export interface ContactTemplate {
  readonly name: string;
  readonly language: string;
  readonly parameters: readonly string[];
}

/** One message a source wants to send now, if the gate lets it. */
export interface ContactCandidate {
  /** Unique per message forever, e.g. `<pack>.<source>:<reference>:<step>`: one decision per source reference. */
  readonly sourceRef: string;
  readonly purpose: string;
  readonly channel: string;
  readonly conversationKey: string;
  /** The task the message rides on (its delivery owner thread). */
  readonly taskId: string;
  readonly lastInboundAt: Date;
  /** Past this instant the message no longer makes sense: a waiting decision becomes `dropped`. */
  readonly deadline: Date;
  /** The free text (also the caption of what a template would say, for the observed record). */
  readonly text: string;
  /** Present: the message goes as this template (allowed outside the free-text window). */
  readonly template: ContactTemplate | null;
  /** (ADR-067 S3) Reply buttons sent with the free text (a channel adapter that cannot send them refuses the notice). */
  readonly replyButtons?: readonly ReplyButton[];
  /** The platform notice key it is sent under (`^[a-z][a-z0-9._:-]{2,199}$`). */
  readonly noticeKey: string;
  /**
   * (ADR-077 T4) Present: in `active`, the agent writes the message in its own turn, opened with `frame` once the gate
   * lets the candidate out. Its reply is held, never delivered as written: `accept` returns the message to send (the
   * reply plus the source's own additions), or null when the reply fails the source's checks. `text` goes instead when
   * it fails, when the turn fails or ends without exactly one reply, or when it takes longer than CONTACT_TURN_WAIT_MS.
   * Observed, or without `ContactTurns`: exactly a candidate without it (`text`).
   */
  readonly agent?: { readonly frame: string; readonly delivery?: ContactTurnDelivery; accept(reply: string): string | null };
  /** (ADR-086) Present: the source keeps this message even when the gate lets it out (e.g. a control group); recorded as `dropped` with this rule. */
  readonly withheld?: string;
}

/**
 * (ADR-086) What may leave a contact turn. `required` (default, ADR-077 T4): one message always goes, the source's text
 * when the agent's reply cannot. `optional`: only an accepted reply goes; no reply is a valid answer. `never`: the turn
 * works and nothing goes (so only the contact's permission and a person on the case can stop it).
 */
export type ContactTurnDelivery = 'required' | 'optional' | 'never';

/** (ADR-077 T4) The source reference of the input that opens a contact turn: what answers it is held from delivery. */
export const CONTACT_TURN_INPUT_SOURCE = 'r4:contact-turn';
/** How long a contact turn may take before the source's own text goes instead. */
export const CONTACT_TURN_WAIT_MS = 10 * 60_000;

/** (ADR-077 T4) What became of a contact turn (the system input keyed by the candidate's source reference). */
export interface ContactTurnState {
  readonly openedAt: Date;
  /** The agent's turn is over: its task no longer runs. */
  readonly ended: boolean;
  /** The agent's responses to the turn, in order (held: none was delivered). */
  readonly replies: readonly { readonly stepId: string; readonly text: string }[];
  /** (ADR-086) Why the agent ended its turn, in its own words; null when it gave no reason. */
  readonly closing: string | null;
  /** The contact wrote after the turn was opened. */
  readonly superseded: boolean;
  /** A handoff is requested or active that is not the platform hold of a failed run of the turn. */
  readonly humanOwned: boolean;
  /** The platform hold a failed run of the turn left, still `requested`; null when none. */
  readonly failure: { readonly requestId: string; readonly reason: string; /** Failed runs of this turn so far, this one included. */ readonly attempt: number } | null;
}

/** (ADR-077 T4) The agent turns the gate opens for candidates with `agent`. */
export interface ContactTurns {
  /** Opens the turn: one system input on the candidate's task, keyed by its source reference. False: not now (autonomy is off). */
  open(candidate: ContactCandidate, frame: string, at: Date): Promise<boolean>;
  /** The turn of a source reference; null when none was opened. */
  state(taskId: string, sourceRef: string): Promise<ContactTurnState | null>;
  /** Delivers the held response as `text` (idempotent per response); its outbound id. */
  deliverReply(stepId: string, text: string): Promise<string>;
  /** (ADR-086) Releases the hold a failed run of a silent or optional turn left: the turn runs again, and nobody is called for it. */
  retry(candidate: ContactCandidate, failure: NonNullable<ContactTurnState['failure']>): Promise<void>;
  /** Sends `text` as the notice of the platform hold a failed run left (sent while no person took it); its outbound id. */
  deliverOnFailure(requestId: string, text: string): Promise<string>;
}

export interface ContactSource {
  /** Candidates due now, without a decision yet, with the database time they were selected at. */
  due(limit: number): Promise<{ readonly now: Date; readonly candidates: readonly ContactCandidate[] }>;
}

export type ContactOutcome = 'send' | 'stopped' | 'dropped';

export interface ContactDecisionRecord {
  readonly sourceRef: string;
  readonly purpose: string;
  readonly channel: string;
  readonly conversationKey: string;
  readonly taskId: string;
  readonly mode: ContactMode;
  readonly outcome: ContactOutcome;
  readonly rule: string;
  readonly rulesVersion: string;
  readonly text: string;
  readonly template: ContactTemplate | null;
  readonly outboundId: string | null;
}

/** The gate's durable state: opt-outs and the log of decisions (also the frequency count). */
export interface ContactStore {
  optedOut(channel: string, conversationKey: string): Promise<boolean>;
  /** Idempotent: a contact already opted out stays as it was (false). */
  recordOptOut(command: { readonly channel: string; readonly conversationKey: string; readonly source: 'contact_keyword' | 'operator'; readonly inboundId: string | null }): Promise<boolean>;
  /** Instants of the `send` decisions of this mode for the contact since `since`. */
  sentSince(channel: string, conversationKey: string, mode: ContactMode, since: Date): Promise<Date[]>;
  /** False when the source reference already has a decision (a concurrent sweep won). */
  recordDecision(decision: ContactDecisionRecord): Promise<boolean>;
}

export type GateResult =
  | { readonly outcome: 'send'; readonly rule: 'allowed' }
  /** Final: the contact's permission (rule 1) or the channel (rule 7) forbids it. */
  | { readonly outcome: 'stopped'; readonly rule: 'opt_out' | 'channel' }
  /** Not now: may pass later, until the candidate's deadline. */
  | { readonly outcome: 'wait'; readonly rule: 'human' | 'gap' | 'monthly_cap' | 'hours' };

/** Local weekday (1–7) and minute of the day of `at` in `timeZone`. */
export function localClock(at: Date, timeZone: string): { readonly weekday: number; readonly minute: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((p) => [p.type, p.value]));
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday ?? '') + 1;
  return { weekday, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

/**
 * The rules in the order of ADR-055 Decision 2; the first that applies decides. Rules 2 (an open claim) and 4 (the owner of
 * the subject) arrive as pauses of the owning services (C3): until then they never apply.
 */
export function decideContact(
  facts: { readonly now: Date; readonly optedOut: boolean; readonly humanOwned: boolean; readonly sent: readonly Date[]; readonly lastInboundAt: Date; readonly template: boolean; readonly silent?: boolean },
  rules: ContactRules,
): GateResult {
  if (facts.optedOut) return { outcome: 'stopped', rule: 'opt_out' };
  if (facts.humanOwned) return { outcome: 'wait', rule: 'human' };
  if (facts.silent) return { outcome: 'send', rule: 'allowed' };
  const now = facts.now.getTime();
  if (facts.sent.some((t) => now - t.getTime() < rules.minGapMs)) return { outcome: 'wait', rule: 'gap' };
  if (facts.sent.filter((t) => now - t.getTime() < rules.windowMs).length >= rules.maxPerWindow) return { outcome: 'wait', rule: 'monthly_cap' };
  const local = localClock(facts.now, rules.timeZone);
  if (!rules.days.includes(local.weekday) || local.minute < rules.fromMinute || local.minute >= rules.toMinute || rules.closed?.(facts.now) === true) return { outcome: 'wait', rule: 'hours' };
  if (!facts.template && now - facts.lastInboundAt.getTime() >= rules.freeTextWindowMs) return { outcome: 'stopped', rule: 'channel' };
  return { outcome: 'send', rule: 'allowed' };
}

/** Lower case, no accents, no punctuation or emoji, single spaces: how opt-out words are compared (equality only). */
export function normalizeContactText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** (ADR-055 rule 1) The pack's opt-out words and its fixed texts. */
export interface ContactOptOut {
  /** Normalized (`normalizeContactText`) phrases; the whole message must equal one. */
  readonly phrases: readonly string[];
  /** Sent at once as a platform notice when the contact's case is live and no person owns it. */
  readonly confirmation: string;
  /** The input the agent receives instead when a new case opens with the opt-out (it confirms in its own words). */
  readonly frame: string;
}

export const isOptOut = (optOut: ContactOptOut, text: string): boolean => optOut.phrases.includes(normalizeContactText(text));

export interface ContactSweepResult {
  readonly sent: number;
  readonly observed: number;
  readonly stopped: number;
  readonly dropped: number;
  readonly failed: number;
}

/**
 * (ADR-055 C1/C2) Takes the source's due candidates through the gate and records one decision per source reference.
 * `observe` decides and records, never enqueues. `active` enqueues free text as a platform notice (idempotent by its
 * key, before the decision, so a crash in between is a replay, never a second message); a template is always only observed
 * until the channel adapter sends templates (C2b). A waiting candidate is decided again on the next sweep, and dropped
 * (with the rule that held it) once past its deadline. (ADR-077) The `observed` sources go through the same gate after
 * the main one, always in `observe`.
 */
export interface ContactSweepOptions {
  readonly store: Pick<ProductionStore, 'taskState' | 'createPlatformNotice'>;
  readonly contacts: ContactStore;
  /** The source `mode` applies to. Absent: only the observed ones are decided. */
  readonly source?: ContactSource;
  /**
   * (ADR-077) Sources that are only ever observed, whatever `mode` is: their candidates are decided and recorded, never
   * enqueued. How a pack measures a new kind of message in production before anything of it is sent.
   */
  readonly observed?: readonly ContactSource[];
  readonly rules: ContactRules;
  readonly mode: ContactMode;
  readonly logger: StructuredLogger;
  /** (ADR-077 T4) Absent: a candidate's `agent` is ignored and its `text` is what goes out. */
  readonly turns?: ContactTurns;
}

export class ContactSweep {
  readonly #o: ContactSweepOptions;

  constructor(options: ContactSweepOptions) {
    this.#o = options;
  }

  async sweep(limit = 50): Promise<ContactSweepResult> {
    const tally = { sent: 0, observed: 0, stopped: 0, dropped: 0, failed: 0 };
    if (this.#o.source) await this.#decide(this.#o.source, this.#o.mode, limit, tally);
    for (const source of this.#o.observed ?? []) await this.#decide(source, 'observe', limit, tally);
    return tally;
  }

  async #decide(source: ContactSource, sourceMode: ContactMode, limit: number, tally: { sent: number; observed: number; stopped: number; dropped: number; failed: number }): Promise<void> {
    const { store, contacts, rules, logger } = this.#o;
    const { now, candidates } = await source.due(limit);
    for (const c of candidates) {
      try {
        const mode: ContactMode = c.template ? 'observe' : sourceMode;
        const turns = mode === 'active' && c.agent ? this.#o.turns : undefined;
        // An open turn was already let out by the gate: it is resolved, never decided again.
        const turn = turns ? await turns.state(c.taskId, c.sourceRef) : null;
        if (turns && turn) {
          await this.#resolveTurn(c, turn, turns, now, tally);
          continue;
        }
        const gate = decideContact({
          now,
          optedOut: await contacts.optedOut(c.channel, c.conversationKey),
          humanOwned: (await store.taskState(c.taskId))?.humanOwned ?? false,
          sent: await contacts.sentSince(c.channel, c.conversationKey, mode, new Date(now.getTime() - rules.windowMs)),
          lastInboundAt: c.lastInboundAt,
          template: c.template !== null,
          silent: c.agent?.delivery === 'never',
        }, rules);
        const late = now.getTime() > c.deadline.getTime();
        const outcome: ContactOutcome = gate.outcome === 'stopped' ? 'stopped' : gate.outcome === 'wait' || late || c.withheld ? 'dropped' : 'send';
        if (gate.outcome === 'wait' && !late) continue;
        const rule = gate.outcome !== 'send' ? gate.rule : late ? 'deadline' : (c.withheld ?? gate.rule);
        if (outcome === 'send' && turns) {
          // The agent writes it: the decision is recorded once its turn is resolved (a later sweep).
          if (await turns.open(c, c.agent!.frame, now)) emitTelemetry(logger, 'contact.turn_opened', { channel: c.channel, taskId: c.taskId, purpose: c.purpose, sourceRef: c.sourceRef });
          continue;
        }
        let outboundId: string | null = null;
        if (outcome === 'send' && mode === 'active') {
          outboundId = (await store.createPlatformNotice({ taskId: c.taskId, noticeKey: c.noticeKey, text: c.text, correlationId: `contact:${c.sourceRef}`, ...(c.replyButtons ? { replyButtons: c.replyButtons } : {}) })).record.outboundId;
        }
        const recorded = await contacts.recordDecision({ sourceRef: c.sourceRef, purpose: c.purpose, channel: c.channel, conversationKey: c.conversationKey, taskId: c.taskId, mode, outcome, rule, rulesVersion: rules.version, text: c.text, template: c.template, outboundId });
        if (!recorded) continue;
        if (outcome === 'send') tally[mode === 'active' ? 'sent' : 'observed'] += 1;
        else tally[outcome] += 1;
        emitTelemetry(logger, 'contact.decided', { channel: c.channel, taskId: c.taskId, purpose: c.purpose, sourceRef: c.sourceRef, mode, outcome, rule });
      } catch (error) {
        tally.failed += 1;
        emitTelemetry(logger, 'contact.failed', { channel: c.channel, taskId: c.taskId, sourceRef: c.sourceRef, error: error instanceof PlatformError ? error.code : 'infrastructure' });
      }
    }
  }

  /**
   * (ADR-077 T4) The gate let the candidate out and the agent's turn is open. Nothing goes once the contact wrote, a
   * person took the conversation or the deadline passed. Otherwise the agent's one reply goes if the source accepts it;
   * if not (refused, several, none, a failed run, or no answer within CONTACT_TURN_WAIT_MS) the source's own text.
   * Idempotent: a crash between the delivery and the decision replays the same delivery.
   */
  async #resolveTurn(c: ContactCandidate, turn: ContactTurnState, turns: ContactTurns, now: Date, tally: { sent: number; dropped: number }): Promise<void> {
    const { store, contacts, rules, logger } = this.#o;
    const delivery = c.agent!.delivery ?? 'required';
    let dropped: string | null = turn.superseded ? 'contact_wrote' : turn.humanOwned ? 'human' : now.getTime() > c.deadline.getTime() ? 'deadline' : null;
    let text = c.text;
    let rule = dropped ?? 'reference';
    let outboundId: string | null = null;
    if (!dropped) {
      if (!turn.ended && !turn.failure && now.getTime() - turn.openedAt.getTime() < CONTACT_TURN_WAIT_MS) return;
      // (ADR-086) Nobody is waiting for this turn: its first failure is retried instead of handing the case to a person.
      if (delivery !== 'required' && turn.failure?.attempt === 1) return turns.retry(c, turn.failure);
      const reply = turn.ended && turn.replies.length === 1 ? turn.replies[0]! : null;
      const accepted = reply ? c.agent!.accept(reply.text) : null;
      if (reply && accepted !== null) {
        text = accepted;
        rule = 'allowed';
        if (delivery === 'never') dropped = rule = 'held';
        else outboundId = await turns.deliverReply(reply.stepId, accepted);
      } else if (delivery !== 'required') {
        // (ADR-086) Nothing goes: the record keeps why (the agent's words, or the reply that was not accepted).
        dropped = rule = turn.failure ? 'turn_failed' : !turn.ended ? 'turn_timeout' : delivery === 'never' ? 'held' : turn.replies.length === 0 ? 'declined' : 'refused';
        text = (turn.replies.at(-1)?.text || turn.closing || c.text).slice(0, 4096);
      } else if (turn.failure) {
        outboundId = await turns.deliverOnFailure(turn.failure.requestId, text);
      } else {
        try {
          outboundId = (await store.createPlatformNotice({ taskId: c.taskId, noticeKey: c.noticeKey, text, correlationId: `contact:${c.sourceRef}` })).record.outboundId;
        } catch (error) {
          // The notice of this key was enqueued before a crash, with a text the source words differently now (what the
          // agent read in its turn): it stays the one message; only its outbound id is not linked.
          if (!(error instanceof PlatformError) || error.code !== 'idempotency_key_reused') throw error;
        }
      }
      emitTelemetry(logger, 'contact.turn_resolved', { channel: c.channel, taskId: c.taskId, sourceRef: c.sourceRef, replies: turn.replies.length, accepted: rule === 'allowed', failed: turn.failure !== null, ended: turn.ended });
    }
    const outcome: ContactOutcome = dropped ? 'dropped' : 'send';
    const recorded = await contacts.recordDecision({ sourceRef: c.sourceRef, purpose: c.purpose, channel: c.channel, conversationKey: c.conversationKey, taskId: c.taskId, mode: 'active', outcome, rule, rulesVersion: rules.version, text, template: null, outboundId });
    if (!recorded) return;
    tally[outcome === 'send' ? 'sent' : 'dropped'] += 1;
    emitTelemetry(logger, 'contact.decided', { channel: c.channel, taskId: c.taskId, purpose: c.purpose, sourceRef: c.sourceRef, mode: 'active', outcome, rule });
  }
}
