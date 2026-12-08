import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { CATALOG_KEY_PATTERN } from '@r4-adapters/domains';
import type { CustomerHistory } from '@r4-adapters/customer-history-http';
import type { CapabilityRegistration } from '@r4/capability-runtime';
import { readDefinition } from './common.js';

/**
 * (ADR-083) customer.owned_and_suggested@1: what the customer of THIS conversation already bought from the store, and
 * the compatible complements the store signed for those products. Read-only.
 *
 * No input: the platform takes the phone from the conversation's trusted binding (`ProductionStore.bindingByTask`),
 * and only on the channel whose recipient is a phone the provider verified (deployment wiring names that channel),
 * never from the model, the transcript or the workspace (the customer.get_context@2 precedent). The output is an
 * allowlist: product names, catalog keys and the year-month of the last purchase. Never the customer reference, a
 * phone, a RUT, an email, a person's name, an amount, a score or a campaign. Whatever is not a found history (not
 * found, ambiguous, not configured, a timeout, an error, another channel) is the same `{ history: 'none' }` to the
 * model; what really happened goes only to `onOutcome`, for metrics.
 */
export const OWNED_AND_SUGGESTED_CAPABILITY_ID = 'customer.owned_and_suggested';
export const OWNED_AND_SUGGESTED_SCOPE = 'customer.owned_and_suggested.read';
/** The profile domain of this read (a Sales domain, not a Core one); the profile's `customer` domain stays as it is. */
export const CUSTOMER_HISTORY_DOMAIN = 'customer-history';
export const CUSTOMER_HISTORY_CONTRACT_REF = 'ADR-083 (Customer Profile owned products by the verified phone, then the opportunity engine by customer reference; read-only)';
export const OWNED_AND_SUGGESTED_MAX_SUGGESTIONS = 5;

const productKey = z.string().regex(CATALOG_KEY_PATTERN);
const name = z.string().min(1).max(120);
export const ownedAndSuggestedInput = z.strictObject({});
export const ownedAndSuggestedOutput = z.union([
  z.strictObject({ history: z.literal('none') }),
  z.strictObject({
    history: z.literal('found'),
    owned: z.array(z.strictObject({ productKey: productKey.nullable(), name, lastPurchasedOn: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) })).max(40),
    suggestions: z.array(z.strictObject({ productKey, name, why: z.string().min(1).max(260) })).max(OWNED_AND_SUGGESTED_MAX_SUGGESTIONS),
  }),
]);
export type OwnedAndSuggestedOutput = z.infer<typeof ownedAndSuggestedOutput>;

/** What happened, for metrics: counts and codes only, never a phone, a reference or a product. */
export interface OwnedAndSuggestedOutcome {
  readonly outcome: 'found' | 'not_found' | 'ambiguous' | 'unavailable';
  /** Why it is unavailable, or why a found history carries no suggestions; null otherwise. */
  readonly reason: string | null;
  readonly owned: number;
  readonly suggestions: number;
  readonly durationMs: number;
}

export interface OwnedAndSuggestedDeps {
  /** The trusted conversation binding of the task (ProductionStore). */
  readonly bindings: { bindingByTask(taskId: string): Promise<{ readonly channel: string; readonly recipientRef: string; readonly status: string } | null> };
  /** The only channel whose recipient is a phone the provider verified; deployment wiring names it. */
  readonly channel: string;
  /** Customer Profile and the opportunity engine (CustomerHistoryHttpClient); null when not configured. */
  readonly history: { ownedAndSuggested(phone: string, options: { readonly signal: AbortSignal }): Promise<CustomerHistory> } | null;
  readonly onOutcome?: (event: OwnedAndSuggestedOutcome) => void;
}

const NONE = { history: 'none' } as const;

export function ownedAndSuggestedCapability(deps: OwnedAndSuggestedDeps): CapabilityRegistration<z.infer<typeof ownedAndSuggestedInput>, OwnedAndSuggestedOutput> {
  return {
    definition: readDefinition({
      capabilityId: OWNED_AND_SUGGESTED_CAPABILITY_ID,
      description:
        'Tells what the customer of this conversation already bought from the store (owned: product name, catalog key and the year-month of the last purchase) and the compatible complements the store signed for those products (suggestions: catalog key, name and why, best first, at most 5). Takes no arguments: the platform knows the conversation. history=none means there is nothing to use: continue normally and never tell the customer that a lookup failed or that they were not found. A suggestion is not an offer and carries no price or stock: read it with catalog.get_product_context before offering it. owned is only for choosing that complement: never list it to the customer, not even when they ask what they bought (you may name the one product a recommendation is for). The result never carries amounts or personal data: never state any.',
      owner: 'customer',
      requiredScopes: [OWNED_AND_SUGGESTED_SCOPE],
      freshnessTtlMs: 60 * 60_000,
      timeoutMs: 8_000,
    }),
    input: ownedAndSuggestedInput,
    output: ownedAndSuggestedOutput,
    handler: async (_input, context) => {
      const started = performance.now();
      const report = (outcome: OwnedAndSuggestedOutcome['outcome'], reason: string | null, owned = 0, suggestions = 0) => {
        try {
          deps.onOutcome?.({ outcome, reason, owned, suggestions, durationMs: Math.round(performance.now() - started) });
        } catch {
          // Metrics never change an outcome.
        }
      };
      const none = (outcome: OwnedAndSuggestedOutcome['outcome'], reason: string | null) => {
        report(outcome, reason);
        return NONE;
      };
      const binding = await deps.bindings.bindingByTask(context.execution.taskId);
      // A Chilean number as the channel gives it (56 and 9 digits); anything else is not a key of a customer.
      const phone = binding?.status === 'open' && binding.channel === deps.channel && /^56\d{9}$/.test(binding.recipientRef) ? `+${binding.recipientRef}` : null;
      if (phone === null) return none('unavailable', 'no_verified_phone');
      if (!deps.history) return none('unavailable', 'not_configured');
      let result: CustomerHistory;
      try {
        result = await deps.history.ownedAndSuggested(phone, { signal: context.signal });
      } catch {
        return none('unavailable', 'error');
      }
      if (result.status !== 'found') return none(result.status, result.status === 'unavailable' ? result.reason : null);
      const owned = result.owned.slice(0, 40).map((p) => ({ productKey: p.productKey, name: p.name, lastPurchasedOn: p.lastPurchasedOn }));
      const seen = new Set<string>();
      const suggestions = result.suggestions
        .filter((s) => !seen.has(s.productKey) && seen.add(s.productKey))
        .slice(0, OWNED_AND_SUGGESTED_MAX_SUGGESTIONS)
        .map((s) => ({ productKey: s.productKey, name: s.name, why: `${s.relationLabel} para tu ${s.anchorName}` }));
      report('found', result.suggestionsFailure, owned.length, suggestions.length);
      // A customer on file with nothing owned (everything returned) has no history to use.
      return owned.length === 0 ? NONE : { history: 'found' as const, owned, suggestions };
    },
  };
}
