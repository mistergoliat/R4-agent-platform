import { z } from 'zod';
import { inputContextSchema, timestampSchema } from '@r4/contracts';
import { PROVIDER_STATUSES, type OutboundOrigin, type SubmissionResult } from './delivery.js';

/**
 * Channel-neutral contracts (R4-I). A concrete channel adapter (outside Core)
 * translates its provider's transport into these and back; it owns nothing
 * else — never a task, goal, decision or pack state. Core and packs see only
 * these shapes.
 */
const channelId = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);
const ref = z.string().min(1).max(256);

/** Only what R4 needs from an inbound provider event — never the raw provider payload. */
export const canonicalInboundSchema = z.strictObject({
  channel: channelId,
  /** The provider-side account the conversation happens on (e.g. a business number id). */
  accountRef: ref,
  /** The external conversation identity (the delivery address of replies). */
  conversationRef: ref,
  /** Who sent it on the provider side (usually equal to conversationRef in 1:1 channels). */
  senderRef: ref,
  /** The provider's identity of this event/message: the inbound dedupe key. */
  providerEventId: ref,
  occurredAt: timestampSchema,
  content: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('text'), text: z.string().trim().min(1).max(8000) }),
    /** Content R4 does not represent (video, documents, location…): classified, never silently dropped. */
    z.strictObject({ kind: z.literal('unsupported'), contentType: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/) }),
    /** A reaction to an earlier message: the emoji (null = the reaction was removed) and the provider id of that message. */
    z.strictObject({ kind: z.literal('reaction'), emoji: z.string().min(1).max(16).nullable(), targetProviderMessageId: ref }),
    /**
     * (ADR-068) What the contact said in a call on this channel, as transcribed by the channel's call gateway. It is never
     * an ordinary typed text: the pack frames it (MediaPerception.frameTranscript); without that, it is unsupported content.
     */
    z.strictObject({ kind: z.literal('transcript'), text: z.string().trim().min(1).max(4000), source: z.enum(['call']) }),
    /**
     * (Inbound multimodal v1) An image or audio the contact sent: only the provider's REFERENCE, never the bytes. It is
     * downloaded and perceived only for autonomous work (media.ts); otherwise it is held exactly like `unsupported`.
     */
    z.strictObject({
      kind: z.literal('media'),
      mediaKind: z.enum(['image', 'audio', 'sticker']),
      mediaId: z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/),
      mimeType: z.string().regex(/^[a-z]+\/[a-z0-9.+-]+(; ?[a-z0-9=._ -]+)*$/i).max(128),
      /** The provider's SHA-256 of the file (hex), when it states one. */
      sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
      /** The contact's own text sent with an image. */
      caption: z.string().trim().min(1).max(1024).nullable(),
      /** A recorded voice note, as opposed to a forwarded audio file. */
      voice: z.boolean(),
    }),
  ]),
  /** Small provider metadata useful for audit (ids, types); no personal data, no free text. */
  metadata: z.record(z.string().max(64), z.union([z.string().max(128), z.number(), z.boolean()])).default({}),
  /**
   * (ADR-079 D2) A structured hint the adapter built from validated values only (closed sets and numbers), besides the
   * text: it becomes the task input's context, which can only select a read the agent definition prepares. Text only.
   */
  context: inputContextSchema.optional(),
});
export type CanonicalInbound = z.output<typeof canonicalInboundSchema>;

/** Provider delivery evidence for an earlier submission. */
export const providerStatusEventSchema = z.strictObject({
  channel: channelId,
  providerMessageId: ref,
  status: z.enum(PROVIDER_STATUSES),
  occurredAt: timestampSchema,
  /** Dedupe identity of this evidence (providers may re-deliver it). */
  eventKey: z.string().min(1).max(512),
  /** Sanitized provider error code of a failure. */
  errorCode: z.string().max(64).nullable(),
});
export type ProviderStatusEvent = z.infer<typeof providerStatusEventSchema>;

/** An item of a genuine (authenticated) provider notification that cannot be canonicalized. */
export interface RejectedInbound {
  readonly providerEventId: string | null;
  readonly reason: string;
}

/**
 * (ADR-057 D3) The contact opened or left the conversation (for example, the web chat window). Only a channel that can
 * tell reports it; it never carries content. Applied only if newer than what is stored.
 */
export interface ContactPresenceEvent {
  readonly accountRef: string;
  readonly conversationRef: string;
  readonly state: 'present' | 'away';
  readonly occurredAt: string;
}

/**
 * (ADR-067 D1) The contact rated the conversation (`conversation`: the card was `shown`, then `bien`, `mas_o_menos`
 * or `mal`) or one reply (`message`: `up` or `down`, with that reply's outbound id). An Evaluation signal of the
 * channel, never an input: the agent never sees it. The comment is the contact's own text: untrusted data.
 */
export const FEEDBACK_VALUES = { conversation: ['shown', 'bien', 'mas_o_menos', 'mal'], message: ['up', 'down'] } as const;
export const FEEDBACK_COMMENT_MAX = 500;
export type FeedbackScope = keyof typeof FEEDBACK_VALUES;
export type FeedbackValue = (typeof FEEDBACK_VALUES)[FeedbackScope][number];
/** A rating of the whole conversation the contact can give (not `shown`). */
export type ConversationRating = 'bien' | 'mas_o_menos' | 'mal';

/**
 * (ADR-067 S3) The id of a reply button that rates the conversation: a channel adapter that sends reply buttons reads
 * a tap on one back as a `feedback` event, never as a message. Any other id is not a rating.
 */
export const feedbackReplyId = (value: ConversationRating): string => `feedback:${value}`;
export function ratingOfReplyId(id: string): ConversationRating | null {
  const m = /^feedback:(bien|mas_o_menos|mal)$/.exec(id);
  return m ? (m[1] as ConversationRating) : null;
}

export interface ContactFeedbackEvent {
  readonly accountRef: string;
  readonly conversationRef: string;
  /** The provider's event id: a re-delivery with the same id is ignored. */
  readonly eventId: string;
  readonly scope: FeedbackScope;
  readonly value: FeedbackValue;
  /** Required for `message` (the rated reply), null for `conversation`. */
  readonly outboundId: string | null;
  /** Trimmed, at most FEEDBACK_COMMENT_MAX characters; null when absent or empty. */
  readonly comment: string | null;
  readonly occurredAt: string;
}

/**
 * (ADR-069 D2) The full transcript of a channel session (a call): what the speech engine heard from the contact and
 * what the agent's voice said, in order. A record of the conversation, never an input: the agent never sees it. The
 * contact's lines are their own words (untrusted, personal); the agent's lines are model output (untrusted).
 */
export const TRANSCRIPT_MAX_LINES = 600;
export const TRANSCRIPT_LINE_MAX = 2000;
export interface SessionTranscriptLine {
  readonly speaker: 'contact' | 'agent';
  readonly at: string;
  readonly text: string;
}
export interface SessionTranscriptEvent {
  readonly accountRef: string;
  readonly conversationRef: string;
  /** The provider's event id: a re-delivery with the same id is ignored. */
  readonly eventId: string;
  readonly modality: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly lines: readonly SessionTranscriptLine[];
  /** The sender's body went over the caps and was cut from the end. */
  readonly truncated: boolean;
  /** The sender's audit of figures the agent's voice said without backing (ADR-068 D3); null when none ran. */
  readonly audit: { readonly delegations: number; readonly unbacked: readonly string[] } | null;
}

/**
 * (ADR-053 F2) The channel gave this conversation a bridge code to carry to another channel. Only the code's SHA-256
 * travels: R4 never sees the code itself. Never an input: nothing wakes, the agent never sees it.
 */
export interface ContactBridgeEvent {
  readonly accountRef: string;
  readonly conversationRef: string;
  readonly codeSha256: string;
}

/**
 * (ADR-084 D2) An account a channel verified for one conversation: who issued the proof, the account's reference there,
 * a display hint the contact recognizes (never the full identifier) and until when the proof holds. R4 never interprets
 * `ref`; it is read only from that conversation's own binding, and it never links contacts (ADR-053).
 */
export interface VerifiedAccount {
  readonly issuer: string;
  readonly ref: string;
  readonly hint: string;
  readonly until: string;
}

/**
 * (ADR-084 D2) The channel verified the conversation's account (`account`), or that it has none now (null clears it).
 * `issuedAt` is when the proof was issued. Never an input: nothing wakes, the agent never sees it.
 */
export interface VerifiedAccountEvent {
  readonly accountRef: string;
  readonly conversationRef: string;
  readonly issuedAt: string;
  readonly account: VerifiedAccount | null;
}

export interface ParsedNotification {
  readonly inbound: readonly CanonicalInbound[];
  readonly statuses: readonly ProviderStatusEvent[];
  readonly rejected: readonly RejectedInbound[];
  readonly presence?: readonly ContactPresenceEvent[];
  readonly feedback?: readonly ContactFeedbackEvent[];
  readonly transcripts?: readonly SessionTranscriptEvent[];
  readonly bridges?: readonly ContactBridgeEvent[];
  readonly verifiedAccounts?: readonly VerifiedAccountEvent[];
  /** (ADR-084) Why each account proof was dropped without effect (not verified, or not configured): for metrics only. */
  readonly droppedAccountProofs?: readonly string[];
}

export type HeaderBag = Readonly<Record<string, string | undefined>>;

export interface InboundChannelAdapter {
  readonly channel: string;
  /**
   * (ADR-089) The accounts of the channel this adapter serves. Declared: its process takes only their messages, so
   * several gateways of ONE channel can share a database. Absent: every account of the channel, as before.
   */
  readonly accountRefs?: readonly string[];
  /**
   * R4-I.1: the adapter attests that every inbound it canonicalizes belongs to a one-to-one
   * conversation whose subject is the conversation reference. Absent means not attested: an
   * inspector then never takes `senderRef === conversationRef` as proof of a direct sender.
   */
  readonly directConversations?: boolean;
  /**
   * (ADR-068) A second ingress for the same channel (e.g. its call gateway), served at
   * `/v1/channels/<route>/webhook`. Absent: the channel's own provider ingress, at its channel id.
   */
  readonly route?: string;
  /**
   * (ADR-068) Only for a trusted internal provider: the webhook answer lists the task and input each item landed on,
   * so the provider can read the reply. Never set for an external provider.
   */
  readonly returnsOutcomes?: boolean;
  /** Provider subscription handshake (if the provider has one). */
  verifySubscription(query: Readonly<Record<string, string | undefined>>): { readonly ok: true; readonly body: string } | { readonly ok: false; readonly status: number; readonly reason: string };
  /** Authenticity of a notification, on the raw body exactly as received. Fails closed. */
  authenticate(rawBody: string, headers: HeaderBag): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** Canonicalization; never throws for a well-formed but unsupported item (it is `rejected` or `unsupported`). */
  parse(rawBody: string): ParsedNotification;
}

/**
 * (Platform notice document) One file sent with a platform notice: the owner's own bytes, staged by the agent pack
 * after verifying them against the owner's SHA-256 (never regenerated by R4). Never logged.
 */
export interface OutboundDocument {
  readonly contentType: 'application/pdf';
  /** `^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$`, shown to the contact. */
  readonly filename: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface OutboundSubmission {
  readonly outboundId: string;
  /** R4's durable idempotency key of this outbound (passed to the provider only if it documents one). */
  readonly idempotencyKey: string;
  readonly accountRef: string;
  readonly recipientRef: string;
  /** The message text; with a document, its caption. */
  readonly text: string;
  readonly attempt: number;
  /** Who wrote it. A channel that can show the author (the web chat) tells a person's message from the agent's. */
  readonly origin?: OutboundOrigin;
  /** (ADR-048 D5) For a person's message, the name to show as its author (a channel that can show one). */
  readonly authorName?: string;
  /** Present only for a platform notice that carries a document (sent only by adapters with `supportsDocuments`). */
  readonly document?: OutboundDocument;
  /** (ADR-067 S3) Present only for a platform notice with reply buttons (sent only by adapters with `supportsReplyButtons`). */
  readonly replyButtons?: readonly ReplyButton[];
}

/**
 * (ADR-067 S3) A reply button sent with a platform notice: the contact taps it instead of typing. `id` comes back on
 * the tap; `title` is what the contact sees.
 */
export interface ReplyButton {
  readonly id: string;
  readonly title: string;
}

/** Why these buttons cannot be sent (1 to 3, unique ids `^[a-z][a-z0-9_.:-]{0,63}$`, titles of 1 to 20 characters), or null. */
export function replyButtonsProblem(buttons: readonly ReplyButton[]): string | null {
  if (buttons.length < 1 || buttons.length > 3) return 'a notice carries 1 to 3 reply buttons';
  if (new Set(buttons.map((b) => b.id)).size !== buttons.length) return 'reply button ids must be unique';
  if (buttons.some((b) => !/^[a-z][a-z0-9_.:-]{0,63}$/.test(b.id))) return 'a reply button id must be a plain key';
  if (buttons.some((b) => b.title.trim().length === 0 || [...b.title].length > 20)) return 'a reply button title has 1 to 20 characters';
  return null;
}

/**
 * Splits a text into the parts a provider accepts (`fits`), at paragraph, then line, then word boundaries (a word longer
 * than a part is cut by characters). A text that fits is returned whole.
 */
export function splitTextParts(text: string, fits: (part: string) => boolean): string[] {
  if (fits(text)) return [text];
  const parts: string[] = [];
  let current = '';
  const push = (piece: string, sep: string) => {
    const joined = current ? `${current}${sep}${piece}` : piece;
    if (fits(joined)) current = joined;
    else {
      if (current) parts.push(current);
      current = piece;
    }
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    if (fits(paragraph)) push(paragraph, '\n\n');
    else
      for (const line of paragraph.split('\n'))
        for (const word of line.split(' ')) {
          if (fits(word)) push(word, ' ');
          else for (const ch of word) push(ch, '');
        }
  }
  if (current) parts.push(current);
  return parts;
}

/** (ADR-089) Channel → the accounts served there; a channel without an entry is served whole. */
export type ChannelAccounts = Readonly<Record<string, readonly string[]>>;

/** What these adapters serve. One adapter of a channel that does not say its accounts serves them all. */
export function channelAccounts(adapters: Iterable<{ readonly channel: string; readonly accountRefs?: readonly string[] }>): ChannelAccounts {
  const served = new Map<string, readonly string[] | null>();
  for (const { channel, accountRefs } of adapters) {
    const held = served.get(channel);
    served.set(channel, held === null || !accountRefs ? null : [...(held ?? []), ...accountRefs]);
  }
  return Object.fromEntries([...served].flatMap(([channel, refs]) => (refs ? [[channel, refs]] : [])));
}

export interface OutboundChannelAdapter {
  readonly channel: string;
  /**
   * (ADR-089) The accounts of the channel this adapter serves. Declared: its process takes only their messages, so
   * several gateways of ONE channel can share a database. Absent: every account of the channel, as before.
   */
  readonly accountRefs?: readonly string[];
  /** What this implementation is: a real provider, a documented sandbox, or a local fake (tests). */
  readonly bindingKind: 'real' | 'sandbox' | 'local-fake';
  /** The documented provider contract it follows. */
  readonly contractRef: string;
  /** Free-text window after the last contact message (e.g. 24 h); null = none. */
  readonly customerWindowMs: number | null;
  /** True when `submit` sends `submission.document`; otherwise such an outbound is refused before any provider call. */
  readonly supportsDocuments?: boolean;
  /** True when `submit` sends `submission.replyButtons`; otherwise such an outbound is refused before any provider call. */
  readonly supportsReplyButtons?: boolean;
  /**
   * (ADR-029 §8, amendment 1) True only when the provider treats a repeated submission with the same
   * `idempotencyKey` as the same message (one message, same id). Then an `unknown` is re-sent with that key
   * within the same `maxAttempts` budget; otherwise `unknown` is never re-sent.
   */
  readonly dedupesByIdempotencyKey?: boolean;
  /**
   * One submission. Must classify honestly: `unknown` whenever the request
   * may have reached the provider without a definitive answer. Must never
   * retry by itself (the delivery owner decides).
   */
  submit(submission: OutboundSubmission, options: { readonly timeoutMs: number }): Promise<SubmissionResult>;
  /**
   * Working signal (optional, cosmetic, best effort): tells the contact that the platform is working on this inbound
   * (for example a read receipt and a typing indicator). It is never a message, never part of delivery state, never retried
   * by the platform. Resolves false on any failure; must not throw.
   */
  signalWorking?(signal: { readonly accountRef: string; readonly providerEventId: string; /** The conversation the inbound came from (a channel that addresses the indicator to the contact needs it). */ readonly conversationRef?: string }, options: { readonly timeoutMs: number }): Promise<boolean>;
}
