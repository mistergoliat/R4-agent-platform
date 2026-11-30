import { sha256Hex } from '@r4/contracts';

/**
 * (ADR-053 F2) One person across channels. A contact is (channel, conversationKey); two contacts are linked only with
 * a proof: a bridge code carried from one channel to another, or a person of the team with a reason. A link gives no
 * access to orders or account data, and no continuity to the agent (F3).
 */
export interface ContactRef {
  readonly channel: string;
  readonly conversationKey: string;
}

export interface ContactLinkRecord {
  readonly linkId: string;
  readonly a: ContactRef;
  readonly b: ContactRef;
  readonly method: 'bridge_code' | 'operator';
  readonly reason: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

/** 4 characters without 0, O, 1 or I (owner, 2026-11-30): about a million codes, plenty for 10 minutes and one use. */
export const BRIDGE_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const BRIDGE_CODE_LENGTH = 4;
export const BRIDGE_CODE_TTL_MS = 10 * 60_000;
/** At most this many codes per conversation in one TTL window. */
export const BRIDGE_CODES_PER_WINDOW = 3;
/** A person is at most this many linked contacts (computed when read). */
export const PERSON_MAX_CONTACTS = 20;
/** Who a code redemption is attributed to (the contact proved it; no person of the team). */
export const BRIDGE_CODE_ACTOR = 'contact';

export type BridgeCodeRecording = 'recorded' | 'limited' | 'duplicate';

export interface ContactLinkStore {
  /** The code a contact was given (by its hash). `limited`: too many in the window; `duplicate`: an active code has the same hash. */
  recordBridgeCode(contact: ContactRef, codeSha256: string): Promise<BridgeCodeRecording>;
  /** Redeems an active code from ANOTHER channel, once, and links both contacts. Null: no such active code (nothing happens). */
  redeemBridgeCode(codeSha256: string, contact: ContactRef, inboundId: string): Promise<ContactLinkRecord | null>;
}

/**
 * The bridge code a contact's text carries, by the pack's pattern (its first group is the code), as the hash it was
 * recorded with. Null when there is none or it is not a valid code. Core never knows the wording; the pack does.
 */
export function bridgeCodeHash(text: string, pattern: RegExp): string | null {
  const code = new RegExp(pattern.source, pattern.flags.replace('g', '')).exec(text)?.[1]?.toUpperCase();
  if (!code || code.length !== BRIDGE_CODE_LENGTH || ![...code].every((c) => BRIDGE_CODE_ALPHABET.includes(c))) return null;
  return sha256Hex(code);
}
