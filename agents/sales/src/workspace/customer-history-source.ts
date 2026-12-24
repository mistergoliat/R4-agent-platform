import type { CustomerHistory } from '@r4-adapters/customer-history-http';
import { DATA_USE_ITEM_PREFIX, type ContextContributionInput, type JsonValue } from '@r4/contracts';
import type { ContextSource, ContextSourceRequest } from '@r4/context-compiler';
import { decideDataUse, type DataUseStore } from '@r4/live-ops';
import { SALES_TASK_TYPE } from '../ids.js';

export const CUSTOMER_HISTORY_SOURCE_ID = 'sales.customer_history';
/** How long one read serves the turns of a conversation. A failed one is retried sooner. */
export const CUSTOMER_HISTORY_TTL_MS = 10 * 60_000;
const RETRY_MS = 60_000;

export const CUSTOMER_HISTORY_ABOUT =
  'What this customer bought before in the online store, shown because they allowed it for this conversation. Use it only when it helps the need they have now: to choose what to recommend and to say why in one short phrase (you may name the one purchase the recommendation is for). ' +
  'A purchase does not prove that they still have it: ask when it matters, and what the customer says now always wins. Never list their purchases, and never state amounts, dates, personal data or how often they buy. ' +
  'suggestions are products other customers bought together with that purchase: not offers, so read price and stock before offering one. fit=unknown: they have to fit together and nobody checked; never say that they do, ask for the measure or offer to confirm it. fit=not_needed: nothing to check, and nothing to claim either.';

/** What happened, for metrics: a code and counts, never an account or a product. */
export interface CustomerHistoryOutcome {
  readonly outcome: 'shown' | 'refused' | 'nothing';
  /** A `DataUseRefusal`, `not_found`, `ambiguous`, `no_purchases` or the failure of the service that did not answer. */
  readonly reason: string | null;
  readonly purchases: number;
  readonly suggestions: number;
}

export interface CustomerHistorySourceOptions {
  readonly permissions: Pick<DataUseStore, 'factsByTask'>;
  readonly history: { ofStoreAccount(storeAccountId: string, conversationRef: string): Promise<CustomerHistory> };
  /** The store whose accounts Customer Profile knows: `store:<shop>`. */
  readonly issuer: string;
  /** The notice in force: a permission given under another one does not count. */
  readonly noticeVersion: string;
  readonly onOutcome?: (event: CustomerHistoryOutcome) => void;
}

/**
 * (ADR-091) The customer's purchases as context of the turn, only while the permission they gave in this conversation
 * holds. The platform decides on every compilation, before reading and again after it; the model never asks for it, never
 * sees whether it was refused or why, and nothing it saw is kept: the stored context drops the content.
 */
export class CustomerHistoryContextSource implements ContextSource {
  readonly id = CUSTOMER_HISTORY_SOURCE_ID;
  readonly #o: CustomerHistorySourceOptions;
  /** By permission: another permission, or none, never finds it. ponytail: per process; a revoked entry waits for the next read of any conversation to be dropped (at most the TTL), never to be used. */
  readonly #cache = new Map<string, { readonly at: number; readonly history: CustomerHistory }>();

  constructor(options: CustomerHistorySourceOptions) {
    this.#o = options;
  }

  async load(request: ContextSourceRequest): Promise<readonly ContextContributionInput[]> {
    const { task } = request.execution;
    if (task.taskType !== SALES_TASK_TYPE) return [];
    const now = request.now.getTime();
    for (const [key, entry] of this.#cache) if (now - entry.at >= (entry.history.status === 'unavailable' ? RETRY_MS : CUSTOMER_HISTORY_TTL_MS)) this.#cache.delete(key);
    const facts = () => this.#o.permissions.factsByTask(task.taskId, 'conversation_personalization');
    const decide = async () => decideDataUse(await facts(), request.now, this.#o.noticeVersion);
    const known = await facts();
    const before = decideDataUse(known, request.now, this.#o.noticeVersion);
    if (!known || !before.allowed) return this.#none('refused', before.allowed ? 'no_conversation' : before.reason);
    // The account number only means something to the store that issued it.
    if (before.account.issuer !== this.#o.issuer) return this.#none('refused', 'no_identity');
    let entry = this.#cache.get(before.permissionId);
    if (!entry) {
      entry = { at: now, history: await this.#o.history.ofStoreAccount(before.account.ref, known.conversationRef) };
      const after = await decide(); // turned off while it was read
      if (!after.allowed || after.permissionId !== before.permissionId) return this.#none('refused', after.allowed ? 'revoked' : after.reason);
      this.#cache.set(before.permissionId, entry);
    }
    const h = entry.history;
    if (h.status !== 'found') return this.#none('nothing', h.status === 'unavailable' ? h.reason : h.status);
    if (h.purchases.length === 0) return this.#none('nothing', 'no_purchases');
    this.#report({ outcome: 'shown', reason: null, purchases: h.purchases.length, suggestions: h.suggestions.length });
    const readAt = new Date(entry.at).toISOString();
    return [{
      itemId: `${DATA_USE_ITEM_PREFIX}${before.permissionId}`,
      kind: 'observation', authority: 'OBSERVED', temporality: 'point_in_time', sensitivity: 'SENSITIVE',
      content: { event: 'customer.purchases', about: CUSTOMER_HISTORY_ABOUT, purchases: h.purchases, suggestions: h.suggestions } as unknown as JsonValue,
      provenance: { recordType: 'data_use_permission', recordId: before.permissionId, producedBy: CUSTOMER_HISTORY_SOURCE_ID },
      createdAt: readAt, observedAt: readAt, taskId: task.taskId,
    }];
  }

  #none(outcome: 'refused' | 'nothing', reason: string): [] {
    this.#report({ outcome, reason, purchases: 0, suggestions: 0 });
    return [];
  }

  #report(event: CustomerHistoryOutcome): void {
    try {
      this.#o.onOutcome?.(event);
    } catch {
      // Metrics never change an outcome.
    }
  }
}
