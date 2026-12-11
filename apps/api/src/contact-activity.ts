import type { ContactActivityRow } from '@r4/persistence-postgres';
import type { ServiceReader } from './service-reader.js';

/**
 * GET /v1/contact-activity: who is talking with the platform (or a person of the team through it) and who asked not to
 * be written to, by address, so another service (Customer Profile) can keep them out of its own contact. Addresses
 * only: never a message text, a name or a task id. Read-only, no model.
 */
export interface ContactActivityItem {
  readonly channel: 'whatsapp' | 'web';
  /** WhatsApp: the contact's number (E.164, with «+»). Web: the email the visitor left for reply notices. */
  readonly address: string;
  readonly kind: 'conversation' | 'opt_out';
  /** conversation: its newest message; opt_out: when the contact opted out. */
  readonly at: string;
}

export interface ContactActivity {
  readonly asOf: string;
  readonly days: number;
  readonly items: readonly ContactActivityItem[];
}

export interface ContactActivityRoute {
  /** Only its own token (R4_CONTACT_ACTIVITY_TOKEN_SHA256): the generic service reader and operators are refused. */
  readonly allowed: ServiceReader;
  readonly read: (days: number) => Promise<ContactActivity>;
}

const PHONE = /^\+?([1-9]\d{6,14})$/;

/** The address of a row in its channel, or null (another channel, a redacted number, a web visitor who left none). */
function addressOf(row: ContactActivityRow): Pick<ContactActivityItem, 'channel' | 'address'> | null {
  if (row.channel === 'whatsapp') {
    const digits = PHONE.exec(row.recipientRef ?? '')?.[1];
    return digits ? { channel: 'whatsapp', address: `+${digits}` } : null;
  }
  return row.channel === 'web' && row.noticeAddress ? { channel: 'web', address: row.noticeAddress } : null;
}

/** Rows newest first → one item per (channel, address, kind), with its newest `at`. */
export function toContactActivity(days: number, read: { readonly asOf: Date; readonly rows: readonly ContactActivityRow[] }): ContactActivity {
  const items = new Map<string, ContactActivityItem>();
  for (const row of read.rows) {
    const where = addressOf(row);
    if (!where) continue;
    const key = `${where.channel}\u0000${where.address}\u0000${row.kind}`;
    if (!items.has(key)) items.set(key, { ...where, kind: row.kind, at: row.at.toISOString() });
  }
  return { asOf: read.asOf.toISOString(), days, items: [...items.values()] };
}
