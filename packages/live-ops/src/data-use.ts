import type { VerifiedAccount } from './channel.js';

/**
 * (ADR-091) What a contact's data may be used for. Each purpose is asked, recorded and checked on its own: allowing one
 * never allows another, and `outbound_contact` is per channel (its scope). R4 only reads `conversation_personalization`.
 */
export const DATA_USE_PURPOSES = ['web_analytics', 'conversation_personalization', 'persistent_personalization', 'group_segmentation', 'outbound_contact'] as const;
export type DataUsePurpose = (typeof DATA_USE_PURPOSES)[number];
/** The longest a permission given in a conversation holds; it also ends with the conversation. */
export const CONVERSATION_PERMISSION_MS = 12 * 3_600_000;

/** The contact's own act on the control the channel drew, with the notice they were shown. Never read from a text. */
export interface DataUseEvent {
  readonly accountRef: string;
  readonly conversationRef: string;
  readonly eventId: string;
  readonly purpose: DataUsePurpose;
  readonly decision: 'granted' | 'denied' | 'revoked';
  readonly noticeVersion: string | null;
  readonly occurredAt: string;
}

export interface DataUseFacts {
  readonly channel: string;
  /** The channel's own reference of the conversation. */
  readonly conversationRef: string;
  readonly open: boolean;
  /** The account the channel verified for this conversation. */
  readonly account: VerifiedAccount | null;
  /** The newest decision for the purpose. */
  readonly latest: { readonly permissionId: string; readonly state: 'granted' | 'denied' | 'revoked'; readonly identityIssuer: string | null; readonly noticeVersion: string | null; readonly validUntil: string | null } | null;
}

/** A conversation whose granted data must stop being used: its task is ended so nothing derived from it stays in use. */
export interface EndedDataUse {
  readonly bindingId: string;
  readonly taskId: string | null;
}

export interface DataUseStore {
  /**
   * Records a decision on the OPEN binding of the conversation. A grant needs an account verified right now
   * (`no_identity`) and to be newer than the last decision (`stale`); a denial or a revocation is always recorded.
   * `ended`: the binding had a grant for the purpose and this decision ends it (also on a re-delivery).
   */
  record(channel: string, conversationKey: string, event: Pick<DataUseEvent, 'eventId' | 'purpose' | 'decision' | 'noticeVersion' | 'occurredAt'>, validForMs: number): Promise<{ readonly outcome: 'recorded' | 'duplicate' | 'no_conversation' | 'no_identity' | 'stale'; readonly ended: EndedDataUse | null }>;
  /** The channel now verifies another account, or none: every grant of the conversation ends. */
  endOnIdentityChange(channel: string, conversationKey: string, account: Pick<VerifiedAccount, 'issuer' | 'ref'> | null, at: string): Promise<EndedDataUse | null>;
  factsByTask(taskId: string, purpose: DataUsePurpose): Promise<DataUseFacts | null>;
  /** Of the open binding of the conversation. */
  factsByConversation(channel: string, conversationKey: string, purpose: DataUsePurpose): Promise<DataUseFacts | null>;
}

export type DataUseRefusal = 'no_conversation' | 'not_asked' | 'denied' | 'revoked' | 'expired' | 'notice_changed' | 'no_identity';
export type DataUseDecision = { readonly allowed: true; readonly permissionId: string; readonly account: VerifiedAccount } | { readonly allowed: false; readonly reason: DataUseRefusal };

/**
 * What the channel's control may show, decided here: `ask` (an account is verified and nothing was decided under this
 * notice), `declined`, `active` (until when), or `unavailable` (nobody to ask). Never the account.
 */
export interface DataUseState {
  readonly state: 'unavailable' | 'ask' | 'declined' | 'active';
  readonly until: string | null;
}
export function dataUseState(facts: DataUseFacts | null, now: Date, noticeVersion: string): DataUseState {
  const { latest = null, account = null } = facts?.open ? facts : {};
  // The proof of the account is short-lived and renewed by the channel; the permission outlives it, and is only used with it.
  if (latest?.state === 'granted' && latest.noticeVersion === noticeVersion && latest.validUntil && Date.parse(latest.validUntil) > now.getTime()) return { state: 'active', until: latest.validUntil };
  if (!account || !(Date.parse(account.until) > now.getTime())) return { state: 'unavailable', until: null };
  return { state: latest && latest.state !== 'granted' ? 'declined' : 'ask', until: null };
}

/** Fails closed: anything missing, old or unclear is a refusal. No model takes part. */
export function decideDataUse(facts: DataUseFacts | null, now: Date, noticeVersion: string): DataUseDecision {
  const no = (reason: DataUseRefusal) => ({ allowed: false as const, reason });
  if (!facts?.open) return no('no_conversation');
  const { latest, account } = facts;
  if (!latest) return no('not_asked');
  if (latest.state !== 'granted') return no(latest.state);
  if (!latest.validUntil || !(Date.parse(latest.validUntil) > now.getTime())) return no('expired');
  if (latest.noticeVersion !== noticeVersion) return no('notice_changed');
  if (!account || !(Date.parse(account.until) > now.getTime()) || account.issuer !== latest.identityIssuer) return no('no_identity');
  return { allowed: true, permissionId: latest.permissionId, account };
}
