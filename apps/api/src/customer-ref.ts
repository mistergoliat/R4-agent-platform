import type { ProfileOf, SeenContact } from '@r4/persistence-postgres';
import { z } from 'zod';

/**
 * (Ventas customer record) Who the customer of a conversation is, by Customer Profile (CP). R4 asks CP with the
 * conversation's own channel key (the WhatsApp number, or the email a web visitor left for reply notices) and gives back
 * only CP's opaque customer reference: never the key. CP's answer is external input and is validated.
 *
 * An invoice number is a second, weaker way: the one a seller types, or the last one the customer wrote in the
 * conversation next to a word like «factura» or «pedido». Invoice numbers are sequential, so a match by number is
 * reported apart (`invoice`) and the reader must treat it as «confirm with the customer».
 */
export type TaskCustomerRef =
  | { readonly status: 'found'; readonly customerRef: string; readonly matchedBy: 'whatsapp' | 'email' }
  | { readonly status: 'not_found' | 'ambiguous'; readonly matchedBy: 'whatsapp' | 'email' }
  /** No usable key: a web visitor who left no email, another channel, or a number already redacted by retention. */
  | { readonly status: 'no_key' }
  /** CP did not answer, or answered something unexpected. */
  | { readonly status: 'unavailable' };

export type InvoiceSource = 'web' | 'pos';

/** The invoice number's own answer. `number` is what the seller typed or the customer wrote: nothing new to the reader. */
export type TaskInvoiceMatch = {
  readonly number: string;
  readonly from: 'seller' | 'conversation';
} & (
  | { readonly status: 'found'; readonly customerRef: string; readonly source: InvoiceSource }
  | { readonly status: 'not_found' | 'generic' | 'unavailable' }
  /** `web_or_pos`: the number is a web invoice and a physical-store sale of different customers; ask again with `source`. */
  | { readonly status: 'ambiguous'; readonly reason?: 'web_or_pos' }
);

export type TaskCustomer = TaskCustomerRef & { readonly invoice?: TaskInvoiceMatch };

/** The task's conversation key, read by the API's store; null when there is none. */
export interface TaskChannelKey {
  readonly channel: string;
  /** The WhatsApp number; null once redacted. */
  readonly phone: string | null;
  /** The email a web visitor left for reply notices. */
  readonly email: string | null;
}

const REF = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const resolved = z.object({ status: z.enum(['found', 'not_found', 'ambiguous']), customerRef: REF.optional() });
const invoiceResolved = z.object({
  status: z.enum(['found', 'not_found', 'ambiguous', 'generic']),
  customerRef: REF.optional(),
  source: z.enum(['web', 'pos']).optional(),
  reason: z.literal('web_or_pos').optional(),
});

// A number of 3–9 digits within a few characters after «factura», «boleta», «pedido», «orden», «compra», «folio»,
// «ticket», «n°/nro» or «número». Not an amount ($ or thousands separators) and not part of a longer number.
// ponytail: a keyword heuristic, no model. Widen the words if sellers report numbers it misses.
const INVOICE_IN_TEXT = /(?:factura|boleta|pedido|orden|compra|folio|ticket|n[°º]|nro\.?|n[uú]mero)[^\d$]{0,24}(?<![\d.,])(\d{3,9})(?![\d]|[.,]\d)/giu;

/** The last invoice-like number in the customer's messages (newest first), or null. */
export function invoiceInText(textsNewestFirst: readonly string[]): string | null {
  for (const text of textsNewestFirst) {
    const last = [...text.matchAll(INVOICE_IN_TEXT)].at(-1)?.[1];
    if (last) return last;
  }
  return null;
}

export interface CustomerRefLookupOptions {
  readonly url: string;
  readonly token: string;
  readonly keyOf: (taskId: string) => Promise<TaskChannelKey>;
  /** The customer's messages of the task, newest first. Absent: only a seller's number is used. */
  readonly textsOf?: (taskId: string) => Promise<readonly string[]>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface CustomerAsk {
  /** typed by the seller; wins over a number found in the conversation */
  readonly invoice?: string;
  readonly source?: InvoiceSource;
}

export type CustomerRefLookup = (taskId: string, ask?: CustomerAsk) => Promise<TaskCustomer>;

export function createCustomerRefLookup(options: CustomerRefLookupOptions): CustomerRefLookup {
  const doFetch = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');
  const resolve = async (query: string): Promise<unknown> => {
    const response = await doFetch(`${base}/v1/unified-customers/resolve?${query}`, {
      headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 3000),
    });
    if (!response.ok) throw new Error('cp_refused');
    return response.json();
  };

  async function byChannel(key: TaskChannelKey): Promise<TaskCustomerRef> {
    const ask = key.channel === 'whatsapp' && key.phone ? { kind: 'phone', value: key.phone, matchedBy: 'whatsapp' as const }
      : key.email ? { kind: 'email', value: key.email, matchedBy: 'email' as const } : null;
    if (!ask) return { status: 'no_key' };
    try {
      const body = resolved.safeParse(await resolve(`${ask.kind}=${encodeURIComponent(ask.value)}`));
      if (!body.success) return { status: 'unavailable' };
      if (body.data.status !== 'found') return { status: body.data.status, matchedBy: ask.matchedBy };
      return body.data.customerRef ? { status: 'found', customerRef: body.data.customerRef, matchedBy: ask.matchedBy } : { status: 'unavailable' };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async function byInvoice(number: string, from: 'seller' | 'conversation', source: InvoiceSource | undefined): Promise<TaskInvoiceMatch> {
    try {
      const body = invoiceResolved.safeParse(await resolve(`invoice=${encodeURIComponent(number)}${source ? `&source=${source}` : ''}`));
      if (!body.success) return { number, from, status: 'unavailable' };
      const { status, customerRef, source: matched, reason } = body.data;
      if (status === 'found') return customerRef && matched ? { number, from, status, customerRef, source: matched } : { number, from, status: 'unavailable' };
      if (status === 'ambiguous') return reason ? { number, from, status, reason } : { number, from, status };
      return { number, from, status };
    } catch {
      return { number, from, status: 'unavailable' };
    }
  }

  return async (taskId, ask = {}) => {
    const key = await options.keyOf(taskId);
    const fromConversation = ask.invoice === undefined && options.textsOf ? invoiceInText(await options.textsOf(taskId)) : null;
    const number = ask.invoice ?? fromConversation;
    const [channel, invoice] = await Promise.all([
      byChannel(key),
      number === null ? undefined : byInvoice(number, ask.invoice === undefined ? 'conversation' : 'seller', ask.source),
    ]);
    return invoice ? { ...channel, invoice } : channel;
  };
}

export interface ProfileOfOptions {
  readonly url: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
  /** The whole lookup, inside the console's 5-second read. */
  readonly budgetMs?: number;
  readonly concurrency?: number;
  readonly maxKeys?: number;
}

/**
 * (ADR-053, owner 2026-12-11) The same person across channels by Customer Profile, for the counts of
 * GET /v1/contacts/channels: each contact's own key (the WhatsApp number, or the email a web visitor left) is resolved
 * to CP's opaque ref, one call per distinct key, a few at a time, within a time budget. Keys go to CP only and refs stay
 * in R4. A key CP did not answer in time is counted without a ref, and the status says so.
 */
export function createProfileOf(options: ProfileOfOptions): ProfileOf {
  const doFetch = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');
  const { budgetMs = 3000, concurrency = 8, maxKeys = 500 } = options;
  const keyOf = (c: SeenContact) =>
    c.channel === 'whatsapp' && c.recipientRef ? `phone=${encodeURIComponent(c.recipientRef)}` : c.noticeAddress ? `email=${encodeURIComponent(c.noticeAddress)}` : null;
  return async (contacts) => {
    const keys = [...new Set(contacts.map(keyOf).filter((k): k is string => k !== null))];
    // ponytail: one CP call per key on every read (CP answers from memory); cache refs per key if CP load shows up.
    const asked = keys.slice(0, maxKeys);
    const answered = new Map<string, string | null>();
    const deadline = AbortSignal.timeout(budgetMs);
    let next = 0;
    const worker = async () => {
      while (next < asked.length && !deadline.aborted) {
        const key = asked[next++]!;
        try {
          const response = await doFetch(`${base}/v1/unified-customers/resolve?${key}`, { headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' }, signal: deadline });
          const body = response.ok ? resolved.safeParse(await response.json()) : null;
          if (body?.success && (body.data.status !== 'found' || body.data.customerRef)) answered.set(key, body.data.status === 'found' ? body.data.customerRef! : null);
        } catch {
          // not answered: counted without a ref
        }
      }
    };
    // The budget ends the wait even for a call that ignores the abort.
    await Promise.race([Promise.all(Array.from({ length: Math.min(concurrency, asked.length) }, worker)), new Promise((done) => deadline.addEventListener('abort', done))]);
    const status = answered.size === keys.length ? 'ok' : answered.size === 0 ? 'unavailable' : 'partial';
    return { refs: contacts.map((c) => answered.get(keyOf(c) ?? '') ?? null), status };
  };
}
