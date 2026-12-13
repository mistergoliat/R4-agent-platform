import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { CapabilityRegistration } from '@r4/capability-runtime';
import type { ProductionStore } from '@r4/live-ops';
import { readDefinition } from './common.js';

/**
 * (ADR-084 D3/D4) customer.store_orders@1: the recent store orders of the account the visitor is signed in with on the
 * store, in this very web conversation. Read-only.
 *
 * No identity input: the account comes from the conversation's own channel binding, where the web channel recorded the
 * store's signed session proof (ADR-084 D2), never from the model, the transcript or the browser. `confirmed: false`
 * returns only the masked account email, for the agent to confirm the account with the customer; `confirmed: true`
 * reads the orders from Customer Profile. Whatever is not a usable session or a valid answer (not signed in, expired,
 * another store, not open, another channel, Customer Profile down, slow or malformed) is the same `{ session: 'none' }`
 * to the model; what really happened goes only to `onOutcome`, for metrics. The output is an allowlist: reference,
 * purchase date, product names, the current state and the delivery method. Never an amount, an address, an email, a
 * name, a phone or a RUT. An order sent by an external carrier has no state (null): the store records nothing after
 * the handover, so its last state would read as "on its way" forever (owner, 2026-12-11).
 */
export const STORE_ORDERS_CAPABILITY_ID = 'customer.store_orders';
export const STORE_ORDERS_SCOPE = 'customer.store_orders.read';
/** The profile domain of this read (a Sales domain, not a Core one); the profile's `customer` domain stays as it is. */
export const STORE_ORDERS_DOMAIN = 'store-orders';
export const STORE_ORDERS_CONTRACT_REF = 'ADR-084 (Customer Profile GET /v1/customers/:customerId/store-orders, scope customer.store_orders.read; read-only)';
export const STORE_ORDER_STATE_KINDS = ['payment_pending', 'paid', 'preparing', 'handed_to_carrier', 'in_transit', 'out_for_delivery', 'delivered', 'ready_for_pickup', 'picked_up', 'cancelled', 'refunded', 'other'] as const;
/** Customer Profile's own delivery-method values; any other value it may send reads as `unknown`. */
export const STORE_ORDER_DELIVERY_METHODS = ['direct_dispatch', 'external_carrier', 'store_pickup', 'warehouse_pickup', 'event_pickup', 'unknown'] as const;
export const STORE_ORDERS_TIMEOUT_DEFAULT_MS = 1_500;

const STORE_ACCOUNT = /^[1-9][0-9]{0,9}$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** Hard bound of an answer, in characters: five orders of ten names are far below it. */
const MAX_RESPONSE_CHARS = 64 * 1024;

/** One line of display text from the store (a product or state name): no control characters, spaces collapsed. */
const line = (max: number) => z.string().max(max).transform((s) => s.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim());
const storeOrder = z.strictObject({
  reference: z.string().regex(/^[A-Za-z0-9-]{1,32}$/),
  purchasedAt: z.string().regex(DATE),
  products: z.array(line(200).pipe(z.string().min(1))).max(10),
  // The store may have no name for a state: "" is kept as is.
  state: z.strictObject({ name: line(120), at: z.string().regex(DATE), kind: z.enum(STORE_ORDER_STATE_KINDS) }),
  deliveryMethod: z.enum(STORE_ORDER_DELIVERY_METHODS).catch('unknown'),
});
/** Customer Profile's answer, parsed strictly: an unknown field, a sixth order or an eleventh product is an invalid answer. */
export const storeOrdersResponse = z.strictObject({ orders: z.array(storeOrder).max(5) });

/** One order as the model receives it: exactly these fields (plain, so the runtime can publish it as JSON Schema). */
const modelOrder = z.strictObject({
  reference: z.string(),
  purchasedAt: z.string(),
  products: z.array(z.string()).max(10),
  state: z.strictObject({ name: z.string(), at: z.string(), kind: z.enum(STORE_ORDER_STATE_KINDS) }).nullable(),
  deliveryMethod: z.enum(STORE_ORDER_DELIVERY_METHODS),
});
export type StoreOrder = z.infer<typeof modelOrder>;

export const storeOrdersInput = z.strictObject({ confirmed: z.boolean() });
export type StoreOrdersInput = z.infer<typeof storeOrdersInput>;
export const storeOrdersOutput = z.union([
  z.strictObject({ session: z.literal('none') }),
  z.strictObject({ session: z.literal('active'), account: z.string() }),
  z.strictObject({ session: z.literal('active'), account: z.string(), orders: z.array(modelOrder).max(5) }),
]);
export type StoreOrdersOutput = z.infer<typeof storeOrdersOutput>;

// ---------------------------------------------------------------------------------------------------------------------
// The Customer Profile client (transport only).
// ---------------------------------------------------------------------------------------------------------------------

export interface StoreOrdersConfig {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly timeoutMs: number;
  /** The one account issuer whose orders Customer Profile serves: `store:<R4_WEB_STORE_SESSION_SHOP>`. */
  readonly issuer: string;
}

/**
 * Configuration (all required once a profile grants customer.store_orders; a malformed value is an error, never a
 * fallback):
 *   R4_CUSTOMER_PROFILE_BASE_URL         the Customer Profile service (https; http only on loopback)
 *   R4_CUSTOMER_PROFILE_BEARER_TOKEN     R4's token there, with customer.store_orders.read (secret: never printed)
 *   R4_CUSTOMER_STORE_ORDERS_TIMEOUT_MS  optional, 200–2500 ms (default 1500)
 *   R4_WEB_STORE_SESSION_SHOP            the store whose orders Customer Profile serves: only its accounts are read
 * A non-loopback URL also needs R4_PROD_ALLOW_NETWORK=true.
 */
export function loadStoreOrdersConfig(env: Readonly<Record<string, string | undefined>>, options: { readonly allowNetwork: boolean }): StoreOrdersConfig {
  const refuse = (reason: string) => new Error(`refusing customer.store_orders: ${reason}`);
  const rawUrl = env.R4_CUSTOMER_PROFILE_BASE_URL?.trim() ?? '';
  const bearerToken = env.R4_CUSTOMER_PROFILE_BEARER_TOKEN?.trim() ?? '';
  const shop = env.R4_WEB_STORE_SESSION_SHOP?.trim() ?? '';
  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    throw refuse('R4_CUSTOMER_PROFILE_BASE_URL is missing or not a URL');
  }
  if (base.search || base.hash || base.username || base.password) throw refuse('R4_CUSTOMER_PROFILE_BASE_URL must not carry credentials, a query or a fragment');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) throw refuse('R4_CUSTOMER_PROFILE_BASE_URL must be https (http only on loopback)');
  if (!loopback && !options.allowNetwork) throw refuse('a non-loopback R4_CUSTOMER_PROFILE_BASE_URL requires R4_PROD_ALLOW_NETWORK=true');
  if (!/^[\x21-\x7e]{32,512}$/.test(bearerToken)) throw refuse('R4_CUSTOMER_PROFILE_BEARER_TOKEN is missing or not a plausible token (32–512 printable characters)');
  const rawTimeout = env.R4_CUSTOMER_STORE_ORDERS_TIMEOUT_MS?.trim();
  const timeoutMs = !rawTimeout ? STORE_ORDERS_TIMEOUT_DEFAULT_MS : /^\d{1,5}$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
  if (!(timeoutMs >= 200 && timeoutMs <= 2_500)) throw refuse('R4_CUSTOMER_STORE_ORDERS_TIMEOUT_MS must be an integer between 200 and 2500');
  if (!/^[a-z][a-z0-9.-]{0,63}$/.test(shop)) throw refuse('R4_WEB_STORE_SESSION_SHOP must name the store (a slug)');
  return Object.freeze({ baseUrl: base.toString().replace(/\/+$/, ''), bearerToken, timeoutMs, issuer: `store:${shop}` });
}

/** Why there are no orders to show: a code for metrics, never personal data. */
export class StoreOrdersUnavailable extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The subset of `fetch` the client uses (injected). `redirect: 'manual'`: a 3xx is never followed. */
export type StoreOrdersFetch = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'manual' }) => Promise<{ status: number; text(): Promise<string> }>;

export class StoreOrdersHttpClient {
  readonly bindingKind = 'http' as const;
  readonly issuer: string;
  readonly #config: StoreOrdersConfig;
  readonly #fetch: StoreOrdersFetch;

  constructor(options: { readonly config: StoreOrdersConfig; readonly fetch: StoreOrdersFetch }) {
    this.#config = options.config;
    this.#fetch = options.fetch;
    this.issuer = options.config.issuer;
  }

  /** The store customer's recent orders, as Customer Profile answers them. Throws StoreOrdersUnavailable on any failure. */
  async recentOrders(customerId: string, signal?: AbortSignal): Promise<StoreOrder[]> {
    if (!STORE_ACCOUNT.test(customerId)) throw new StoreOrdersUnavailable('invalid_account');
    const deadline = AbortSignal.timeout(this.#config.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let raw: string;
    try {
      const response = await this.#fetch(`${this.#config.baseUrl}/v1/customers/${customerId}/store-orders`, {
        method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${this.#config.bearerToken}` }, signal: combined, redirect: 'manual',
      });
      if (response.status !== 200) throw new StoreOrdersUnavailable(`http_${response.status}`);
      raw = await response.text();
    } catch (error) {
      if (error instanceof StoreOrdersUnavailable) throw error;
      throw new StoreOrdersUnavailable(combined.aborted ? 'timeout' : 'unreachable');
    }
    if (raw.length > MAX_RESPONSE_CHARS) throw new StoreOrdersUnavailable('invalid_response');
    try {
      return storeOrdersResponse.parse(JSON.parse(raw)).orders;
    } catch {
      throw new StoreOrdersUnavailable('invalid_response');
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The capability.
// ---------------------------------------------------------------------------------------------------------------------

/** What happened, for metrics: a code and a count, never an account, a hint or an order. */
export interface StoreOrdersOutcome {
  readonly outcome: 'none' | 'account' | 'orders';
  readonly reason: string | null;
  readonly orders: number;
  readonly durationMs: number;
}

export interface StoreOrdersDeps {
  /** The trusted conversation binding of the task and its thread (ProductionStore). */
  readonly bindings: Pick<ProductionStore, 'verifiedAccountByTask' | 'thread'>;
  /** The only channel whose binding carries a store session (the web chat); deployment wiring names it. */
  readonly channel: string;
  /** Customer Profile (StoreOrdersHttpClient): the issuer it serves and the orders of one of its accounts. */
  readonly orders: { readonly issuer: string; recentOrders(customerId: string, signal?: AbortSignal): Promise<readonly StoreOrder[]> };
  readonly now?: () => number;
  readonly onOutcome?: (event: StoreOrdersOutcome) => void;
}

const NONE = { session: 'none' } as const;

/** Asterisks and backslashes dropped: the masked email reads the same in bold or escaped markdown. */
const bare = (text: string) => text.replace(/[*\\]/g, '');

/**
 * (ADR-084 D3) The customer was asked: the agent's last reply showed them this account's masked email and they wrote
 * after it. The platform cannot read their answer as a yes, but it never lets the orders be read before the question.
 */
async function askedAndAnswered(store: StoreOrdersDeps['bindings'], taskId: string, hint: string): Promise<boolean> {
  const thread = await store.thread(taskId);
  const last = thread.findLastIndex((e) => e.kind === 'agent');
  return last >= 0 && bare(thread[last]?.text ?? '').includes(bare(hint)) && thread.slice(last + 1).some((e) => e.kind === 'contact');
}

export function storeOrdersCapability(deps: StoreOrdersDeps): CapabilityRegistration<StoreOrdersInput, StoreOrdersOutput> {
  const now = deps.now ?? Date.now;
  return {
    definition: readDefinition({
      capabilityId: STORE_ORDERS_CAPABILITY_ID,
      description:
        'Reads the orders of the store account the customer is signed in with on the store, in this chat. Use it only when the customer asks about an order of their own (where it is, whether it left, why it has not arrived); never to offer or sell. It takes no identity: the platform knows the session. First call it with confirmed=false: session=active returns account, the masked email of that store account (for example an***@example.com); ask the customer whether to look up the orders of that account, writing that masked email exactly as returned, with the options Sí and No. Only after they say yes, call it with confirmed=true; if it still returns only account, they were not asked yet: ask them first. With confirmed=true, orders lists up to 5 orders of the last 120 days, newest first, each with its reference, purchase date, product names, the delivery method and the last state the store recorded (name, date and kind). That state is the last record, not live tracking: say it with its date. An order sent by an external carrier has state null: say it travels with an external carrier and never explain what the store records or does not, nor guess where it is. Compare its purchase date with the lead time of its shipping mode: within it, give the lead time; past it and not received, pass it on as a complaint in that same reply (you know the order: ask only for the email); never say an order arrived unless its kind is delivered or picked_up, and never say that it did not arrive. session=none means there is no session to use: continue exactly as without this tool, and never mention a session, an account or that you cannot look the order up. The result never carries amounts, addresses or personal data: never state any.',
      owner: 'customer',
      requiredScopes: [STORE_ORDERS_SCOPE],
      freshnessTtlMs: 10 * 60_000,
      timeoutMs: 5_000,
    }),
    input: storeOrdersInput,
    output: storeOrdersOutput,
    handler: async (input, context) => {
      const started = performance.now();
      const report = (outcome: StoreOrdersOutcome['outcome'], reason: string | null, orders = 0) => {
        try {
          deps.onOutcome?.({ outcome, reason, orders, durationMs: Math.round(performance.now() - started) });
        } catch {
          // Metrics never change an outcome.
        }
      };
      const none = (reason: string) => (report('none', reason), NONE);
      const binding = await deps.bindings.verifiedAccountByTask(context.execution.taskId);
      if (!binding || binding.status !== 'open') return none('not_open');
      if (binding.channel !== deps.channel) return none('other_channel');
      const account = binding.account;
      if (!account) return none('no_session');
      if (Date.parse(account.until) <= now()) return none('expired');
      if (account.issuer !== deps.orders.issuer) return none('other_issuer');
      if (!input.confirmed || !(await askedAndAnswered(deps.bindings, context.execution.taskId, account.hint))) {
        report('account', input.confirmed ? 'not_asked' : null);
        return { session: 'active' as const, account: account.hint };
      }
      let orders: readonly StoreOrder[];
      try {
        orders = await deps.orders.recentOrders(account.ref, context.signal);
      } catch (error) {
        return none(error instanceof StoreOrdersUnavailable ? error.code : 'error');
      }
      // Rebuilt field by field: nothing the owner adds ever reaches the model.
      const allowed = orders.slice(0, 5).map((o) => ({
        reference: o.reference, purchasedAt: o.purchasedAt, products: o.products.slice(0, 10), state: o.state && o.deliveryMethod !== 'external_carrier' ? { name: o.state.name, at: o.state.at, kind: o.state.kind } : null, deliveryMethod: o.deliveryMethod,
      }));
      report('orders', null, allowed.length);
      return { session: 'active' as const, account: account.hint, orders: allowed };
    },
  };
}
