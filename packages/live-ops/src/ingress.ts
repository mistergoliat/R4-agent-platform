import { PlatformError, sha256Hex, type CreateTaskRequestInput, type IdGenerator, type Principal } from '@r4/contracts';
import { emitTelemetry, type StructuredLogger } from '@r4/observability';
import type { TaskRuntime, TemporalRuntime } from '@r4/task-runtime';
import { decideInboundAutonomy, type InboundAutonomyDecision } from './autonomy.js';
import { FEEDBACK_COMMENT_MAX, canonicalInboundSchema, type CanonicalInbound, type ContactFeedbackEvent, type HeaderBag, type InboundChannelAdapter } from './channel.js';
import type { AutonomyControls } from './controls.js';
import type { ProductionConfig, ProductionSecrets } from './mode.js';
import type { InboundInspector } from './inspection.js';
import { isOptOut, type ContactOptOut, type ContactStore } from './contact.js';
import { bridgeCodeHash, type ContactLinkStore } from './contact-links.js';
import { mediaRefContent, parseMediaRefContent, parseReactionRefContent, parseTranscriptRefContent, reactionRefContent, transcriptRefContent, type MediaKind, type MediaPerception } from './media.js';
import { CONVERSATION_PERMISSION_MS, dataUseState, type DataUseEvent, type DataUseState, type DataUseStore, type EndedDataUse } from './data-use.js';
import { IDLE_TIMEOUT } from './idle-close.js';
import type { OutboundDeliveryRuntime } from './outbound.js';
import type { ConversationBindingRecord, InboundEventRecord, ProductionStore } from './ports.js';
import { profileFingerprint, profileLabel, type ProductionProfile } from './profile.js';
import { conversationKey, laneRoute, rolloutEligibility, rolloutFingerprint, type RolloutEligibility } from './rollout.js';

/**
 * How a pack opens the durable task that serves a new channel conversation.
 * `request` must be deterministic in the binding (it is replayed through the
 * task's creation idempotency key); `afterOpen` must be idempotent.
 */
export interface ConversationTaskFactory {
  readonly requestedBy: Principal;
  request(binding: { readonly bindingId: string; readonly channel: string }): CreateTaskRequestInput;
  afterOpen?(taskId: string, binding: ConversationBindingRecord): Promise<void>;
}

/**
 * (ADR-045) One extra profile the same gateway serves for an explicit set of conversations (keyed hashes, never
 * addresses) AND for the rollout percentage cohort (`laneRoute`). The lane is decided only when a binding is OPENED
 * and persisted on it (`binding.profile`); everything after that follows the binding, never the current
 * configuration. Every named lane conversation must also be allowlisted in the rollout, and the cohort is eligible
 * by the rollout itself: a lane never widens who gets autonomy.
 */
export interface ConversationLane {
  readonly conversationKeys: readonly string[];
  readonly profile: ProductionProfile;
  readonly taskFactory: ConversationTaskFactory;
}

export interface ChannelIngressOptions {
  readonly store: ProductionStore;
  readonly tasks: TaskRuntime;
  readonly temporal: TemporalRuntime;
  readonly controls: AutonomyControls;
  readonly adapters: readonly InboundChannelAdapter[];
  /** Provider status notifications arrive on the same webhook; the delivery owner applies them. */
  readonly delivery: Pick<OutboundDeliveryRuntime, 'applyProviderStatus'>;
  readonly config: ProductionConfig;
  readonly secrets: ProductionSecrets;
  readonly profile: ProductionProfile;
  readonly taskFactory: ConversationTaskFactory;
  readonly ids: IdGenerator;
  readonly logger: StructuredLogger;
  /** R4-I.1 (ADR-040): the single inspection point, by composition. Absent: ingress is exactly R4-I. */
  readonly inspector?: InboundInspector;
  /** ADR-045: absent, ingress is exactly R4-I (one profile per gateway). */
  readonly lane?: ConversationLane;
  /**
   * Notified (synchronously, after the input is durable) when an inbound starts AUTONOMOUS work, e.g. for the
   * gateway's cosmetic working signal. Must not throw or block; its failures are ignored. Absent: nothing.
   */
  readonly onAutonomousInput?: (input: { readonly channel: string; readonly accountRef: string; readonly conversationRef: string; readonly providerEventId: string; readonly taskId: string }) => void;
  /**
   * (Inbound multimodal v1) Perception of images and voice notes. Absent — or with an inspector composed, whose ADR-040
   * guarantees cover text only — a media item is exactly an `unsupported` one (held per profile, never downloaded).
   * Present: a media item is acknowledged at once and processed right after (download + perception take seconds), and it
   * is downloaded ONLY when its input starts autonomous work, in a task no human owns, of a binding whose profile is one
   * of `profiles` (every other profile keeps holding media exactly as before).
   */
  readonly media?: { readonly perception: MediaPerception; readonly profiles: readonly string[] };
  /**
   * (ADR-055 rule 1) Opt-out words, decided here without the model. A text equal to one is recorded as the contact's
   * opt-out. In a live case no person owns, the input is recorded without waking the agent and the fixed confirmation
   * is sent; in a new case the agent receives the pack's frame instead of the words. Absent: exactly as before.
   */
  readonly contact?: { readonly store: ContactStore; readonly optOut: ContactOptOut };
  /**
   * (ADR-053 F2) Bridge codes between channels. The adapter's `bridges` events record a code a conversation was given;
   * with `pattern` (the pack's wording, first group = the code), a text of ANOTHER channel carrying an active code links
   * both contacts. The input itself is unchanged (no continuity for the agent). Absent: exactly as before.
   */
  readonly bridge?: { readonly store: ContactLinkStore; readonly pattern?: RegExp };
  /** (ADR-091) Where the contact's data-use decisions are kept, and the notice in force. Absent: they are dropped, so nothing is ever allowed. */
  readonly dataUse?: { readonly store: DataUseStore; readonly noticeVersion: string };
  /**
   * (ADR-082 D1) The one rating that reaches the agent: a «mal» of the whole conversation. It becomes a system input
   * framed by the pack (`frame`, the contact's comment or null), once per binding, only for a binding of one of
   * `profiles` that is open, autonomous and owned by no person. Absent: no rating wakes anything (ADR-067 D1).
   */
  readonly badRating?: { readonly profiles: readonly string[]; readonly frame: (comment: string | null) => string };
  /**
   * (ADR-067 S3) The fixed answers to a rating of the conversation, as platform notices on its open case (never the
   * model): `thanks` after «bien», `askComment` after «mas_o_menos» or «mal». The contact's next text within
   * `commentWindowMs` of such a rating is its comment: kept with the rating, recorded as a quiet input (the agent is not
   * woken) and answered with `commentThanks`. Absent: a rating is only recorded (ADR-067 D1).
   */
  readonly feedbackReplies?: { readonly thanks: string; readonly askComment: string; readonly commentThanks: string; readonly commentWindowMs: number };
}

interface ServedProfile {
  readonly label: string;
  readonly fingerprint: string;
  readonly profile: ProductionProfile;
  readonly taskFactory: ConversationTaskFactory;
}

export type IngestOutcome =
  | { readonly kind: 'duplicate'; readonly inboundId: string }
  /** (media) Durable and acknowledged; processed right after the response (or by the resume sweep after a crash). */
  | { readonly kind: 'deferred'; readonly inboundId: string }
  | { readonly kind: 'ingested'; readonly inboundId: string; readonly taskId: string; readonly inputId: string; readonly taskCreated: boolean; readonly disposition: string }
  | { readonly kind: 'failed'; readonly inboundId: string; readonly code: string };

export interface WebhookResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly contentType?: string;
}

/** Marker text of an input whose content R4 cannot represent (platform-authored, not contact text). */
export function unsupportedContentMarker(contentType: string): string {
  return `[unsupported inbound content: ${contentType}]`;
}

/**
 * Canonical channel ingress (R4-I). The only way production traffic enters
 * R4: provider notification → authenticate → canonicalize → dedupe (durable
 * unique identity) → conversation binding → durable canonical input on the
 * bound task — and nothing else. No model, domain owner or delivery is
 * called inside the request; workers execute asynchronously.
 *
 * Autonomy is decided here only as a HOLD (never as execution): when the
 * kill switch is engaged, the conversation is denied or outside its cohort,
 * or the content is unsupported (per profile), the task is held for humans
 * in the same transaction that records the input — the input is never lost
 * and never starts autonomous work.
 */
/**
 * PostgreSQL stores no U+0000 in text or jsonb: one in what a contact wrote would fail every write it reaches. It is
 * dropped from every string of a parsed notification, at the boundary (the signature was already checked on the raw body).
 */
function withoutNul<T>(value: T): T {
  if (typeof value === 'string') return (value.includes('\u0000') ? value.replaceAll('\u0000', '') : value) as T;
  if (Array.isArray(value)) return value.map(withoutNul) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutNul(v)])) as T;
  return value;
}

export class ChannelIngress {
  readonly #o: ChannelIngressOptions;
  /** By ingress route (`route` ?? channel); (ADR-068) a channel may have a second, internal ingress (its call gateway). */
  readonly #adapters: ReadonlyMap<string, InboundChannelAdapter>;
  /** The channel's own provider adapter (no `route`): what its attestations (directConversations) are read from. */
  readonly #byChannel: ReadonlyMap<string, InboundChannelAdapter>;
  readonly #main: ServedProfile;
  readonly #lane: (ServedProfile & { readonly keys: ReadonlySet<string> }) | null;
  readonly #rolloutFingerprint: string;
  /** Media inbound being processed in this process right now (the resume sweep never takes them twice). */
  readonly #inFlight = new Set<string>();

  constructor(options: ChannelIngressOptions) {
    this.#o = options;
    this.#adapters = new Map(options.adapters.map((a) => [a.route ?? a.channel, a]));
    this.#byChannel = new Map(options.adapters.filter((a) => a.route === undefined).map((a) => [a.channel, a]));
    this.#main = { label: profileLabel(options.profile), fingerprint: profileFingerprint(options.profile), profile: options.profile, taskFactory: options.taskFactory };
    const lane = options.lane;
    this.#lane = lane ? { label: profileLabel(lane.profile), fingerprint: profileFingerprint(lane.profile), profile: lane.profile, taskFactory: lane.taskFactory, keys: new Set(lane.conversationKeys) } : null;
    if (options.media && options.media.profiles.length === 0) throw new PlatformError('precondition', 'media_perception_refused', 'media perception needs at least one profile');
    if (this.#lane) {
      const { rollout } = options.config;
      const problems: string[] = [];
      if (this.#lane.label === this.#main.label) problems.push(`the lane profile ${this.#lane.label} is the gateway profile`);
      if (this.#lane.profile.channel.id !== options.profile.channel.id) problems.push(`the lane profile serves channel ${this.#lane.profile.channel.id}, not ${options.profile.channel.id}`);
      if (this.#lane.keys.size === 0) problems.push('the lane has no conversations');
      for (const key of this.#lane.keys) {
        if (!rollout.allowlist.includes(key) || rollout.denylist.includes(key)) problems.push(`lane conversation ${key.slice(0, 12)}… is not allowlisted (or is denied) in the rollout`);
      }
      if (problems.length > 0) throw new PlatformError('precondition', 'conversation_lane_refused', `refusing the conversation lane:\n- ${problems.join('\n- ')}`);
    }
    this.#rolloutFingerprint = rolloutFingerprint(options.config.rollout);
  }

  /** The profile a NEW binding of this conversation is opened with. */
  #assign(key: string, eligibility: RolloutEligibility): ServedProfile {
    return this.#lane && laneRoute(eligibility, key, this.#lane.keys) === 'lane' ? this.#lane : this.#main;
  }

  /** The composed profile an existing binding was opened with (null: none of this gateway's). */
  #servedBy(binding: ConversationBindingRecord): ServedProfile | null {
    if (binding.profile === this.#main.label) return this.#main;
    if (this.#lane && binding.profile === this.#lane.label) return this.#lane;
    return null;
  }

  channels(): string[] {
    return [...new Set([...this.#adapters.values()].map((a) => a.channel))];
  }

  verify(channel: string, query: Readonly<Record<string, string | undefined>>): WebhookResponse {
    const adapter = this.#adapters.get(channel);
    if (!adapter) return { status: 404, body: { error: 'unknown_channel' } };
    const verified = adapter.verifySubscription(query);
    return verified.ok ? { status: 200, body: { challenge: verified.body }, contentType: 'text/plain' } : { status: verified.status, body: { error: verified.reason } };
  }

  /**
   * One provider notification, as received (raw body for the signature).
   * 401 when not authentic (the provider's retries are harmless: nothing was
   * persisted). 200 once every item is durable — including items that could
   * not be canonicalized (recorded as rejected: a provider retry cannot fix
   * them, so no retry loop). 500 only on an infrastructure failure, so the
   * provider re-delivers (safe: dedupe). Items are isolated: one that fails
   * never stops the items after it (often another contact's message); the 500
   * is answered once every item was tried.
   */
  async receive(route: string, rawBody: string, headers: HeaderBag, correlationId: string): Promise<WebhookResponse> {
    const adapter = this.#adapters.get(route);
    if (!adapter) return { status: 404, body: { error: 'unknown_channel' } };
    const { channel } = adapter;
    const auth = adapter.authenticate(rawBody, headers);
    if (!auth.ok) {
      emitTelemetry(this.#o.logger, 'inbound.authentication_failed', { channel, reason: auth.reason, correlationId });
      return { status: 401, body: { error: 'unauthenticated' } };
    }
    const parsed = withoutNul(adapter.parse(rawBody));
    const results = { ingested: 0, deferred: 0, duplicates: 0, failed: 0, rejected: 0, statuses: 0 };
    let threw = 0;
    const isolated = async (step: string, item: () => Promise<void>): Promise<void> => {
      try {
        await item();
      } catch (error) {
        threw += 1;
        emitTelemetry(this.#o.logger, 'inbound.item_failed', { channel, step, error: error instanceof PlatformError ? error.code : 'infrastructure', correlationId });
      }
    };
    const reject = async (providerEventId: string | null, reason: string): Promise<void> => {
      const { created } = await this.#o.store.recordInbound({
        inboundId: this.#o.ids.next(), channel, providerEventId: providerEventId ?? `unidentified:${sha256Hex(rawBody).slice(0, 48)}`, contentKind: 'rejected', contentType: null, content: null, contentSha256: null,
        conversationKey: null, accountRef: null, conversationRef: null, occurredAt: null, status: 'rejected', failureCode: reason.slice(0, 120), correlationId,
      });
      if (created) emitTelemetry(this.#o.logger, 'inbound.rejected', { channel, reason: reason.slice(0, 64), correlationId });
      results.rejected += 1;
    };
    for (const item of parsed.rejected) await isolated('rejected', () => reject(item.providerEventId ?? null, item.reason));
    // (ADR-091) What ends a permission goes first: a message of the same notification already opens the new case.
    for (const a of parsed.verifiedAccounts ?? []) {
      await isolated('data_use', async () => {
        const ended = await this.#o.dataUse?.store.endOnIdentityChange(channel, conversationKey(this.#o.secrets.identityHashKey, channel, a.accountRef, a.conversationRef), a.account, a.issuedAt);
        if (ended) await this.#endDataUse(channel, ended, 'identity_change', correlationId);
      });
    }
    let dataUse = 0;
    const decide = async (e: DataUseEvent) => {
      const r = await this.#o.dataUse?.store.record(channel, conversationKey(this.#o.secrets.identityHashKey, channel, e.accountRef, e.conversationRef), e, CONVERSATION_PERMISSION_MS);
      if (r?.outcome === 'recorded' || r?.outcome === 'duplicate') dataUse += 1;
      emitTelemetry(this.#o.logger, 'channel.data_use', { channel, purpose: e.purpose, decision: e.decision, outcome: r?.outcome ?? 'not_composed', correlationId });
      if (r?.ended) await this.#endDataUse(channel, r.ended, e.decision, correlationId);
    };
    for (const e of parsed.dataUse ?? []) if (e.decision !== 'granted') await isolated('data_use', () => decide(e));
    const landed: { taskId: string; inputId: string }[] = [];
    for (const inbound of parsed.inbound) {
      await isolated('inbound', async () => {
        // Not canonical after all (e.g. a text that was only NUL characters): a provider retry cannot fix it.
        if (!canonicalInboundSchema.safeParse(inbound).success) return reject(typeof inbound.providerEventId === 'string' && inbound.providerEventId ? inbound.providerEventId : null, 'not_canonical');
        const outcome = await this.ingest(inbound, correlationId);
        if (outcome.kind === 'ingested' && adapter.returnsOutcomes) landed.push({ taskId: outcome.taskId, inputId: outcome.inputId });
        if (outcome.kind === 'ingested') results.ingested += 1;
        else if (outcome.kind === 'deferred') results.deferred += 1;
        else if (outcome.kind === 'duplicate') results.duplicates += 1;
        else results.failed += 1;
      });
    }
    for (const status of parsed.statuses) {
      await isolated('status', async () => {
        await this.#o.delivery.applyProviderStatus(status);
        results.statuses += 1;
      });
    }
    // (ADR-057 D3) Presence is a hint for the people on the desk, never an input: nothing wakes, nothing is recorded as inbound.
    let presence = 0;
    for (const p of parsed.presence ?? []) {
      await isolated('presence', async () => {
        presence += await this.#o.store.recordPresence(conversationKey(this.#o.secrets.identityHashKey, channel, p.accountRef, p.conversationRef), p.state, p.occurredAt);
      });
    }
    // (ADR-067 D1) A rating is an Evaluation signal of the channel, never an input: nothing wakes, the agent never sees it.
    // (ADR-082 D1) The one exception: a «mal» of the whole conversation, where the pack composed it.
    let feedback = 0;
    for (const f of parsed.feedback ?? []) {
      await isolated('feedback', async () => {
        const key = conversationKey(this.#o.secrets.identityHashKey, channel, f.accountRef, f.conversationRef);
        feedback += await this.#o.store.recordFeedback(channel, key, f);
        // Also on a re-delivery: the input is idempotent by binding, so a crash between the two is healed by the edge's retry.
        if (f.scope === 'conversation' && f.value === 'mal') await this.#badRating(channel, key, f, correlationId);
        if (f.scope === 'conversation' && f.value !== 'shown') await this.#ratingReply(channel, key, f, correlationId);
      });
    }
    // (ADR-069 D2) A session transcript is a record of the conversation, never an input: nothing wakes, the agent never sees it.
    let transcripts = 0;
    for (const t of parsed.transcripts ?? []) {
      await isolated('transcript', async () => {
        transcripts += await this.#o.store.recordTranscript(channel, conversationKey(this.#o.secrets.identityHashKey, channel, t.accountRef, t.conversationRef), t);
      });
    }
    // (ADR-053 F2) A bridge code the channel gave a conversation: only its hash, never an input. The sender shows the
    // code only once it is recorded (`bridges` = how many were recorded; `limited` or `duplicate` are not).
    let bridges = 0;
    for (const b of parsed.bridges ?? []) {
      const bridge = this.#o.bridge;
      if (!bridge) break;
      await isolated('bridge', async () => {
        const recorded = await bridge.store.recordBridgeCode({ channel, conversationKey: conversationKey(this.#o.secrets.identityHashKey, channel, b.accountRef, b.conversationRef) }, b.codeSha256);
        if (recorded === 'recorded') bridges += 1;
        emitTelemetry(this.#o.logger, 'contact.bridge_code', { channel, outcome: recorded, correlationId });
      });
    }
    // (ADR-084 D2) An account the channel verified for a conversation: kept on its open binding only, never an input.
    // The account itself is never logged (only the outcome).
    for (const reason of parsed.droppedAccountProofs ?? []) emitTelemetry(this.#o.logger, 'channel.verified_account', { channel, outcome: 'dropped', reason: reason.slice(0, 32), correlationId });
    let accounts = 0;
    for (const a of parsed.verifiedAccounts ?? []) {
      await isolated('verified_account', async () => {
        const written = await this.#o.store.recordVerifiedAccount(channel, conversationKey(this.#o.secrets.identityHashKey, channel, a.accountRef, a.conversationRef), a);
        accounts += written;
        emitTelemetry(this.#o.logger, 'channel.verified_account', { channel, outcome: written === 0 ? 'not_applied' : a.account ? 'recorded' : 'cleared', correlationId });
      });
    }
    for (const e of parsed.dataUse ?? []) if (e.decision === 'granted') await isolated('data_use', () => decide(e));
    // (ADR-091) What the channel's control shows next: the platform's answer, never the channel's guess.
    let state: DataUseState | null = null;
    const about = parsed.dataUse?.at(-1) ?? parsed.verifiedAccounts?.at(-1);
    if (this.#o.dataUse && about) {
      const { store, noticeVersion } = this.#o.dataUse;
      await isolated('data_use_state', async () => {
        state = dataUseState(await store.factsByConversation(channel, conversationKey(this.#o.secrets.identityHashKey, channel, about.accountRef, about.conversationRef), 'conversation_personalization'), new Date(), noticeVersion);
      });
    }
    // Something was not made durable: the provider re-delivers the notification (what already landed is a duplicate).
    if (threw > 0) return { status: 500, body: { error: 'partial_failure', failed: threw } };
    return { status: 200, body: { ok: true, ...results, ...(parsed.presence ? { presence } : {}), ...(parsed.feedback ? { feedback } : {}), ...(parsed.transcripts ? { transcripts } : {}), ...(parsed.bridges ? { bridges } : {}), ...(parsed.dataUse ? { dataUse } : {}), ...(state ? { dataUseState: state } : {}), ...(parsed.verifiedAccounts ? { accounts } : {}), ...(adapter.returnsOutcomes ? { landed } : {}) } };
  }

  /**
   * (ADR-091) The conversation's data stops being used at once: its task ends (a run in progress is fenced, a reply not
   * sent yet is cancelled, and its workspace, goals and reads never reach another task) and its binding closes, so the
   * next message opens a clean case. A task a person owns is left to them: the agent's replies derived from the data are
   * already out of its context. Idempotent: a re-delivered decision ends what a crash left open.
   * ponytail: it also ends a case that never used the data; tell them apart if visitors lose quotes by turning it off.
   */
  async #endDataUse(channel: string, ended: EndedDataUse, reason: string, correlationId: string): Promise<void> {
    const { store, temporal, logger } = this.#o;
    if (ended.taskId) {
      if ((await store.taskState(ended.taskId))?.humanOwned) return;
      await temporal.cancelTaskByPlatform(ended.taskId, { note: `data use ended (${reason}): the next message opens a new case`, actorRef: 'platform:data-use', correlationId });
    }
    await store.closeBinding(ended.bindingId, 'data_use_ended');
    emitTelemetry(logger, 'conversation.binding.closed', { channel, bindingId: ended.bindingId, taskId: ended.taskId, reason: 'data_use_ended' });
  }

  /**
   * (ADR-082 D1) A bad rating of the conversation, as a system input to its open task. Never a hold, never a new task: a
   * conversation without an open task, a person on it, a held or excluded binding or a profile that did not opt in only
   * keeps the rating (ADR-067 D2). Once per binding: a second «mal», or the same one again, is the same input.
   */
  async #badRating(channel: string, key: string, f: ContactFeedbackEvent, correlationId: string): Promise<void> {
    const rating = this.#o.badRating;
    if (!rating) return;
    const { store, controls, config, temporal, logger } = this.#o;
    const binding = await store.findOpenBinding(channel, key);
    const served = binding?.taskId ? this.#servedBy(binding) : null;
    let outcome = 'woke';
    if (!binding?.taskId || !served || !rating.profiles.includes(served.label)) outcome = 'not_composed';
    else {
      const state = await store.taskState(binding.taskId);
      const decision = decideInboundAutonomy({
        controls: await controls.state(), channel, deniedNow: config.rollout.denylist.includes(key), bindingAutonomous: binding.autonomy === 'autonomous',
        unsupportedContent: false, unsupportedContentPolicy: served.profile.unsupportedContent,
      });
      if (!state || state.terminalIntent || state.status === 'completed' || state.status === 'cancelled' || state.status === 'failed') outcome = 'task_ended';
      else if (state.humanOwned) outcome = 'human_owned';
      else if (decision.kind === 'hold') outcome = `held:${decision.reason}`;
      else {
        try {
          const input = { externalKey: `rating-bad:${binding.bindingId}`, content: rating.frame(f.comment), sourceRef: `channel:${channel}`, occurredAt: f.occurredAt };
          const result = await temporal.submitInput(binding.taskId, input, { kind: 'system', ref: `channel:${channel}:rating` }, correlationId);
          if (result.replayed) outcome = 'already_woken';
        } catch (error) {
          // A second «mal» with another comment is the same input key: the agent was already told once.
          if (!(error instanceof PlatformError) || !['task_not_accepting_input', 'task_terminal', 'idempotency_key_reused'].includes(error.code)) throw error;
          outcome = error.code === 'idempotency_key_reused' ? 'already_woken' : 'task_ended';
        }
      }
    }
    emitTelemetry(logger, 'feedback.bad_rating', { channel, taskId: binding?.taskId ?? null, outcome, correlationId });
  }

  /**
   * (ADR-067 S3) The pack's fixed answer to a rating, on the conversation's open case. Idempotent by the rating's event:
   * a re-delivery replays the same notice. Delivery decides the rest (a person on the case, a closed window: not sent).
   */
  async #ratingReply(channel: string, key: string, f: ContactFeedbackEvent, correlationId: string): Promise<void> {
    const replies = this.#o.feedbackReplies;
    if (!replies) return;
    const binding = await this.#o.store.findOpenBinding(channel, key);
    if (binding?.taskId) {
      const text = f.value === 'bien' ? replies.thanks : replies.askComment;
      await this.#o.store.createPlatformNotice({ taskId: binding.taskId, noticeKey: `feedback.reply:${sha256Hex(`${channel}|${f.eventId}`).slice(0, 40)}`, text, correlationId });
    }
    emitTelemetry(this.#o.logger, 'feedback.reply', { channel, taskId: binding?.taskId ?? null, value: f.value, correlationId });
  }

  /** Canonical inbound → durable input. Idempotent by the provider event identity. */
  async ingest(raw: CanonicalInbound, correlationId: string): Promise<IngestOutcome> {
    const event = canonicalInboundSchema.parse(raw);
    const key = conversationKey(this.#o.secrets.identityHashKey, event.channel, event.accountRef, event.conversationRef);
    // Without perception, a media item is recorded exactly as before multimodal v1 (`unsupported`, its type only).
    // A reaction is kept (emoji + target) only where media perception is composed; elsewhere it is unsupported, as before.
    const ec = event.content;
    const c = ec.kind === 'media' && !this.#perceivesMedia(undefined, ec.mediaKind) ? { kind: 'unsupported' as const, contentType: ec.mediaKind }
      : ec.kind === 'reaction' && !this.#perceivesMedia() ? { kind: 'unsupported' as const, contentType: 'reaction' }
      // (ADR-068) What the contact said in a call is kept only where the pack frames it; elsewhere it is unsupported content.
      : ec.kind === 'transcript' && !(this.#perceivesMedia() && this.#o.media?.perception.frameTranscript) ? { kind: 'unsupported' as const, contentType: 'transcript' }
      : ec;
    // A media item keeps only its provider reference until it is perceived (or held as unsupported); never bytes.
    // A contact's text never starts with a platform header: "[r4:…" written by the contact is neutralized, so it can
    // never pose as a perceived file or a reaction.
    const text = c.kind === 'text' ? c.text.replace(/^(\s*)\[\s*r4\s*:/i, '$1[r4 :') : c.kind === 'reaction' ? reactionRefContent({ emoji: c.emoji, targetProviderMessageId: c.targetProviderMessageId })
      : c.kind === 'transcript' ? transcriptRefContent({ text: c.text, source: c.source }) : c.kind === 'media'
      ? mediaRefContent({ kind: c.mediaKind, mediaId: c.mediaId, mimeType: c.mimeType, sha256: c.sha256, caption: c.caption, voice: c.voice })
      : unsupportedContentMarker(c.contentType);
    const inbound = {
      inboundId: this.#o.ids.next(),
      channel: event.channel,
      providerEventId: event.providerEventId,
      contentKind: c.kind === 'reaction' || c.kind === 'transcript' ? ('unsupported' as const) : c.kind,
      contentType: c.kind === 'unsupported' ? c.contentType : c.kind === 'media' ? c.mediaKind : c.kind === 'reaction' ? 'reaction' : c.kind === 'transcript' ? 'transcript' : 'text',
      content: text,
      contentSha256: sha256Hex(text),
      conversationKey: key,
      accountRef: event.accountRef,
      conversationRef: event.conversationRef,
      occurredAt: event.occurredAt,
      status: 'received',
      failureCode: null,
      correlationId,
      ...(event.context && c.kind === 'text' ? { inputContext: event.context } : {}),
    } as const;
    const { inspector } = this.#o;
    // With an inspector, the content is decided (and hashed) only inside the locked inbound transaction.
    const { record, created } = inspector
      ? await this.#o.store.recordInboundInspected(inbound, {
          inspector,
          inspectable: c.kind === 'text',
          senderRef: event.senderRef,
          direct: this.#byChannel.get(event.channel)?.directConversations === true && event.senderRef === event.conversationRef,
        })
      : await this.#o.store.recordInbound(inbound);
    if (!created) {
      emitTelemetry(this.#o.logger, 'inbound.duplicate', { channel: event.channel, inboundId: record.inboundId, status: record.status, correlationId });
      return { kind: 'duplicate', inboundId: record.inboundId };
    }
    emitTelemetry(this.#o.logger, 'inbound.received', { channel: event.channel, inboundId: record.inboundId, contentKind: c.kind, correlationId });
    if (record.contentKind === 'media' && this.#perceivesMedia()) {
      // Acknowledged now (the row is durable); download and perception run after the response. A crash leaves the row
      // `received` and the resume sweep processes it.
      this.#inFlight.add(record.inboundId);
      void this.#process(record)
        .catch((error: unknown) => emitTelemetry(this.#o.logger, 'inbound.media.deferred_failed', { channel: record.channel, inboundId: record.inboundId, error: error instanceof PlatformError ? error.code : 'infrastructure' }))
        .finally(() => this.#inFlight.delete(record.inboundId));
      return { kind: 'deferred', inboundId: record.inboundId };
    }
    return this.#process(record);
  }

  /** Crash recovery: inbound persisted but never settled (the process died between persistence and ingestion). */
  async resumeUnsettled(olderThanMs = 30_000, limit = 50): Promise<IngestOutcome[]> {
    const pending = await this.#o.store.unsettledInbound(olderThanMs, limit, this.channels());
    const out: IngestOutcome[] = [];
    for (const record of pending) {
      if (this.#inFlight.has(record.inboundId)) continue;
      this.#inFlight.add(record.inboundId);
      try {
        out.push(await this.#process(record));
      } catch (error) {
        // One row that fails never blocks the rows after it: it stays `received` for the next sweep.
        // ponytail: no attempt cap, a row that always fails is retried every sweep; add a counter column if one ever does.
        emitTelemetry(this.#o.logger, 'inbound.item_failed', { channel: record.channel, step: 'resume', inboundId: record.inboundId, error: error instanceof PlatformError ? error.code : 'infrastructure' });
      } finally {
        this.#inFlight.delete(record.inboundId);
      }
    }
    return out;
  }

  /**
   * Media is perceived only when perception is composed, no inspector is (its guarantees cover text only) and, for a
   * given binding, its profile is one perception was enabled for. Without a label: for any profile of this gateway.
   */
  #perceivesMedia(profileLabel?: string, kind?: string | null): boolean {
    const m = this.#o.media;
    return m !== undefined && this.#o.inspector === undefined && (profileLabel === undefined || m.profiles.includes(profileLabel))
      && (kind === undefined || (kind !== null && m.perception.kinds.has(kind as MediaKind)));
  }

  /**
   * The input text of a media inbound, decided once. Held, human-owned or not perceivable: the unsupported marker, and
   * nothing is downloaded. Otherwise it is perceived and the framed text is made durable on the inbound row BEFORE it
   * becomes an input, so a crash after this point never perceives (or downloads) the same message again.
   */
  async #mediaText(record: InboundEventRecord, binding: ConversationBindingRecord, held: boolean, profileLabel: string): Promise<string> {
    const ref = record.contentKind === 'media' ? parseMediaRefContent(record.content ?? '') : null;
    const humanOwned = binding.taskId ? ((await this.#o.store.taskState(binding.taskId))?.humanOwned ?? false) : false;
    let text = unsupportedContentMarker(record.contentType ?? 'media');
    const reaction = record.contentKind === 'unsupported' ? parseReactionRefContent(record.content ?? '') : null;
    const transcript = record.contentKind === 'unsupported' ? parseTranscriptRefContent(record.content ?? '') : null;
    const perception = this.#o.media?.perception;
    if (!held && !humanOwned && transcript && perception?.frameTranscript && this.#perceivesMedia(profileLabel)) {
      // (ADR-068) What the contact said in a call: framed by the pack, never an ordinary typed text.
      text = perception.frameTranscript(transcript);
      emitTelemetry(this.#o.logger, 'inbound.media.perceived', { channel: record.channel, inboundId: record.inboundId, outcome: 'transcript', reason: transcript.source });
    } else if (!held && !humanOwned && reaction && this.#perceivesMedia(profileLabel)) {
      // (Reactions) The agent learns which of its messages was reacted to, and whether it is its latest one (the offer).
      const target = await this.#o.store.reactionTarget(record.channel, reaction.targetProviderMessageId);
      const own = target && target.taskId === binding.taskId ? target : null;
      text = this.#o.media!.perception.frameReaction({ emoji: reaction.emoji, target: own ? { text: own.text, latest: own.latest, stepId: own.stepId } : null });
      emitTelemetry(this.#o.logger, 'inbound.media.perceived', { channel: record.channel, inboundId: record.inboundId, outcome: 'reaction', reason: own ? (own.latest ? 'latest_agent_message' : 'earlier_message') : 'unknown_message' });
    } else if (!held && !humanOwned && !transcript && !(ref && this.#perceivesMedia(profileLabel, ref.kind)) && this.#perceivesMedia(profileLabel)) {
      // Not representable here (an album, a sticker, a kind without a provider…): the agent answers, nothing is downloaded.
      text = this.#o.media!.perception.frameUnsupported(record.contentType ?? 'unsupported');
      emitTelemetry(this.#o.logger, 'inbound.media.perceived', { channel: record.channel, inboundId: record.inboundId, outcome: 'not_representable', reason: record.contentType ?? null });
    } else if (!held && !humanOwned && ref && this.#perceivesMedia(profileLabel, ref.kind)) {
      try {
        const result = await this.#o.media!.perception.perceive(ref, { accountRef: record.accountRef! });
        emitTelemetry(this.#o.logger, 'inbound.media.perceived', { channel: record.channel, inboundId: record.inboundId, outcome: result.outcome, reason: result.reason, ...result.evidence });
        text = result.text;
      } catch {
        // The port never throws; if an implementation does, the input is the marker (never a retry loop of downloads).
        emitTelemetry(this.#o.logger, 'inbound.media.perceived', { channel: record.channel, inboundId: record.inboundId, outcome: 'degraded', reason: 'perception_threw' });
      }
    }
    // Durable BEFORE it becomes an input (also the marker): a resume submits exactly what may already be submitted.
    await this.#o.store.recordInboundPerception(record.inboundId, text);
    return text;
  }

  async #process(stale: InboundEventRecord): Promise<IngestOutcome> {
    const { store, controls, config, temporal, tasks, logger } = this.#o;
    // A snapshot (resume sweep) may be older than the row: a media or unsupported row is processed only while still received.
    const record = stale.contentKind === 'media' || stale.contentKind === 'unsupported' ? await store.inboundEvent(stale.inboundId) : stale;
    if (!record || record.status !== 'received') return { kind: 'duplicate', inboundId: stale.inboundId };
    if (record.conversationKey === null || record.accountRef === null || record.conversationRef === null || record.content === null || record.occurredAt === null) {
      await store.settleInbound(record.inboundId, { status: 'failed', failureCode: 'incomplete_inbound_record' });
      return { kind: 'failed', inboundId: record.inboundId, code: 'incomplete_inbound_record' };
    }
    const media = record.contentKind === 'media';
    const unsupportedRow = record.contentKind === 'unsupported';
    /** The text of a media or unsupported input: the stored decision (after a crash: exactly what may already be submitted), or decided below. */
    let mediaText: string | null = media && parseMediaRefContent(record.content) === null ? record.content
      : unsupportedRow && record.content !== unsupportedContentMarker(record.contentType ?? '') && parseReactionRefContent(record.content) === null && parseTranscriptRefContent(record.content) === null ? record.content : null;
    let decidedHere = false;
    const contact = this.#o.contact;
    const optOut = contact !== undefined && record.contentKind === 'text' && isOptOut(contact.optOut, record.content);
    try {
      if (optOut) await contact.store.recordOptOut({ channel: record.channel, conversationKey: record.conversationKey, source: 'contact_keyword', inboundId: record.inboundId });
      // (ADR-053 F2) A code carried from another channel links both contacts; the text still reaches the case unchanged.
      const bridge = this.#o.bridge;
      const codeSha256 = bridge?.pattern && record.contentKind === 'text' ? bridgeCodeHash(record.content, bridge.pattern) : null;
      if (bridge && codeSha256) {
        const link = await bridge.store.redeemBridgeCode(codeSha256, { channel: record.channel, conversationKey: record.conversationKey }, record.inboundId);
        emitTelemetry(logger, 'contact.link.bridged', { channel: record.channel, inboundId: record.inboundId, linked: link !== null, linkId: link?.linkId ?? null });
      }
      for (let attempt = 0; ; attempt += 1) {
        let binding = await store.findOpenBinding(record.channel, record.conversationKey);
        if (binding?.taskId) {
          const state = await store.taskState(binding.taskId);
          // Truly terminal work is never revived: a new contact opens a new task (no cross-task memory).
          if (!state || state.terminalIntent || state.status === 'completed' || state.status === 'cancelled' || state.status === 'failed') {
            // A case the idle close ended keeps its reason whichever process closes the binding first.
            await store.closeBinding(binding.bindingId, state?.statusReason === IDLE_TIMEOUT ? IDLE_TIMEOUT : state ? `task_${state.terminalIntent ? 'terminal_intent' : state.status}` : 'task_missing');
            emitTelemetry(logger, 'conversation.binding.closed', { channel: record.channel, bindingId: binding.bindingId, taskId: binding.taskId, reason: state?.status ?? 'task_missing' });
            binding = null;
          }
        }
        // A taskless binding opened for a profile this gateway no longer composes (a crash between opening and attaching).
        // If its task was already created, the binding follows that task (never a second task for the same input; a
        // terminal one is handled by the submission's terminal race below). Otherwise reopen under the current assignment.
        if (binding && !binding.taskId && !this.#servedBy(binding)) {
          const created = await store.taskByCreationKey(`conversation-${binding.bindingId}`);
          if (created) {
            binding = await store.attachTask(binding.bindingId, created);
            // The crash came before the open hook ran; hooks are idempotent (the pack's hook, not the profile's).
            await this.#main.taskFactory.afterOpen?.(created, binding);
          } else {
            await store.closeBinding(binding.bindingId, 'profile_not_served');
            emitTelemetry(logger, 'conversation.binding.closed', { channel: record.channel, bindingId: binding.bindingId, taskId: null, reason: 'profile_not_served' });
            binding = null;
          }
        }
        if (!binding) {
          const eligibility = rolloutEligibility(config.rollout, record.conversationKey);
          const assigned = this.#assign(record.conversationKey, eligibility);
          binding = await store.openBinding({
            bindingId: this.#o.ids.next(), channel: record.channel, conversationKey: record.conversationKey, accountRef: record.accountRef, recipientRef: record.conversationRef,
            autonomy: eligibility.eligible ? 'autonomous' : 'excluded', eligibilityReason: eligibility.reason, rolloutFingerprint: this.#rolloutFingerprint,
            profile: assigned.label, profileFingerprint: assigned.fingerprint,
          });
          emitTelemetry(logger, 'conversation.binding.opened', { channel: record.channel, bindingId: binding.bindingId, autonomy: binding.autonomy, eligibilityReason: binding.eligibilityReason, rolloutBucketed: eligibility.reason === 'cohort', profile: binding.profile });
        }
        // Everything after the opening follows the binding (ADR-045): its profile, never the current lane configuration.
        const served = this.#servedBy(binding) ?? this.#main;
        const { taskFactory } = served;
        // Media is unsupported content (held per profile, never downloaded) unless perceived for this binding's profile.
        // With perception composed for this profile, content it cannot represent is answered by the agent (no hand-off);
        // without it, such content is held per profile exactly as before.
        const unsupported = (unsupportedRow || (media && !this.#perceivesMedia(served.label, record.contentType))) && !this.#perceivesMedia(served.label);
        const decision: InboundAutonomyDecision = decideInboundAutonomy({
          controls: await controls.state(),
          channel: record.channel,
          deniedNow: config.rollout.denylist.includes(record.conversationKey),
          bindingAutonomous: binding.autonomy === 'autonomous',
          unsupportedContent: unsupported,
          unsupportedContentPolicy: served.profile.unsupportedContent,
        });
        const hold = decision.kind === 'hold' ? { reason: decision.reason, summary: decision.summary } : undefined;
        // Decided once; again only after a terminal race (nothing was submitted, and the new task may decide otherwise).
        if ((media || unsupportedRow) && (mediaText === null || (attempt > 0 && decidedHere))) {
          mediaText = await this.#mediaText(record, binding, hold !== undefined, served.label);
          decidedHere = true;
        }
        // (ADR-067 S3) The contact's comment on the rating they just gave (decided before the input, so a resume decides the same).
        const replies = this.#o.feedbackReplies;
        const commentOn = replies && record.contentKind === 'text' && !optOut && !hold && binding.taskId
          ? await store.feedbackAwaitingComment(record.channel, record.conversationKey, binding.taskId, { providerEventId: record.providerEventId, occurredAt: record.occurredAt }, replies.commentWindowMs)
          : null;
        // A new case opened by an opt-out: the agent confirms it from the pack's frame (the words stay on the inbound row).
        const framed = optOut && !hold && !binding.taskId ? contact.optOut.frame : null;
        // (ADR-079 D2) The adapter's context goes with the contact's own text only (never a frame the platform wrote).
        const context = record.inputContext && record.contentKind === 'text' && !framed ? { context: record.inputContext } : {};
        const input = { externalKey: record.providerEventId, content: framed ?? mediaText ?? record.content, sourceRef: `channel:${record.channel}`, occurredAt: record.occurredAt, ...context };
        // The provider identity is a provisional participant reference; the address itself never becomes a principal.
        const actor: Principal = { kind: 'user', ref: `${record.channel}:${record.conversationKey.slice(0, 32)}` };
        try {
          let taskId: string;
          let inputId: string;
          let taskCreated = false;
          let held: boolean;
          let quiet = false;
          if (!binding.taskId) {
            const result = await temporal.createTaskWithInput(tasks, {
              request: taskFactory.request({ bindingId: binding.bindingId, channel: binding.channel }),
              requestedBy: taskFactory.requestedBy,
              correlationId: `conversation-${binding.bindingId}`,
              idempotencyKey: `conversation-${binding.bindingId}`,
            }, input, actor, hold ? { hold } : {});
            binding = await store.attachTask(binding.bindingId, result.taskId);
            await taskFactory.afterOpen?.(result.taskId, binding);
            ({ taskId, inputId, held } = result);
            taskCreated = !result.taskReplayed;
          } else {
            const state = await store.taskState(binding.taskId);
            quiet = (optOut || commentOn !== null) && !hold && !state?.humanOwned;
            // (ADR-028, amendment 2) The contact wrote again: a run-failure handoff nobody accepted is released (bounded per hour).
            // ponytail: media and the opt-out words were classified above as human-owned, so the first message after a
            // failure resumes on text only (an image arrives as its marker); classify after the release if that matters.
            const resume = !hold && !optOut && config.runFailureResumesPerHour ? { resumeAfterRunFailure: config.runFailureResumesPerHour } : {};
            const result = await temporal.submitInput(binding.taskId, input, actor, record.correlationId, quiet ? { quiet } : hold && !state?.humanOwned ? { hold } : resume);
            ({ inputId, held } = result);
            taskId = binding.taskId;
          }
          const humanOwned = (await store.taskState(taskId))?.humanOwned ?? false;
          const disposition = quiet ? (optOut ? 'opt_out' : 'feedback_comment') : held && hold ? `held:${hold.reason}` : humanOwned ? 'human_owned' : hold ? `held:${hold.reason}` : 'autonomous';
          await store.touchBinding(binding.bindingId, record.occurredAt);
          // Idempotent by its key: a resumed inbound replays the same notice.
          if (quiet && optOut) await store.createPlatformNotice({ taskId, noticeKey: `contact.opt-out:${record.inboundId}`, text: contact.optOut.confirmation, correlationId: record.correlationId });
          if (quiet && commentOn) {
            // The contact's own words (untrusted): stored like the rating's comment from any channel, never interpreted.
            await store.recordFeedback(record.channel, record.conversationKey, {
              accountRef: record.accountRef, conversationRef: record.conversationRef, eventId: record.providerEventId, scope: 'conversation', value: commentOn,
              outboundId: null, comment: record.content.trim().slice(0, FEEDBACK_COMMENT_MAX), occurredAt: record.occurredAt,
            });
            await store.createPlatformNotice({ taskId, noticeKey: `feedback.comment:${record.inboundId}`, text: replies!.commentThanks, correlationId: record.correlationId });
          }
          await store.settleInbound(record.inboundId, { status: 'ingested', bindingId: binding.bindingId, taskId, inputId, disposition });
          emitTelemetry(logger, 'inbound.ingested', { channel: record.channel, inboundId: record.inboundId, taskId, inputId, taskCreated, disposition, correlationId: record.correlationId });
          if (disposition === 'autonomous' && this.#o.onAutonomousInput) {
            try {
              this.#o.onAutonomousInput({ channel: record.channel, accountRef: record.accountRef, conversationRef: record.conversationRef, providerEventId: record.providerEventId, taskId });
            } catch {
              // Cosmetic hook: it never changes the outcome of an ingested input.
            }
          }
          return { kind: 'ingested', inboundId: record.inboundId, taskId, inputId, taskCreated, disposition };
        } catch (error) {
          // The task became terminal between the check and the submission: close the binding and open a new one once.
          if (attempt === 0 && error instanceof PlatformError && (error.code === 'task_not_accepting_input' || error.code === 'task_terminal') && binding.taskId) {
            const ended = await store.taskState(binding.taskId);
            await store.closeBinding(binding.bindingId, ended?.statusReason === IDLE_TIMEOUT ? IDLE_TIMEOUT : 'task_terminal_race');
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      // Deterministic refusals are poison for this event (a retry cannot fix them): settle as failed, visible in attention.
      if (error instanceof PlatformError && (error.kind === 'validation' || error.code === 'idempotency_key_reused')) {
        await store.settleInbound(record.inboundId, { status: 'failed', failureCode: error.code });
        emitTelemetry(logger, 'inbound.rejected', { channel: record.channel, inboundId: record.inboundId, reason: error.code });
        return { kind: 'failed', inboundId: record.inboundId, code: error.code };
      }
      // Infrastructure: stays `received`; the provider's retry or the resume sweep settles it.
      throw error;
    }
  }
}
