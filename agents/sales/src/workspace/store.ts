import type pg from 'pg';
import type { QuoteV2CreateRequest } from '@r4-adapters/domains';
import type { PurchaseActEvidence } from '../capabilities/purchase-act.js';
import { applyOperations, emptyWorkspace, type Workspace, type WorkspaceApplication, type WorkspaceChange, type WorkspaceState, type WorkspaceUpdateInput, type WorkspaceUpdateV2Input } from './model.js';

/** Who a conversation acts for, as the Sales ingress established it. */
export interface ConversationBinding {
  readonly taskId: string;
  /** Null: anonymous customer (identity unavailable). */
  readonly customerRef: string | null;
  readonly channelRef: string;
  readonly createdAt: string;
}

export type StoredWorkspaceResult =
  /** `state` is the workspace as this command left it: a replay answers with exactly this. */
  | { readonly status: 'applied'; readonly version: number; readonly operations: number; readonly state: WorkspaceState }
  | { readonly status: 'rejected'; readonly version: number; readonly code: string; readonly message: string; readonly operationIndex: number | null };

export interface WorkspaceTransition {
  readonly executionKey: string;
  readonly taskId: string;
  readonly outcome: 'applied' | 'rejected';
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly operations: WorkspaceUpdateInput['operations'];
  readonly changes: readonly WorkspaceChange[];
  readonly result: StoredWorkspaceResult;
  readonly recordedAt: string;
}

/** What the quote capability sent to the Quote owner for one execution key (no prices). */
export interface QuoteRequestRecord {
  readonly executionKey: string;
  readonly taskId: string;
  readonly workspaceVersion: number;
  readonly selection: readonly { readonly productId: string; readonly quantity: number }[];
  readonly delivery: { readonly commune: string; readonly region: string | null };
  readonly requestedAt: string;
}

export interface QuoteReference {
  readonly executionKey: string;
  readonly taskId: string;
  readonly quoteId: string;
  readonly quoteNumber: string;
  readonly basedOnWorkspaceVersion: number;
  readonly recordedAt: string;
}

/** The frozen Quote V2 body R4 sends for one execution key (0007). */
export interface QuoteV2RequestRecord {
  readonly executionKey: string;
  readonly taskId: string;
  readonly workspaceVersion: number;
  readonly request: QuoteV2CreateRequest;
  readonly requestSha256: string;
  readonly recordedAt: string;
}

/** (0010) The frozen create-session body of one checkout.start_purchase execution. The consent token never leaves the pack's tables except to Checkout. */
export interface CheckoutPurchaseRequestRecord {
  readonly executionKey: string;
  readonly taskId: string;
  readonly quoteId: string;
  readonly quoteVersion: number;
  readonly consent: { readonly format: string; readonly token: string };
  readonly recordedAt: string;
}

/** (0012, F2-R02) The customer's purchase act recorded for one checkout.start_purchase execution: ids, times and a hash only. */
export interface PurchaseActRecord extends PurchaseActEvidence {
  readonly executionKey: string;
  readonly taskId: string;
}

/** (0010) A Checkout session of the conversation, with the quote it buys. */
export interface CheckoutSessionRecord {
  readonly executionKey: string;
  readonly sessionId: string;
  readonly quoteId: string;
  readonly quoteVersion: number;
  readonly recordedAt: string;
}

/** A formally issued Quote V2 quote as the owner reported it, with R4's document verification. */
export interface QuoteV2IssuedRecord {
  readonly executionKey: string;
  readonly taskId: string;
  readonly quoteId: string;
  readonly quoteNumber: string;
  readonly issuedAt: string;
  readonly validThroughLocalDate: string;
  readonly validUntilExclusive: string;
  readonly pdfSha256: string;
  readonly byteLength: number;
  readonly documentVerification: 'verified' | 'unavailable' | 'mismatch';
  readonly recordedAt: string;
}

/** (M3) An issued quote of a conversation with what R4 asked for (0007 frozen body; 0008 snapshot lines when autonomous). No prices. */
export interface ConversationQuoteRecord {
  readonly taskId: string;
  readonly quoteId: string;
  readonly quoteNumber: string;
  readonly issuedAt: string;
  readonly validThroughLocalDate: string;
  readonly validUntilExclusive: string;
  readonly request: QuoteV2CreateRequest;
  /** The authorized commercial snapshot's lines (they carry the workspace item key), or null for a non-autonomous issuance. */
  readonly snapshotLines: readonly { readonly itemKey: string; readonly description: string; readonly quantity: number }[] | null;
}

/** (R4-J3E) One autonomous decision of quote.create@3 (0008), as recorded. */
export interface AutonomousQuoteDecisionRecord {
  readonly executionKey: string;
  readonly taskId: string;
  readonly previewId: string;
  readonly outcome: 'authorized' | 'rejected';
  /** `eligible` exactly when authorized; otherwise why the issuance was refused. */
  readonly reasonCode: string;
  readonly snapshot: object | null;
  readonly limits: object;
  readonly measurements: object;
  readonly quoteRequest: object | null;
  readonly decidedAt: string;
}

/** (R4-J3E) What `decideAutonomousQuote` measured under its lock, for the caller's judgement. */
export interface AutonomousQuoteCounters {
  /** Autonomous authorizations already recorded for this conversation task. */
  readonly authorizedInConversation: number;
  /** Autonomous authorizations recorded in this database during the last hour (database clock). */
  readonly authorizedLastHour: number;
  /** The execution key that already authorized this exact snapshot in this conversation, if any. */
  readonly sameSnapshotAuthorizedBy: string | null;
  /** (R4-J3E-B, @4 only) The execution key that already consumed this confirming customer message, if any; null without intent evidence. */
  readonly confirmationUsedBy: string | null;
}

/** (R4-J3E-B) What showed that the customer confirmed the offer (0009): identities, times and hashes only, never the customer's text. */
export interface QuoteIntentEvidenceRecord {
  readonly executionKey: string;
  readonly taskId: string;
  readonly previewId: string;
  readonly commercialVersion: number;
  readonly presentedReference: string;
  readonly presentedGross: number;
  readonly offerRef: string;
  readonly offerAt: string;
  readonly offerDeliveryStatus: 'accepted' | 'delivered' | 'read';
  readonly offerOutboundId: string;
  readonly offerTextSha256: string;
  readonly confirmationInputId: string;
  readonly confirmationAt: string;
  readonly confirmationTextSha256: string;
  readonly grammarVersion: string;
  readonly grammarRule: string;
}

/**
 * PostgreSQL store of Sales application state. It touches only the `sales`
 * schema (0006–0009, owned by this pack): never an R4 runtime table and never a
 * domain owner's database.
 *
 * `applyCommand` is idempotent on the platform execution key: the first call
 * with a key applies (or rejects) the batch and records it with the key in
 * one transaction; any later call with the same key returns that stored
 * outcome without applying anything — which is what makes the capability's
 * `idempotent_replay` declaration true.
 */
export class PostgresSalesStore {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async bindConversation(binding: { taskId: string; customerRef: string | null; channelRef: string }): Promise<ConversationBinding> {
    await this.#pool.query('insert into sales.conversations (task_id, customer_ref, channel_ref) values ($1, $2, $3) on conflict (task_id) do nothing', [binding.taskId, binding.customerRef, binding.channelRef]);
    const stored = await this.conversation(binding.taskId);
    if (!stored || stored.customerRef !== binding.customerRef || stored.channelRef !== binding.channelRef) {
      throw new Error(`conversation ${binding.taskId} is already bound differently`);
    }
    return stored;
  }

  async conversation(taskId: string): Promise<ConversationBinding | null> {
    const r = await this.#pool.query<{ task_id: string; customer_ref: string | null; channel_ref: string; created_at: Date }>('select * from sales.conversations where task_id = $1', [taskId]);
    const row = r.rows[0];
    return row ? { taskId: row.task_id, customerRef: row.customer_ref, channelRef: row.channel_ref, createdAt: row.created_at.toISOString() } : null;
  }

  async workspace(taskId: string, client: pg.Pool | pg.PoolClient = this.#pool): Promise<Workspace> {
    const r = await client.query<{ version: number; state: WorkspaceState; created_at: Date; updated_at: Date }>('select version, state, created_at, updated_at from sales.workspaces where task_id = $1', [taskId]);
    const row = r.rows[0];
    return row ? { taskId, version: row.version, state: row.state, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() } : emptyWorkspace(taskId);
  }

  /**
   * Applies one governed command atomically, at most once per execution key.
   * `unknownProducts` are ids the Catalog owner said it does not have (checked
   * by the caller before the transaction): the batch is then rejected.
   */
  async applyCommand(command: { taskId: string; executionKey: string; input: WorkspaceUpdateInput | WorkspaceUpdateV2Input; unknownProducts: readonly string[]; now: string; requireVersion?: number }): Promise<{ result: StoredWorkspaceResult; workspace: Workspace; replayed: boolean }> {
    const client = await this.#pool.connect();
    try {
      await client.query('begin');
      // Serializes commands of one conversation (including its very first one, before any row exists).
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 6))', [command.taskId]);
      const previous = await this.#transition(client, command.executionKey);
      if (previous) {
        const workspace = await this.workspace(command.taskId, client);
        await client.query('commit');
        return { result: previous.result, workspace, replayed: true };
      }
      const current = await this.workspace(command.taskId, client);
      const application: WorkspaceApplication =
        command.unknownProducts.length > 0
          ? { kind: 'rejected', code: 'unknown_product', message: `the catalog has no product ${command.unknownProducts.join(', ')}`, operationIndex: null }
          : command.requireVersion !== undefined && command.requireVersion !== current.version
            ? // (R4-J3E) The caller verified owner facts against this exact version; anything newer must be re-verified.
              { kind: 'rejected', code: 'version_conflict', message: `the workspace changed (version ${current.version}, verified at ${command.requireVersion}); verify again`, operationIndex: null }
            : applyOperations(current, command.input, command.now);
      let workspace = current;
      let result: StoredWorkspaceResult;
      if (application.kind === 'applied') {
        const version = current.version + 1;
        await client.query(
          `insert into sales.workspaces (task_id, version, state, created_at, updated_at) values ($1, $2, $3, $4, $4)
           on conflict (task_id) do update set version = excluded.version, state = excluded.state, updated_at = excluded.updated_at`,
          [command.taskId, version, JSON.stringify(application.state), command.now],
        );
        workspace = { taskId: command.taskId, version, state: application.state, createdAt: current.createdAt ?? command.now, updatedAt: command.now };
        result = { status: 'applied', version, operations: command.input.operations.length, state: application.state };
      } else {
        result = { status: 'rejected', version: current.version, code: application.code, message: application.message, operationIndex: application.operationIndex };
      }
      await client.query(
        `insert into sales.workspace_transitions (execution_key, task_id, outcome, from_version, to_version, operations, changes, result, recorded_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [command.executionKey, command.taskId, result.status, current.version, workspace.version, JSON.stringify(command.input.operations), JSON.stringify(application.kind === 'applied' ? application.changes : []), JSON.stringify(result), command.now],
      );
      await client.query('commit');
      return { result, workspace, replayed: false };
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** What is recorded for an execution key (reconciliation by key). */
  async transitionByKey(executionKey: string): Promise<WorkspaceTransition | null> {
    return this.#transition(this.#pool, executionKey);
  }

  async transitions(taskId: string): Promise<WorkspaceTransition[]> {
    const r = await this.#pool.query<TransitionRow>('select * from sales.workspace_transitions where task_id = $1 order by recorded_at, to_version, execution_key', [taskId]);
    return r.rows.map(transitionOf);
  }

  /**
   * Records what will be sent for this execution key, once: a later call with
   * the same key returns the first record unchanged (replays and
   * reconciliation must send exactly the same request).
   */
  async recordQuoteRequest(request: Omit<QuoteRequestRecord, 'requestedAt'>): Promise<QuoteRequestRecord> {
    await this.#pool.query(
      `insert into sales.quote_requests (execution_key, task_id, workspace_version, selection, delivery) values ($1, $2, $3, $4, $5)
       on conflict (execution_key) do nothing`,
      [request.executionKey, request.taskId, request.workspaceVersion, JSON.stringify(request.selection), JSON.stringify(request.delivery)],
    );
    const stored = await this.quoteRequest(request.executionKey);
    if (!stored) throw new Error(`quote request ${request.executionKey} was not recorded`);
    return stored;
  }

  async quoteRequest(executionKey: string): Promise<QuoteRequestRecord | null> {
    const r = await this.#pool.query<{ execution_key: string; task_id: string; workspace_version: number; selection: QuoteRequestRecord['selection']; delivery: QuoteRequestRecord['delivery']; requested_at: Date }>(
      'select * from sales.quote_requests where execution_key = $1',
      [executionKey],
    );
    const row = r.rows[0];
    return row ? { executionKey: row.execution_key, taskId: row.task_id, workspaceVersion: row.workspace_version, selection: row.selection, delivery: row.delivery, requestedAt: row.requested_at.toISOString() } : null;
  }

  /** Idempotent per execution key; only ever called with the Quote owner's own answer. */
  async recordQuoteReference(reference: { executionKey: string; taskId: string; quoteId: string; quoteNumber: string }): Promise<void> {
    await this.#pool.query(
      `insert into sales.quote_references (execution_key, task_id, quote_id, quote_number) values ($1, $2, $3, $4)
       on conflict (execution_key) do nothing`,
      [reference.executionKey, reference.taskId, reference.quoteId, reference.quoteNumber],
    );
  }

  async quoteReferences(taskId: string): Promise<QuoteReference[]> {
    const r = await this.#pool.query<{ execution_key: string; task_id: string; quote_id: string; quote_number: string; workspace_version: number; recorded_at: Date }>(
      `select r.execution_key, r.task_id, r.quote_id, r.quote_number, q.workspace_version, r.recorded_at
         from sales.quote_references r join sales.quote_requests q using (execution_key)
        where r.task_id = $1 order by r.recorded_at, r.execution_key`,
      [taskId],
    );
    return r.rows.map((row) => ({ executionKey: row.execution_key, taskId: row.task_id, quoteId: row.quote_id, quoteNumber: row.quote_number, basedOnWorkspaceVersion: row.workspace_version, recordedAt: row.recorded_at.toISOString() }));
  }

  /**
   * Freezes the Quote V2 request body for this execution key, once (0007): a
   * later call returns the first record unchanged, so every retry and
   * reconciliation sends exactly the same body.
   */
  async recordQuoteV2Request(request: Omit<QuoteV2RequestRecord, 'recordedAt'>): Promise<QuoteV2RequestRecord> {
    await this.#pool.query(
      `insert into sales.quote_v2_requests (execution_key, task_id, workspace_version, request, request_sha256) values ($1, $2, $3, $4, $5)
       on conflict (execution_key) do nothing`,
      [request.executionKey, request.taskId, request.workspaceVersion, JSON.stringify(request.request), request.requestSha256],
    );
    const stored = await this.quoteV2Request(request.executionKey);
    if (!stored) throw new Error(`quote v2 request ${request.executionKey} was not recorded`);
    return stored;
  }

  async quoteV2Request(executionKey: string): Promise<QuoteV2RequestRecord | null> {
    const r = await this.#pool.query<{ execution_key: string; task_id: string; workspace_version: number; request: QuoteV2CreateRequest; request_sha256: string; recorded_at: Date }>('select * from sales.quote_v2_requests where execution_key = $1', [executionKey]);
    const row = r.rows[0];
    return row ? { executionKey: row.execution_key, taskId: row.task_id, workspaceVersion: row.workspace_version, request: row.request, requestSha256: row.request_sha256, recordedAt: row.recorded_at.toISOString() } : null;
  }

  /**
   * Logged before every POST of the frozen body. `validation` (0011, promotional quotes only): what the send was
   * validated against immediately before it; null for every regular quote (the row is as before).
   */
  async recordQuoteV2Send(executionKey: string, validation: object | null = null): Promise<void> {
    if (validation === null) {
      await this.#pool.query('insert into sales.quote_v2_sends (execution_key) values ($1) on conflict do nothing', [executionKey]);
      return;
    }
    await this.#pool.query('insert into sales.quote_v2_sends (execution_key, validation) values ($1, $2) on conflict do nothing', [executionKey, JSON.stringify(validation)]);
  }

  /**
   * (0014) The Quote owner refused this authorized send for good (the command settled failed/rejected, never sent
   * again): nothing was issued, so it no longer counts as an issued quote. Idempotent.
   */
  async recordQuoteV2SendFailure(executionKey: string, reasonCode: string): Promise<void> {
    await this.#pool.query('insert into sales.quote_v2_send_failures (execution_key, reason_code) values ($1, $2) on conflict do nothing', [executionKey, reasonCode.slice(0, 100)]);
  }

  /** (0011) The validations recorded with this key's send attempts, oldest first (promotional quotes only). */
  async quoteV2SendValidations(executionKey: string): Promise<object[]> {
    const r = await this.#pool.query<{ validation: object }>('select validation from sales.quote_v2_sends where execution_key = $1 and validation is not null order by sent_at', [executionKey]);
    return r.rows.map((row) => row.validation);
  }

  /** Milliseconds since the latest POST of this key started (database clock), or null when it was never sent. */
  async quoteV2SendAgeMs(executionKey: string): Promise<number | null> {
    const r = await this.#pool.query<{ age_ms: string | null }>('select (extract(epoch from (clock_timestamp() - max(sent_at))) * 1000)::bigint as age_ms from sales.quote_v2_sends where execution_key = $1', [executionKey]);
    const age = r.rows[0]?.age_ms;
    return age === null || age === undefined ? null : Number(age);
  }

  /** Idempotent per execution key; only ever called with the Quote owner's own answer. */
  async recordQuoteV2Acceptance(acceptance: { executionKey: string; taskId: string; quoteId: string; quoteNumber: string; operationId: string }): Promise<void> {
    await this.#pool.query(
      `insert into sales.quote_v2_acceptances (execution_key, task_id, quote_id, quote_number, operation_id) values ($1, $2, $3, $4, $5)
       on conflict (execution_key) do nothing`,
      [acceptance.executionKey, acceptance.taskId, acceptance.quoteId, acceptance.quoteNumber, acceptance.operationId],
    );
  }

  /** Idempotent per execution key: the first verified record stands (a later read never rewrites it). */
  async recordQuoteV2Issued(issued: Omit<QuoteV2IssuedRecord, 'recordedAt'>): Promise<QuoteV2IssuedRecord> {
    await this.#pool.query(
      `insert into sales.quote_v2_issued (execution_key, task_id, quote_id, quote_number, issued_at, valid_through_local_date, valid_until_exclusive, pdf_sha256, byte_length, document_verification)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (execution_key) do nothing`,
      [issued.executionKey, issued.taskId, issued.quoteId, issued.quoteNumber, issued.issuedAt, issued.validThroughLocalDate, issued.validUntilExclusive, issued.pdfSha256, issued.byteLength, issued.documentVerification],
    );
    return (await this.quoteV2Issued(issued.taskId)).find((q) => q.executionKey === issued.executionKey)!;
  }

  // ---------------------------------------------------------------------------
  // Checkout (0010, contract R-2): what R4 sent and the identifiers Checkout answered; frozen, never updated.
  // ---------------------------------------------------------------------------

  /** Freezes the create-session body of this execution key, once: a later call returns the first record unchanged. */
  async recordCheckoutPurchaseRequest(request: Omit<CheckoutPurchaseRequestRecord, 'recordedAt'>): Promise<CheckoutPurchaseRequestRecord> {
    await this.#pool.query(
      `insert into sales.checkout_purchase_requests (execution_key, task_id, quote_id, quote_version, consent_format, consent_token) values ($1, $2, $3, $4, $5, $6)
       on conflict (execution_key) do nothing`,
      [request.executionKey, request.taskId, request.quoteId, request.quoteVersion, request.consent.format, request.consent.token],
    );
    const stored = await this.checkoutPurchaseRequest(request.executionKey);
    if (!stored) throw new Error(`checkout purchase request ${request.executionKey} was not recorded`);
    return stored;
  }

  /**
   * (0010 + 0012, F2-R02) Freezes the create-session body AND records the customer's purchase act, in one transaction,
   * once per execution key. `input_already_used` (nothing written) when that customer message is already the act of
   * ANOTHER quote or quote version; starts of the same quote may share it. A replay of the same key returns the stored
   * body; if the stored act names another input, quote or version, it throws (a key never changes what it recorded).
   */
  async recordCheckoutPurchaseRequestWithAct(request: Omit<CheckoutPurchaseRequestRecord, 'recordedAt'>, act: PurchaseActEvidence): Promise<CheckoutPurchaseRequestRecord | 'input_already_used'> {
    if (act.quoteId !== request.quoteId || act.quoteVersion !== request.quoteVersion) throw new Error('the purchase act names another quote than the request');
    const client = await this.#pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 12))', [act.requestInputId]);
      const stored = await this.purchaseAct(request.executionKey, client);
      if (stored) {
        if (stored.requestInputId !== act.requestInputId || stored.quoteId !== act.quoteId || stored.quoteVersion !== act.quoteVersion) throw new Error(`execution ${request.executionKey} already recorded another purchase act`);
      } else {
        const other = await client.query('select 1 from sales.purchase_act_evidence where request_input_id = $1 and (quote_id <> $2 or quote_version <> $3) limit 1', [act.requestInputId, act.quoteId, act.quoteVersion]);
        if (other.rowCount) {
          await client.query('rollback');
          return 'input_already_used';
        }
        await client.query(
          `insert into sales.checkout_purchase_requests (execution_key, task_id, quote_id, quote_version, consent_format, consent_token) values ($1, $2, $3, $4, $5, $6)
           on conflict (execution_key) do nothing`,
          [request.executionKey, request.taskId, request.quoteId, request.quoteVersion, request.consent.format, request.consent.token],
        );
        await client.query(
          `insert into sales.purchase_act_evidence (execution_key, task_id, quote_id, quote_version, quote_recorded_at, request_input_id, request_at, request_text_sha256, grammar_version)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [request.executionKey, request.taskId, act.quoteId, act.quoteVersion, act.quoteRecordedAt, act.requestInputId, act.requestAt, act.requestTextSha256, act.grammarVersion],
        );
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const body = await this.checkoutPurchaseRequest(request.executionKey);
    if (!body) throw new Error(`checkout purchase request ${request.executionKey} was not recorded`);
    return body;
  }

  async purchaseAct(executionKey: string, client: pg.Pool | pg.PoolClient = this.#pool): Promise<PurchaseActRecord | null> {
    const r = await client.query<{ execution_key: string; task_id: string; quote_id: string; quote_version: number; quote_recorded_at: Date; request_input_id: string; request_at: Date; request_text_sha256: string; grammar_version: string }>(
      'select * from sales.purchase_act_evidence where execution_key = $1',
      [executionKey],
    );
    const row = r.rows[0];
    return row
      ? { executionKey: row.execution_key, taskId: row.task_id, quoteId: row.quote_id, quoteVersion: row.quote_version, quoteRecordedAt: row.quote_recorded_at.toISOString(), requestInputId: row.request_input_id, requestAt: row.request_at.toISOString(), requestTextSha256: row.request_text_sha256, grammarVersion: row.grammar_version }
      : null;
  }

  async checkoutPurchaseRequest(executionKey: string): Promise<CheckoutPurchaseRequestRecord | null> {
    const r = await this.#pool.query<{ execution_key: string; task_id: string; quote_id: string; quote_version: number; consent_format: string; consent_token: string; recorded_at: Date }>('select * from sales.checkout_purchase_requests where execution_key = $1', [executionKey]);
    const row = r.rows[0];
    return row ? { executionKey: row.execution_key, taskId: row.task_id, quoteId: row.quote_id, quoteVersion: row.quote_version, consent: { format: row.consent_format, token: row.consent_token }, recordedAt: row.recorded_at.toISOString() } : null;
  }

  /**
   * (D7-6) The Checkout financial operations the task's OTHER executions obtained: distinct sessions plus distinct payment
   * attempts Checkout answered. The current execution is excluded, so replaying it (same key) is never counted twice;
   * a second start that Checkout answers with the same live session is one operation.
   */
  async checkoutFinancialOperations(taskId: string, exceptExecutionKey: string): Promise<{ readonly sessions: number; readonly attempts: number; readonly sessionIds: readonly string[] }> {
    const r = await this.#pool.query<{ sessions: number; attempts: number; session_ids: string[] | null }>(
      `select (select count(distinct session_id) from sales.checkout_sessions where task_id = $1 and execution_key <> $2) as sessions,
              (select count(distinct payment_attempt_id) from sales.checkout_link_attempts where task_id = $1 and execution_key <> $2) as attempts,
              (select array_agg(distinct session_id) from sales.checkout_sessions where task_id = $1) as session_ids`,
      [taskId, exceptExecutionKey],
    );
    return { sessions: Number(r.rows[0]!.sessions), attempts: Number(r.rows[0]!.attempts), sessionIds: r.rows[0]!.session_ids ?? [] };
  }

  /** Records the session Checkout answered for a purchase (first answer kept: a replay returns the same session). */
  async recordCheckoutSession(record: { readonly executionKey: string; readonly taskId: string; readonly sessionId: string }): Promise<void> {
    await this.#pool.query('insert into sales.checkout_sessions (execution_key, task_id, session_id) values ($1, $2, $3) on conflict (execution_key) do nothing', [record.executionKey, record.taskId, record.sessionId]);
  }

  /** The conversation's latest Checkout session (the purchase in course), or null. */
  async latestCheckoutSession(taskId: string): Promise<CheckoutSessionRecord | null> {
    const r = await this.#pool.query<{ execution_key: string; session_id: string; quote_id: string; quote_version: number; recorded_at: Date }>(
      `select s.execution_key, s.session_id, p.quote_id, p.quote_version, s.recorded_at
         from sales.checkout_sessions s join sales.checkout_purchase_requests p using (execution_key)
        where s.task_id = $1 order by s.recorded_at desc, s.execution_key desc limit 1`,
      [taskId],
    );
    const row = r.rows[0];
    return row ? { executionKey: row.execution_key, sessionId: row.session_id, quoteId: row.quote_id, quoteVersion: row.quote_version, recordedAt: row.recorded_at.toISOString() } : null;
  }

  /** Freezes which session a link request is for, once. */
  async recordCheckoutLinkRequest(request: { readonly executionKey: string; readonly taskId: string; readonly sessionId: string }): Promise<{ readonly sessionId: string }> {
    await this.#pool.query('insert into sales.checkout_link_requests (execution_key, task_id, session_id) values ($1, $2, $3) on conflict (execution_key) do nothing', [request.executionKey, request.taskId, request.sessionId]);
    const stored = await this.checkoutLinkRequest(request.executionKey);
    if (!stored) throw new Error(`checkout link request ${request.executionKey} was not recorded`);
    return stored;
  }

  async checkoutLinkRequest(executionKey: string): Promise<{ readonly sessionId: string } | null> {
    const r = await this.#pool.query<{ session_id: string }>('select session_id from sales.checkout_link_requests where execution_key = $1', [executionKey]);
    return r.rows[0] ? { sessionId: r.rows[0].session_id } : null;
  }

  async recordCheckoutLinkAttempt(record: { readonly executionKey: string; readonly taskId: string; readonly paymentAttemptId: string }): Promise<void> {
    await this.#pool.query('insert into sales.checkout_link_attempts (execution_key, task_id, payment_attempt_id) values ($1, $2, $3) on conflict (execution_key) do nothing', [record.executionKey, record.taskId, record.paymentAttemptId]);
  }

  async quoteV2Issued(taskId: string): Promise<QuoteV2IssuedRecord[]> {
    const r = await this.#pool.query<{ execution_key: string; task_id: string; quote_id: string; quote_number: string; issued_at: Date; valid_through_local_date: string; valid_until_exclusive: Date; pdf_sha256: string; byte_length: number; document_verification: QuoteV2IssuedRecord['documentVerification']; recorded_at: Date }>(
      `select execution_key, task_id, quote_id, quote_number, issued_at, to_char(valid_through_local_date, 'YYYY-MM-DD') as valid_through_local_date, valid_until_exclusive, pdf_sha256, byte_length, document_verification, recorded_at
         from sales.quote_v2_issued where task_id = $1 order by recorded_at, execution_key`,
      [taskId],
    );
    return r.rows.map((row) => ({
      executionKey: row.execution_key,
      taskId: row.task_id,
      quoteId: row.quote_id,
      quoteNumber: row.quote_number,
      issuedAt: row.issued_at.toISOString(),
      validThroughLocalDate: row.valid_through_local_date,
      validUntilExclusive: row.valid_until_exclusive.toISOString(),
      pdfSha256: row.pdf_sha256,
      byteLength: row.byte_length,
      documentVerification: row.document_verification,
      recordedAt: row.recorded_at.toISOString(),
    }));
  }

  /** (M3) The issued quotes of these tasks at or after `since`, newest first, at most `limit`. */
  async conversationQuotes(taskIds: readonly string[], options: { readonly since: string; readonly limit: number }): Promise<ConversationQuoteRecord[]> {
    const r = await this.#pool.query<{ task_id: string; quote_id: string; quote_number: string; issued_at: Date; valid_through_local_date: string; valid_until_exclusive: Date; request: QuoteV2CreateRequest; snapshot_lines: ConversationQuoteRecord['snapshotLines'] }>(
      `select i.task_id, i.quote_id, i.quote_number, i.issued_at, to_char(i.valid_through_local_date, 'YYYY-MM-DD') as valid_through_local_date, i.valid_until_exclusive,
              q.request, d.snapshot->'lines' as snapshot_lines
         from sales.quote_v2_issued i join sales.quote_v2_requests q using (execution_key)
         left join sales.quote_autonomous_decisions d on d.execution_key = i.execution_key and d.outcome = 'authorized'
        where i.task_id = any($1::uuid[]) and i.issued_at >= $2
        order by i.issued_at desc, i.execution_key desc limit $3`,
      [taskIds, options.since, options.limit],
    );
    return r.rows.map((row) => ({
      taskId: row.task_id,
      quoteId: row.quote_id,
      quoteNumber: row.quote_number,
      issuedAt: row.issued_at.toISOString(),
      validThroughLocalDate: row.valid_through_local_date,
      validUntilExclusive: row.valid_until_exclusive.toISOString(),
      request: row.request,
      snapshotLines: row.snapshot_lines?.map((l) => ({ itemKey: l.itemKey, description: l.description, quantity: l.quantity })) ?? null,
    }));
  }

  async autonomousDecision(executionKey: string, client: pg.Pool | pg.PoolClient = this.#pool): Promise<AutonomousQuoteDecisionRecord | null> {
    const r = await client.query<AutonomousDecisionRow>('select * from sales.quote_autonomous_decisions where execution_key = $1', [executionKey]);
    return r.rows[0] ? decisionOf(r.rows[0]) : null;
  }

  /** Records a refusal decided before any counter mattered (once per key; a replay returns the first decision). */
  async recordAutonomousRejection(rejection: Omit<AutonomousQuoteDecisionRecord, 'outcome' | 'decidedAt'>): Promise<AutonomousQuoteDecisionRecord> {
    await this.#pool.query(
      `insert into sales.quote_autonomous_decisions (execution_key, task_id, preview_id, outcome, reason_code, snapshot, limits, measurements, quote_request)
       values ($1, $2, $3, 'rejected', $4, $5, $6, $7, $8) on conflict (execution_key) do nothing`,
      [rejection.executionKey, rejection.taskId, rejection.previewId, rejection.reasonCode, json(rejection.snapshot), JSON.stringify(rejection.limits), JSON.stringify(rejection.measurements), json(rejection.quoteRequest)],
    );
    return (await this.autonomousDecision(rejection.executionKey))!;
  }

  /**
   * (R4-J3E) The autonomous decision of one quote.create@3 command, atomically:
   * a decision already taken for this key is returned as is (replay); otherwise,
   * under one lock that serializes every autonomous decision of this database,
   * the counters are measured (authorized quotes of this conversation, of the
   * last hour, an earlier authorization of the same snapshot) and `judge`
   * decides. An authorization is recorded in the SAME transaction that freezes
   * the exact Quote V2 request (0007): nothing is ever sent without its decision.
   */
  async decideAutonomousQuote(command: {
    readonly executionKey: string;
    readonly taskId: string;
    readonly previewId: string;
    readonly snapshot: object;
    readonly limits: object;
    readonly quoteRequest: object;
    readonly workspaceVersion: number;
    readonly request: QuoteV2CreateRequest;
    readonly requestSha256: string;
    /** (R4-J3E-B, quote.create@4) The intent evidence: checked for reuse under the lock and recorded with an authorization. */
    readonly intentEvidence?: Omit<QuoteIntentEvidenceRecord, 'executionKey' | 'taskId' | 'previewId'>;
    readonly judge: (counters: AutonomousQuoteCounters) => { readonly reasonCode: string; readonly measurements: object };
  }): Promise<{ readonly decision: AutonomousQuoteDecisionRecord; readonly replayed: boolean }> {
    const client = await this.#pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 7))', ['sales.quote_autonomous_decisions']);
      const previous = await this.autonomousDecision(command.executionKey, client);
      if (previous) {
        await client.query('commit');
        return { decision: previous, replayed: true };
      }
      // (0014) An authorization whose send the owner refused for good issued nothing: it is not counted. A new
      // authorization of that snapshot names the last refused one (`supersedes`), as the unique index requires.
      const counts = await client.query<{ conversation: string; last_hour: string; same_snapshot: string | null; refused_tail: string | null }>(
        `select count(*) filter (where task_id = $1 and f.execution_key is null) as conversation,
                count(*) filter (where decided_at > clock_timestamp() - interval '1 hour' and f.execution_key is null) as last_hour,
                min(d.execution_key) filter (where task_id = $1 and preview_id = $2 and f.execution_key is null) as same_snapshot,
                min(d.execution_key) filter (where task_id = $1 and preview_id = $2 and f.execution_key is not null
                  and not exists (select 1 from sales.quote_autonomous_decisions s where s.supersedes = d.execution_key)) as refused_tail
           from sales.quote_autonomous_decisions d
           left join sales.quote_v2_send_failures f on f.execution_key = d.execution_key
          where d.outcome = 'authorized'`,
        [command.taskId, command.previewId],
      );
      const row = counts.rows[0]!;
      const evidence = command.intentEvidence;
      const used = evidence ? (await client.query<{ execution_key: string }>('select execution_key from sales.quote_intent_evidence where confirmation_input_id = $1', [evidence.confirmationInputId])).rows[0]?.execution_key ?? null : null;
      const verdict = command.judge({ authorizedInConversation: Number(row.conversation), authorizedLastHour: Number(row.last_hour), sameSnapshotAuthorizedBy: row.same_snapshot, confirmationUsedBy: used });
      const authorized = verdict.reasonCode === 'eligible';
      await client.query(
        `insert into sales.quote_autonomous_decisions (execution_key, task_id, preview_id, outcome, reason_code, snapshot, limits, measurements, quote_request, supersedes)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [command.executionKey, command.taskId, command.previewId, authorized ? 'authorized' : 'rejected', verdict.reasonCode, JSON.stringify(command.snapshot), JSON.stringify(command.limits), JSON.stringify(verdict.measurements), JSON.stringify(command.quoteRequest), authorized ? row.refused_tail : null],
      );
      if (authorized) {
        await client.query(
          `insert into sales.quote_v2_requests (execution_key, task_id, workspace_version, request, request_sha256) values ($1, $2, $3, $4, $5)
           on conflict (execution_key) do nothing`,
          [command.executionKey, command.taskId, command.workspaceVersion, JSON.stringify(command.request), command.requestSha256],
        );
        if (evidence) {
          await client.query(
            `insert into sales.quote_intent_evidence (execution_key, task_id, preview_id, commercial_version, presented_reference, presented_gross, offer_ref, offer_at, offer_delivery_status,
               offer_outbound_id, offer_text_sha256, confirmation_input_id, confirmation_at, confirmation_text_sha256, grammar_version, grammar_rule)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
            [command.executionKey, command.taskId, command.previewId, evidence.commercialVersion, evidence.presentedReference, evidence.presentedGross, evidence.offerRef, evidence.offerAt, evidence.offerDeliveryStatus,
              evidence.offerOutboundId, evidence.offerTextSha256, evidence.confirmationInputId, evidence.confirmationAt, evidence.confirmationTextSha256, evidence.grammarVersion, evidence.grammarRule],
          );
        }
      }
      const decision = (await this.autonomousDecision(command.executionKey, client))!;
      await client.query('commit');
      return { decision, replayed: false };
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** (R4-J3E-B) The intent evidence recorded with an authorization, if any. */
  async intentEvidence(executionKey: string): Promise<QuoteIntentEvidenceRecord | null> {
    const r = await this.#pool.query<Record<string, unknown>>('select * from sales.quote_intent_evidence where execution_key = $1', [executionKey]);
    const row = r.rows[0];
    if (!row) return null;
    return {
      executionKey: row.execution_key as string,
      taskId: row.task_id as string,
      previewId: row.preview_id as string,
      commercialVersion: row.commercial_version as number,
      presentedReference: row.presented_reference as string,
      presentedGross: Number(row.presented_gross),
      offerRef: row.offer_ref as string,
      offerAt: (row.offer_at as Date).toISOString(),
      offerDeliveryStatus: row.offer_delivery_status as QuoteIntentEvidenceRecord['offerDeliveryStatus'],
      offerOutboundId: row.offer_outbound_id as string,
      offerTextSha256: row.offer_text_sha256 as string,
      confirmationInputId: row.confirmation_input_id as string,
      confirmationAt: (row.confirmation_at as Date).toISOString(),
      confirmationTextSha256: row.confirmation_text_sha256 as string,
      grammarVersion: row.grammar_version as string,
      grammarRule: row.grammar_rule as string,
    };
  }

  /**
   * (R4-J3E-B) The workspace version of the latest APPLIED change to what would
   * be quoted (items, quantities, destination, shipping choice), or 0. A fact or
   * a quote request does not move it. Deterministic over the pack's own transitions.
   */
  async commercialVersion(taskId: string): Promise<number> {
    const r = await this.#pool.query<{ version: number | null }>(
      `select max(to_version) as version from sales.workspace_transitions t
        where t.task_id = $1 and t.outcome = 'applied'
          and (t.changes @> '[{"kind": "item"}]' or t.changes @> '[{"kind": "delivery"}]' or t.changes @> '[{"kind": "shipping"}]')`,
      [taskId],
    );
    return r.rows[0]?.version ?? 0;
  }

  async #transition(client: pg.Pool | pg.PoolClient, executionKey: string): Promise<WorkspaceTransition | null> {
    const r = await client.query<TransitionRow>('select * from sales.workspace_transitions where execution_key = $1', [executionKey]);
    return r.rows[0] ? transitionOf(r.rows[0]) : null;
  }
}

interface TransitionRow {
  execution_key: string;
  task_id: string;
  outcome: 'applied' | 'rejected';
  from_version: number;
  to_version: number;
  operations: WorkspaceUpdateInput['operations'];
  changes: WorkspaceChange[];
  result: StoredWorkspaceResult;
  recorded_at: Date;
}

function transitionOf(row: TransitionRow): WorkspaceTransition {
  return {
    executionKey: row.execution_key,
    taskId: row.task_id,
    outcome: row.outcome,
    fromVersion: row.from_version,
    toVersion: row.to_version,
    operations: row.operations,
    changes: row.changes,
    result: row.result,
    recordedAt: row.recorded_at.toISOString(),
  };
}

interface AutonomousDecisionRow {
  execution_key: string;
  task_id: string;
  preview_id: string;
  outcome: 'authorized' | 'rejected';
  reason_code: string;
  snapshot: object | null;
  limits: object;
  measurements: object;
  quote_request: object | null;
  decided_at: Date;
}

function decisionOf(row: AutonomousDecisionRow): AutonomousQuoteDecisionRecord {
  return {
    executionKey: row.execution_key,
    taskId: row.task_id,
    previewId: row.preview_id,
    outcome: row.outcome,
    reasonCode: row.reason_code,
    snapshot: row.snapshot,
    limits: row.limits,
    measurements: row.measurements,
    quoteRequest: row.quote_request,
    decidedAt: row.decided_at.toISOString(),
  };
}

function json(value: object | null): string | null {
  return value === null ? null : JSON.stringify(value);
}
