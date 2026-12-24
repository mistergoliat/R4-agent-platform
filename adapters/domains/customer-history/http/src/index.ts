import { createHash } from 'node:crypto';
import { CATALOG_KEY_PATTERN } from '@r4-adapters/domains';

/**
 * (ADR-091, over ADR-083) What a signed-in customer bought before and what goes with it, for a conversation whose contact
 * allowed it. The caller decides the permission first: this module only reads.
 *
 *   1. Customer Profile    POST /v1/capabilities/customer/owned-products        { storeAccountId } → that account's own purchases + a customer reference
 *   2. opportunity engine  POST /internal/v1/intelligence/customers/{ref}/conversation             { session } → suggestions and the customer's corrections
 *
 * Transport only, outside R4 Core. The customer reference is personal data: it lives between the two calls and is never
 * returned, logged or stored. Every answer is rebuilt by allowlist (names, catalog keys, year-month, reviewed or not):
 * amounts, scores, segments and unknown fields never leave this module. Both answers or nothing: without the corrections
 * the purchases could repeat what the customer already denied. An owner's failure is never thrown: it is a typed outcome.
 *
 * Configuration (all or none; a malformed value is an error, never a silent fallback):
 *   R4_CUSTOMER_PROFILE_BASE_URL     R4_CUSTOMER_PROFILE_BEARER_TOKEN
 *   R4_OPPORTUNITY_ENGINE_BASE_URL   R4_OPPORTUNITY_ENGINE_BEARER_TOKEN   (its `sales` role)
 */
export interface CustomerHistoryEndpoint {
  readonly baseUrl: string;
  readonly bearerToken: string;
}
export interface CustomerHistoryConfig {
  readonly profile: CustomerHistoryEndpoint;
  readonly engine: CustomerHistoryEndpoint;
}

export const CUSTOMER_HISTORY_TIMEOUT_MS = 2_500;
export const OWNED_PRODUCTS_ROUTE = '/v1/capabilities/customer/owned-products';
export const MAX_SUGGESTIONS = 5;
const MAX_PURCHASES = 40;
/** Hard bound of an answer, in characters (40 purchases or 8 suggestions are far below it). */
const MAX_RESPONSE_CHARS = 64 * 1024;
/** Only the shape of the opaque reference is checked before it becomes a URL segment. */
const CUSTOMER_REF = /^[a-z]{2,8}:[A-Za-z0-9._-]{1,40}$/;
const YEAR_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export function loadCustomerHistoryConfig(env: Readonly<Record<string, string | undefined>>, options: { readonly allowNetwork: boolean }): CustomerHistoryConfig {
  return {
    profile: endpoint(env, 'R4_CUSTOMER_PROFILE_BASE_URL', 'R4_CUSTOMER_PROFILE_BEARER_TOKEN', options.allowNetwork),
    engine: endpoint(env, 'R4_OPPORTUNITY_ENGINE_BASE_URL', 'R4_OPPORTUNITY_ENGINE_BEARER_TOKEN', options.allowNetwork),
  };
}

function endpoint(env: Readonly<Record<string, string | undefined>>, urlName: string, tokenName: string, allowNetwork: boolean): CustomerHistoryEndpoint {
  const rawUrl = env[urlName]?.trim();
  const bearerToken = env[tokenName]?.trim();
  if (!rawUrl || !bearerToken) throw new Error(`${urlName} and ${tokenName} are both required to read a customer's purchases`);
  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    throw new Error(`${urlName} is not a URL`);
  }
  if (base.search || base.hash || base.username || base.password) throw new Error(`${urlName} must not carry credentials, a query or a fragment`);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new Error(`${urlName} must be http(s)`);
  const loopback = base.hostname === 'localhost' || base.hostname === '127.0.0.1' || base.hostname === '[::1]';
  if (!loopback && !allowNetwork) throw new Error(`refusing a non-local ${urlName} without R4_PROD_ALLOW_NETWORK=true`);
  if (!loopback && base.protocol !== 'https:') throw new Error(`a non-local ${urlName} must use https`);
  if (!/^[\x21-\x7e]{32,512}$/.test(bearerToken)) throw new Error(`${tokenName} is not a plausible token (32–512 printable characters)`);
  return { baseUrl: base.toString().replace(/\/+$/, ''), bearerToken };
}

/** Bought once: it does not say the customer still has it. */
export interface PurchasedProduct {
  readonly productKey: string;
  readonly name: string;
  /** Year-month of the last purchase (`YYYY-MM`). */
  readonly lastPurchasedOn: string;
}
export interface SuggestedProduct {
  readonly productKey: string;
  readonly name: string;
  /** The purchase it is usually bought together with. */
  readonly boughtWith: string;
  /** `reviewed`: a person checked that they fit; `not_needed`: they do not have to; `unknown`: they do, and nobody checked. */
  readonly fit: 'reviewed' | 'not_needed' | 'unknown';
}
export interface CitedProduct {
  readonly productKey: string;
  readonly variantId: number;
}
export interface SuggestionReference extends CitedProduct {
  readonly suggestionId: string;
}
/** The engine and the store know a conversation only by this. */
export const sessionKeyOf = (conversationRef: string): string => createHash('sha256').update(`cci-session|${conversationRef}`, 'utf8').digest('hex');

export type CustomerHistory =
  | { readonly status: 'found'; readonly purchases: readonly PurchasedProduct[]; readonly suggestions: readonly SuggestedProduct[] }
  | { readonly status: 'not_found' | 'ambiguous' }
  | { readonly status: 'unavailable'; readonly reason: string };

/** The subset of `fetch` the client uses (injected). `redirect: 'manual'`: a 3xx is never followed. */
export type CustomerHistoryFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: 'manual' },
) => Promise<{ status: number; text(): Promise<string> }>;

export class CustomerHistoryHttpClient {
  readonly #config: CustomerHistoryConfig;
  readonly #fetch: CustomerHistoryFetch;

  constructor(options: { readonly config: CustomerHistoryConfig; readonly fetch: CustomerHistoryFetch }) {
    this.#config = options.config;
    this.#fetch = options.fetch;
  }

  /** `storeAccountId`: the account the store proved in this conversation. Never throws for an owner's failure. */
  async ofStoreAccount(storeAccountId: string, conversationRef: string): Promise<CustomerHistory> {
    if (!/^[1-9]\d{0,9}$/.test(storeAccountId)) return { status: 'not_found' };
    const answer = await this.#json(this.#config.profile, 'POST', OWNED_PRODUCTS_ROUTE, JSON.stringify({ storeAccountId: Number(storeAccountId) }));
    if ('failure' in answer) return { status: 'unavailable', reason: `profile_${answer.failure}` };
    const { status, customerRef, owned } = answer.json;
    if (status === 'not_found' || status === 'ambiguous') return { status };
    if (status !== 'found' || typeof customerRef !== 'string' || !CUSTOMER_REF.test(customerRef) || !Array.isArray(owned)) return { status: 'unavailable', reason: 'profile_invalid_response' };
    const read = await this.#json(this.#config.engine, 'POST', `/internal/v1/intelligence/customers/${encodeURIComponent(customerRef)}/conversation`, JSON.stringify({ session: sessionKeyOf(conversationRef) }));
    if ('failure' in read) return { status: 'unavailable', reason: `engine_${read.failure}` };
    if (!Array.isArray(read.json.suggestions) || !Array.isArray(read.json.notOwned)) return { status: 'unavailable', reason: 'engine_invalid_response' };
    const denied = new Set(read.json.notOwned);
    const purchases = owned.slice(0, MAX_PURCHASES).flatMap((raw): PurchasedProduct[] => {
      const p = record(raw);
      const [productKey, name] = [catalogKey(p.productKey), text(p.name)];
      if (productKey === null || name === null || denied.has(productKey) || typeof p.lastPurchasedOn !== 'string' || !YEAR_MONTH.test(p.lastPurchasedOn)) return [];
      return [{ productKey, name, lastPurchasedOn: p.lastPurchasedOn }];
    });
    // Explained only by a purchase of this very account: the engine also knows shop sales this session does not prove.
    const own = new Map(purchases.map((p) => [p.productKey, p.name]));
    const suggestions = read.json.suggestions.flatMap((raw): SuggestedProduct[] => {
      const s = record(raw);
      const [productKey, name, because] = [catalogKey(s.productKey), text(s.name), catalogKey(record(s.because).productKey)];
      const boughtWith = because === null ? undefined : own.get(because);
      return productKey === null || name === null || boughtWith === undefined || own.has(productKey) ? [] : [{ productKey, name, boughtWith, fit: s.fit === 'VERIFIED' ? 'reviewed' : s.fit === 'NOT_NEEDED' ? 'not_needed' : 'unknown' }];
    }).slice(0, MAX_SUGGESTIONS);
    return { status: 'found', purchases, suggestions };
  }

  /**
   * One opaque reference per product of a reply about to be sent, in its order. Everything the store needs to count what
   * came of it; nothing here says who the customer is. Never throws: null when the engine did not answer (the reply goes
   * without references and what follows from it is not measured).
   */
  async references(conversationRef: string, products: readonly CitedProduct[]): Promise<readonly SuggestionReference[] | null> {
    const read = await this.#json(this.#config.engine, 'POST', '/internal/v1/intelligence/suggestions/deliver', JSON.stringify({ session: sessionKeyOf(conversationRef), products }));
    if ('failure' in read || !Array.isArray(read.json.suggestions)) return null;
    return read.json.suggestions.flatMap((raw): SuggestionReference[] => {
      const s = record(raw), productKey = catalogKey(s.productKey);
      return productKey === null || typeof s.variantId !== 'number' || typeof s.suggestionId !== 'string' || !/^[0-9a-f-]{36}$/.test(s.suggestionId) ? [] : [{ productKey, variantId: s.variantId, suggestionId: s.suggestionId }];
    });
  }

  async #json(endpoint: CustomerHistoryEndpoint, method: 'GET' | 'POST', path: string, body?: string): Promise<{ json: Record<string, unknown> } | { failure: string }> {
    const signal = AbortSignal.timeout(CUSTOMER_HISTORY_TIMEOUT_MS);
    let raw: string;
    try {
      const response = await this.#fetch(`${endpoint.baseUrl}${path}`, {
        method, signal, redirect: 'manual',
        headers: { accept: 'application/json', authorization: `Bearer ${endpoint.bearerToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body }),
      });
      if (response.status !== 200) return { failure: `http_${response.status}` };
      raw = await response.text();
      if (raw.length > MAX_RESPONSE_CHARS) return { failure: 'invalid_response' };
      const parsed = JSON.parse(raw) as unknown;
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { json: parsed as Record<string, unknown> } : { failure: 'invalid_response' };
    } catch (error) {
      return { failure: signal.aborted ? 'timeout' : error instanceof SyntaxError ? 'invalid_response' : 'unreachable' };
    }
  }
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
/** A display text: one line, trimmed, at most 120 characters; null when there is none. */
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, 120) : null);
const catalogKey = (value: unknown): string | null => (typeof value === 'string' && CATALOG_KEY_PATTERN.test(value) ? value : null);
