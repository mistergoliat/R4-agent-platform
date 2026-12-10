import { z } from 'zod';

/**
 * (Ventas customer record) Who the customer of a conversation is, by Customer Profile (CP). R4 asks CP with the
 * conversation's own channel key (the WhatsApp number, or the email a web visitor left for reply notices) and gives back
 * only CP's opaque customer reference: never the key. CP's answer is external input and is validated.
 */
export type TaskCustomerRef =
  | { readonly status: 'found'; readonly customerRef: string; readonly matchedBy: 'whatsapp' | 'email' }
  | { readonly status: 'not_found' | 'ambiguous'; readonly matchedBy: 'whatsapp' | 'email' }
  /** No usable key: a web visitor who left no email, another channel, or a number already redacted by retention. */
  | { readonly status: 'no_key' }
  /** CP did not answer, or answered something unexpected. */
  | { readonly status: 'unavailable' };

/** The task's conversation key, read by the API's store; null when there is none. */
export interface TaskChannelKey {
  readonly channel: string;
  /** The WhatsApp number; null once redacted. */
  readonly phone: string | null;
  /** The email a web visitor left for reply notices. */
  readonly email: string | null;
}

const resolved = z.object({
  status: z.enum(['found', 'not_found', 'ambiguous']),
  customerRef: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
});

export interface CustomerRefLookupOptions {
  readonly url: string;
  readonly token: string;
  readonly keyOf: (taskId: string) => Promise<TaskChannelKey>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export type CustomerRefLookup = (taskId: string) => Promise<TaskCustomerRef>;

export function createCustomerRefLookup(options: CustomerRefLookupOptions): CustomerRefLookup {
  const doFetch = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');
  return async (taskId) => {
    const key = await options.keyOf(taskId);
    const ask = key.channel === 'whatsapp' && key.phone ? { kind: 'phone', value: key.phone, matchedBy: 'whatsapp' as const }
      : key.email ? { kind: 'email', value: key.email, matchedBy: 'email' as const } : null;
    if (!ask) return { status: 'no_key' };
    try {
      const response = await doFetch(`${base}/v1/unified-customers/resolve?${ask.kind}=${encodeURIComponent(ask.value)}`, {
        headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(options.timeoutMs ?? 3000),
      });
      if (!response.ok) return { status: 'unavailable' };
      const body = resolved.safeParse(await response.json());
      if (!body.success) return { status: 'unavailable' };
      if (body.data.status !== 'found') return { status: body.data.status, matchedBy: ask.matchedBy };
      return body.data.customerRef ? { status: 'found', customerRef: body.data.customerRef, matchedBy: ask.matchedBy } : { status: 'unavailable' };
    } catch {
      return { status: 'unavailable' };
    }
  };
}
