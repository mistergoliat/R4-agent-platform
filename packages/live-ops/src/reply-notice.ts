import { emitTelemetry, type StructuredLogger } from '@r4/observability';
import type { ThreadEntry } from './ports.js';

/**
 * (ADR-081 D3) The «someone replied» notice: when a person of the team writes to a contact who has left the conversation,
 * or the agent tells them how their question to the team ended, one email per absence with a link back to that
 * conversation. Generic channel primitive: no agent or domain semantics. The channel adapter builds the link and the
 * message; Core decides only who is due, once, durably.
 */

/** One mailbox, strict: no spaces, no list or comment syntax, exactly one @. */
const MAILBOX = /^[^\s<>,;:"()[\]\\@]{1,64}@[^\s<>,;:"()[\]\\@]{1,189}\.[^\s<>,;:"()[\]\\@]{2,63}$/;

/** The distinct addresses the contact wrote in this conversation, first written first (never one the agent or a person wrote). */
export function contactAddresses(thread: readonly Pick<ThreadEntry, 'kind' | 'text'>[]): string[] {
  const found: string[] = [];
  for (const entry of thread) {
    if (entry.kind !== 'contact' || typeof entry.text !== 'string') continue;
    for (const raw of entry.text.toLowerCase().match(/[^\s<>,;:"()[\]\\@]+@[^\s<>,;:"()[\]\\@]+/g) ?? []) {
      const address = raw.replace(/^['´`¡¿]+/, '').replace(/[.!?'´`]+$/, '');
      if (MAILBOX.test(address) && !found.includes(address)) found.push(address);
    }
  }
  return found;
}

/** Model output is untrusted: the notice address must be one the contact wrote in this very conversation. */
export function acceptNoticeAddress(thread: readonly Pick<ThreadEntry, 'kind' | 'text'>[], proposed: string): { ok: true; address: string } | { ok: false; code: 'invalid_address' | 'address_not_from_contact' } {
  const address = proposed.trim().toLowerCase();
  if (!MAILBOX.test(address)) return { ok: false, code: 'invalid_address' };
  return contactAddresses(thread).includes(address) ? { ok: true, address } : { ok: false, code: 'address_not_from_contact' };
}

/** A contact due a notice: away, with a notice address, and written to since leaving (see ReplyNoticeStore). */
export interface DueReplyNotice {
  readonly bindingId: string;
  readonly taskId: string | null;
  readonly conversationRef: string;
  readonly address: string;
  /** When the contact went away: with the binding, the identity of the notice (one per absence). */
  readonly absenceAt: string;
  /** The name of the first person who wrote since then (null: none recorded, or the agent wrote it). */
  readonly authorName: string | null;
}

export interface ReplyNoticeStore {
  /** Records the accepted address on the open binding of the task. False when the task has no open binding. */
  setNoticeAddress(taskId: string, address: string): Promise<boolean>;
  /**
   * Contacts of `channel` away, with no notice yet, for whom at least `delayMs` ago and after they left a person wrote, or
   * the agent did once a question to the team was answered or expired.
   */
  dueReplyNotices(options: { readonly channel: string; readonly delayMs: number; readonly limit: number }): Promise<DueReplyNotice[]>;
  /** Writes the notice as 'sending' BEFORE any send. Null when this absence already has one (another sweep won). */
  claimReplyNotice(notice: DueReplyNotice): Promise<string | null>;
  finishReplyNotice(noticeId: string, outcome: { readonly status: 'sent' | 'failed' | 'unknown'; readonly providerRef?: string; readonly errorCode?: string }): Promise<void>;
  /** A notice left 'sending' (a crash mid-send) becomes 'unknown': never sent again. Returns rows changed. */
  expireSendingReplyNotices(olderThanMs: number): Promise<number>;
}

/** Thrown by a notifier: `unknown` when the provider may have sent it (timeout, 5xx), `failed` when it surely did not. */
export class ReplyNoticeSendError extends Error {
  constructor(readonly code: string, readonly outcome: 'failed' | 'unknown') {
    super(code);
  }
}

/** The channel adapter: builds the link back to the conversation and the message, and sends it. */
export interface ReplyNotifier {
  send(notice: { readonly noticeId: string; readonly to: string; readonly authorName: string | null; readonly conversationRef: string }, signal?: AbortSignal): Promise<{ readonly providerRef: string }>;
}

/** (ADR-081 D3b) The contact stays away this long after the first message of a person before the notice goes out. */
export const REPLY_NOTICE_DELAY_MS = 120_000;
const SENDING_EXPIRES_MS = 600_000;

export interface ReplyNoticeSweepResult {
  readonly sent: number;
  readonly failed: number;
  readonly unknown: number;
}

/**
 * Durable and concurrent-safe without state of its own: the claim row (unique per binding and absence) is written before
 * the send, so two sweeps or a restart never send the same notice twice; an uncertain send is recorded, never retried.
 */
export class ReplyNoticeSweep {
  readonly #store: ReplyNoticeStore;
  readonly #notifier: ReplyNotifier;
  readonly #channel: string;
  readonly #delayMs: number;
  readonly #logger: StructuredLogger;

  constructor(options: { store: ReplyNoticeStore; notifier: ReplyNotifier; channel: string; delayMs?: number; logger: StructuredLogger }) {
    this.#store = options.store;
    this.#notifier = options.notifier;
    this.#channel = options.channel;
    this.#delayMs = options.delayMs ?? REPLY_NOTICE_DELAY_MS;
    this.#logger = options.logger;
  }

  async sweep(limit = 20): Promise<ReplyNoticeSweepResult> {
    const tally = { sent: 0, failed: 0, unknown: 0 };
    const expired = await this.#store.expireSendingReplyNotices(SENDING_EXPIRES_MS);
    if (expired > 0) emitTelemetry(this.#logger, 'reply_notice.expired', { channel: this.#channel, notices: expired });
    for (const due of await this.#store.dueReplyNotices({ channel: this.#channel, delayMs: this.#delayMs, limit })) {
      const noticeId = await this.#store.claimReplyNotice(due);
      if (!noticeId) continue;
      let outcome: { status: 'sent' | 'failed' | 'unknown'; providerRef?: string; errorCode?: string };
      try {
        const { providerRef } = await this.#notifier.send({ noticeId, to: due.address, authorName: due.authorName, conversationRef: due.conversationRef }, AbortSignal.timeout(20_000));
        outcome = { status: 'sent', providerRef };
      } catch (error) {
        outcome = error instanceof ReplyNoticeSendError ? { status: error.outcome, errorCode: error.code } : { status: 'unknown', errorCode: 'unexpected' };
      }
      await this.#store.finishReplyNotice(noticeId, outcome);
      tally[outcome.status] += 1;
      // Never the address: the binding and the outcome are enough to find it.
      emitTelemetry(this.#logger, 'reply_notice.finished', { channel: this.#channel, bindingId: due.bindingId, taskId: due.taskId, noticeId, status: outcome.status, ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}) });
    }
    return tally;
  }
}
