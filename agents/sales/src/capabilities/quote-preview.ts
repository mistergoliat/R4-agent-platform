import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CatalogPort, ShippingService } from '@r4-adapters/domains';
import type { CapabilityRegistration } from '@r4/capability-runtime';
import { AUTONOMOUS_QUOTE_CAPABILITY_IDS, SCOPES } from '../ids.js';
import type { PostgresSalesStore } from '../workspace/store.js';
import { snapshotLimitBreaches, type AutonomousQuoteLimits, type AutonomousQuoteLimitsV6 } from './autonomy-limits.js';
import { OFFER_MESSAGE_MAX_CHARS, OFFER_TEMPLATE_V2, OFFER_TEMPLATE_V3, OFFER_TEMPLATE_VERSION, formatClp, offerReference, renderOfferMessage, type OfferTemplate } from './offer-presentation.js';
import { buildCommercialSnapshot, type CommercialEligibility } from './commercial-snapshot.js';
import { STOCK_DISCLOSURE_CAP } from './catalog.js';
import { domainRead, readDefinition } from './common.js';
import type { QuoteParityGuard } from './parity-guard.js';
import { locateConfirmation, type ConversationThreadReader } from './quote-v4.js';
import { intentGuardJudge } from './quote-v5.js';

export const quotePreviewInput = z.strictObject({});
export type QuotePreviewInput = z.infer<typeof quotePreviewInput>;

const amounts = z.strictObject({ net: z.int().nonnegative(), tax: z.int().nonnegative(), gross: z.int().nonnegative() });
const blocker = z.strictObject({ code: z.string(), message: z.string(), details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) });
const snapshotSchema = z.strictObject({
  schema: z.literal('r4-sales-commercial-snapshot-v1'),
  currency: z.literal('CLP'),
  customer: z.strictObject({ kind: z.literal('guest') }),
  lines: z.array(
    z.strictObject({
      position: z.int().positive(),
      itemKey: z.string(),
      productRef: z.string(),
      variantRef: z.string().nullable(),
      sku: z.string().nullable(),
      description: z.string(),
      attributes: z.array(z.strictObject({ name: z.string(), value: z.string() })),
      quantity: z.int().positive(),
      unitPrice: z.strictObject({ amount: z.int().nonnegative(), taxBasis: z.literal('included'), taxRate: z.string() }),
      amounts,
    }),
  ),
  shipping: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('excluded') }),
    z.strictObject({
      kind: z.literal('selected'),
      carrierName: z.string(),
      serviceType: z.string().nullable(),
      commune: z.string(),
      region: z.string().nullable(),
      amount: z.strictObject({ amount: z.int().nonnegative(), taxBasis: z.literal('excluded'), taxRate: z.string() }),
      amounts,
    }),
  ]),
  totals: amounts,
});

export const quotePreviewOutput = z.strictObject({
  workspaceVersion: z.int().nonnegative(),
  status: z.enum(['ready', 'blocked']),
  /** SHA-256 of the canonical commercial snapshot: names this exact content, authorizes nothing. */
  previewId: z.string().nullable(),
  snapshot: snapshotSchema.nullable(),
  /** Why no quote can be built from the workspace as it is (owner facts, missing choices). */
  blockers: z.array(blocker),
  /** Limits of autonomous issuance this snapshot already exceeds (frequency limits are checked at issuance). */
  limitBreaches: z.array(blocker),
  /** Whether the customer's recorded quote request names THIS preview. */
  quoteRequest: z.strictObject({ recorded: z.boolean(), matchesThisPreview: z.boolean() }),
  /** True when quote.create may be proposed for this previewId (the request is recorded for it, nothing blocks it, within limits). Issuance re-verifies everything. */
  issuable: z.boolean(),
  evidence: z.strictObject({
    validUntil: z.string().nullable(),
    catalog: z.array(z.strictObject({ itemKey: z.string(), asOf: z.string(), validUntil: z.string().nullable(), availableQuantity: z.int().nullable() })),
    shippingAsOf: z.string().nullable(),
  }),
});
export type QuotePreviewOutput = z.infer<typeof quotePreviewOutput>;

/**
 * quote.preview@1 (R4-J3E) — READ, Sales-owned. Builds the commercial
 * snapshot the workspace would issue as a quote, from the workspace and the
 * owners' current data only (it takes no arguments: the model can state no
 * price, quantity, total, shipping amount or customer datum). Same checks and
 * arithmetic as issuance. Persisted as an immutable observation whose
 * validity is the earliest owner validity behind it.
 */
export function quotePreviewCapability(deps: { readonly store: Pick<PostgresSalesStore, 'workspace'>; readonly catalog: CatalogPort; readonly shipping: ShippingService; readonly limits: AutonomousQuoteLimits; readonly now?: () => Date }): CapabilityRegistration<QuotePreviewInput, QuotePreviewOutput> {
  const now = deps.now ?? (() => new Date());
  return {
    definition: readDefinition({
      capabilityId: AUTONOMOUS_QUOTE_CAPABILITY_IDS.quotePreview,
      description:
        'Previews the formal quote the current Sales workspace would produce: every selected item with the catalog price for its quantity (tax included), the shipping offer the customer chose (or delivery explicitly excluded), and the net, VAT and gross totals with the Quote owner arithmetic. Takes no arguments: everything comes from the workspace and the owners now. status=blocked lists what prevents a quote (unsellable item, missing stock, stale or missing price, shipping not chosen or changed). limitBreaches lists autonomy limits the quote exceeds (it cannot be issued without a human). previewId names exactly this content; issuable=true only when the customer\'s quote request is recorded for this previewId. Show the customer the lines, shipping and totals from this preview, never your own arithmetic.',
      owner: 'sales',
      requiredScopes: [SCOPES.catalogRead, SCOPES.shippingRead],
      freshnessTtlMs: 15 * 60_000,
      timeoutMs: 20_000,
    }),
    input: quotePreviewInput,
    output: quotePreviewOutput,
    ownerValidUntil: (output) => output.evidence.validUntil,
    handler: (_input, context) =>
      domainRead(async () => {
        const workspace = await deps.store.workspace(context.execution.taskId);
        const built = await buildCommercialSnapshot(deps, workspace, { signal: context.signal, correlationId: context.execution.correlationId }, now());
        const request = workspace.state.quoteRequest ?? null;
        if (built.status === 'blocked') {
          return {
            workspaceVersion: workspace.version,
            status: 'blocked' as const,
            previewId: null,
            snapshot: null,
            blockers: built.blockers.map((b) => ({ ...b, details: { ...b.details } })),
            limitBreaches: [],
            quoteRequest: { recorded: request !== null, matchesThisPreview: false },
            issuable: false,
            evidence: { validUntil: null, catalog: [], shippingAsOf: null },
          };
        }
        const breaches = snapshotLimitBreaches(built.snapshot, deps.limits);
        const matches = request?.previewId === built.previewId;
        return {
          workspaceVersion: workspace.version,
          status: 'ready' as const,
          previewId: built.previewId,
          snapshot: JSON.parse(JSON.stringify(built.snapshot)) as QuotePreviewOutput['snapshot'],
          blockers: [],
          limitBreaches: breaches.map((b) => ({ ...b, details: { ...b.details } })),
          quoteRequest: { recorded: request !== null, matchesThisPreview: matches },
          issuable: matches && breaches.length === 0,
          evidence: {
            validUntil: built.evidence.validUntil,
            catalog: built.evidence.lines.map((l) => ({ itemKey: l.itemKey, asOf: l.asOf, validUntil: l.validUntil, availableQuantity: l.availableQuantity })),
            shippingAsOf: built.evidence.shipping?.asOf ?? null,
          },
        };
      }),
  };
}

export const quotePreviewV2Output = quotePreviewOutput.omit({ quoteRequest: true }).extend({
  /**
   * (R4-J3E-B) What the offer message must show so that a later customer
   * confirmation can be bound to THIS snapshot: the Sales-derived reference
   * (never typed by the customer) and the gross total. Null when blocked.
   */
  presentation: z.strictObject({ reference: z.string(), commercialVersion: z.int().nonnegative(), grossClp: z.int().nonnegative(), totalText: z.string() }).nullable(),
});
export type QuotePreviewV2Output = z.infer<typeof quotePreviewV2Output>;

/**
 * quote.preview@2 (R4-J3E-B, sales-production@6 only). The same snapshot as
 * version 1, plus the presentation the offer message must carry. issuable =
 * ready and within the snapshot limits: the customer's confirmation is read
 * later from the conversation itself, never recorded by the agent.
 */
export function quotePreviewV2Capability(deps: { readonly store: Pick<PostgresSalesStore, 'workspace' | 'commercialVersion'>; readonly catalog: CatalogPort; readonly shipping: ShippingService; readonly limits: AutonomousQuoteLimitsV6; readonly now?: () => Date }): CapabilityRegistration<QuotePreviewInput, QuotePreviewV2Output> {
  const now = deps.now ?? (() => new Date());
  return {
    definition: {
      ...readDefinition({
        capabilityId: AUTONOMOUS_QUOTE_CAPABILITY_IDS.quotePreview,
        description:
          'Previews the formal quote the current Sales workspace would produce: every selected item with the catalog price for its quantity (tax included), the shipping offer the customer chose (or delivery explicitly excluded), and the net, VAT and gross totals with the Quote owner arithmetic. Takes no arguments: everything comes from the workspace and the owners now. status=blocked lists what prevents a quote; limitBreaches lists autonomy limits it exceeds (it then needs a human). When ready, present the customer the lines, shipping and totals exactly as stated here, INCLUDING presentation.totalText and presentation.reference verbatim in the same message, and ask whether to issue the quote. The customer never has to type the reference.',
        owner: 'sales',
        requiredScopes: [SCOPES.catalogRead, SCOPES.shippingRead],
        freshnessTtlMs: 15 * 60_000,
        timeoutMs: 20_000,
      }),
      version: 2,
    },
    input: quotePreviewInput,
    output: quotePreviewV2Output,
    ownerValidUntil: (output) => output.evidence.validUntil,
    handler: (_input, context) =>
      domainRead(async () => {
        const taskId = context.execution.taskId;
        const workspace = await deps.store.workspace(taskId);
        const built = await buildCommercialSnapshot(deps, workspace, { signal: context.signal, correlationId: context.execution.correlationId }, now());
        if (built.status === 'blocked') {
          return {
            workspaceVersion: workspace.version, status: 'blocked' as const, previewId: null, snapshot: null,
            blockers: built.blockers.map((b) => ({ ...b, details: { ...b.details } })), limitBreaches: [], issuable: false,
            evidence: { validUntil: null, catalog: [], shippingAsOf: null }, presentation: null,
          };
        }
        const breaches = snapshotLimitBreaches(built.snapshot, deps.limits);
        const commercialVersion = await deps.store.commercialVersion(taskId);
        const gross = built.snapshot.totals.gross;
        return {
          workspaceVersion: workspace.version,
          status: 'ready' as const,
          previewId: built.previewId,
          snapshot: JSON.parse(JSON.stringify(built.snapshot)) as QuotePreviewV2Output['snapshot'],
          blockers: [],
          limitBreaches: breaches.map((b) => ({ ...b, details: { ...b.details } })),
          issuable: breaches.length === 0,
          evidence: {
            validUntil: built.evidence.validUntil,
            catalog: built.evidence.lines.map((l) => ({ itemKey: l.itemKey, asOf: l.asOf, validUntil: l.validUntil, availableQuantity: l.availableQuantity })),
            shippingAsOf: built.evidence.shipping?.asOf ?? null,
          },
          presentation: { reference: offerReference(built.previewId, commercialVersion), commercialVersion, grossClp: gross, totalText: `Total: $${formatClp(gross)} (IVA incluido)` },
        };
      }),
  };
}

/**
 * (R4-J3E-C1) The offer exactly as the customer must receive it: Sales renders the whole message from the snapshot with
 * `template`; the agent replies with `offerMessage` verbatim. Null unless ready and issuable.
 */
const offerPresentation = <T extends OfferTemplate>(template: T) =>
  z
    .strictObject({
      reference: z.string(),
      commercialVersion: z.int().nonnegative(),
      grossClp: z.int().nonnegative(),
      totalText: z.string(),
      offerTemplate: z.literal(template),
      offerMessage: z.string(),
      offerMessageSha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .nullable();

/**
 * (@23, owner decision 2026-11-23) The model tells units only from catalog.get_product_context@3, capped at 20, so the
 * preview stops showing it the uncapped available quantity (nothing else reads it). insufficient_stock still reports what
 * is available, except above the cap (only possible when more than 20 are requested): then "more than 20", never the number.
 */
export function withoutStockCounts<T extends Pick<QuotePreviewV2Output, 'blockers' | 'evidence'>>(preview: T): T {
  const capped = (b: T['blockers'][number]) =>
    b.code === 'insufficient_stock' && typeof b.details.available === 'number' && b.details.available > STOCK_DISCLOSURE_CAP
      ? { ...b, message: `more than ${STOCK_DISCLOSURE_CAP} units are available, fewer than requested`, details: { ...b.details, available: `more_than_${STOCK_DISCLOSURE_CAP}` } }
      : b;
  return { ...preview, blockers: preview.blockers.map(capped), evidence: { ...preview.evidence, catalog: preview.evidence.catalog.map((l) => ({ ...l, availableQuantity: null })) } };
}

/** quote.preview@3: template `r4-sales-offer-es-v1`. */
export const quotePreviewV3Output = quotePreviewV2Output.extend({ presentation: offerPresentation(OFFER_TEMPLATE_VERSION) });
/** quote.preview@4 (@19): the same output with template `r4-sales-offer-es-v2` (a natural closing question). */
export const quotePreviewV4Output = quotePreviewV2Output.extend({ presentation: offerPresentation(OFFER_TEMPLATE_V2) });
/** (@44) The same output with template `r4-sales-offer-es-v3` (the short offer); published as quote.preview@6. */
const quotePreviewShortOutput = quotePreviewV2Output.extend({ presentation: offerPresentation(OFFER_TEMPLATE_V3) });
export type QuotePreviewV3Output = z.infer<typeof quotePreviewV3Output> | z.infer<typeof quotePreviewV4Output> | z.infer<typeof quotePreviewShortOutput>;

/**
 * quote.preview@3 (R4-J3E-C1, sales-production@7 only). quote.preview@2 plus
 * the offer message Sales renders for the snapshot. A preview names content
 * and authorizes nothing: quote.create@5 recomputes the snapshot and the
 * message, and issues only if the message the customer answered is
 * byte-identical to it.
 */
export function quotePreviewV3Capability(deps: { readonly store: Pick<PostgresSalesStore, 'workspace' | 'commercialVersion'>; readonly catalog: CatalogPort; readonly shipping: ShippingService; readonly limits: AutonomousQuoteLimitsV6; readonly now?: () => Date; readonly parity?: QuoteParityGuard | null; readonly eligibility?: CommercialEligibility | null; readonly naturalAcceptance?: boolean; readonly hideStockCounts?: boolean; readonly shortOffer?: boolean }): CapabilityRegistration<QuotePreviewInput, QuotePreviewV3Output> {
  const v2 = quotePreviewV2Capability(deps);
  // (@19) quote.preview@4: the same preview with offer template v2 (a natural closing question, no phrase to copy).
  // The SAME flag selects quote.create@6, so the template rendered here and the one checked at issuance never diverge.
  // (@44) shortOffer (only through quote.preview@6) renders template v3 and selects quote.create@7 the same way.
  const v4 = deps.naturalAcceptance === true;
  const short = v4 && deps.shortOffer === true;
  const template: OfferTemplate = short ? OFFER_TEMPLATE_V3 : v4 ? OFFER_TEMPLATE_V2 : OFFER_TEMPLATE_VERSION;
  return {
    definition: {
      ...v2.definition,
      description: v4
        ? 'Previews the formal quote the current Sales workspace would produce: every selected item with the catalog price for its quantity (tax included), the shipping offer the customer chose (or delivery explicitly excluded), and the net, VAT and gross totals with the Quote owner arithmetic. Takes no arguments: everything comes from the workspace and the owners now. status=blocked lists what prevents a quote; limitBreaches lists autonomy limits it exceeds (it then needs a human). presentation is present only when status=ready and issuable=true; then presentation.offerMessage is the complete offer message, written by Sales: reply to the customer with exactly that text and nothing else (no words before or after it, no character changed). The quote is issued when the customer accepts that offer in their own words; a question or a change request is not an acceptance.'
        : 'Previews the formal quote the current Sales workspace would produce: every selected item with the catalog price for its quantity (tax included), the shipping offer the customer chose (or delivery explicitly excluded), and the net, VAT and gross totals with the Quote owner arithmetic. Takes no arguments: everything comes from the workspace and the owners now. status=blocked lists what prevents a quote; limitBreaches lists autonomy limits it exceeds (it then needs a human). presentation is present only when status=ready and issuable=true; then presentation.offerMessage is the complete offer message, written by Sales: reply to the customer with exactly that text and nothing else (no words before or after it, no character changed). The quote is issued only if the message the customer confirmed is identical to it.',
      version: v4 ? 4 : 3,
    },
    input: quotePreviewInput,
    output: short ? quotePreviewShortOutput : v4 ? quotePreviewV4Output : quotePreviewV3Output,
    ownerValidUntil: (output) => output.evidence.validUntil,
    handler: async (input, context) => {
      const raw = await v2.handler(input, context);
      const preview = deps.hideStockCounts === true ? withoutStockCounts(raw) : raw;
      // Only an issuable quote is offered: with a limit breach there is nothing the customer could confirm.
      if (preview.status !== 'ready' || !preview.issuable || !preview.snapshot || !preview.presentation) return { ...preview, presentation: null };
      const offerMessage = renderOfferMessage(preview.snapshot, preview.presentation.reference, template);
      if (offerMessage.length > OFFER_MESSAGE_MAX_CHARS) {
        return {
          ...preview, status: 'blocked' as const, previewId: null, snapshot: null, limitBreaches: [], issuable: false, presentation: null,
          blockers: [{ code: 'offer_message_too_long', message: `the offer message would exceed ${OFFER_MESSAGE_MAX_CHARS} characters: reduce the number of lines`, details: { characters: offerMessage.length, limit: OFFER_MESSAGE_MAX_CHARS } }],
        };
      }
      // The output schema of this version (v3 or v4) pins the literal template; the registry validates it.
      return { ...preview, presentation: { ...preview.presentation, offerTemplate: template, offerMessage, offerMessageSha256: createHash('sha256').update(offerMessage).digest('hex') } } as QuotePreviewV3Output;
    },
  };
}

/** What the agent reads instead of `offerMessage` when the customer has just answered this same offer. */
const OFFER_ALREADY_ANSWERED =
  'The customer already has this exact offer and their last message answers it: never send it again. If they accept it, propose quote.create with this previewId now; otherwise answer what they wrote.';
const replyFields = { offerMessage: z.string().optional(), offerAlreadyAnswered: z.string().optional() };
/** (ADR-079 F2) quote.preview@5: the @4 output plus `offerMessage`, the offer message at the top level (only with a presentation). */
export const quotePreviewV5Output = quotePreviewV4Output.extend(replyFields);
/** (@44) quote.preview@6: the @5 output with the short offer template v3. */
export const quotePreviewV6Output = quotePreviewShortOutput.extend(replyFields);
export type QuotePreviewV5Output = z.infer<typeof quotePreviewV5Output> | z.infer<typeof quotePreviewV6Output>;

/**
 * (ADR-079 F2, sales-web@31) quote.preview@5 = quote.preview@4 (template v2) whose offer message is also the top-level
 * output field `offerMessage`, declared a message for the requester: a read may ask (`replyWith`) that it be sent, byte
 * for byte, as the reply. Nothing else changes: quote.create still issues only against the message the customer
 * answered, so a changed offer is still refused (offer_not_presented, preview_stale).
 * An offer quote.create would already take as answered is not a message to send again (`replyWith` finds none): on «sí»
 * the agent sometimes reads the preview once more, and the customer received the same offer instead of their quote.
 */
export function quotePreviewV5Capability(deps: Parameters<typeof quotePreviewV3Capability>[0] & { readonly conversation: ConversationThreadReader }): CapabilityRegistration<QuotePreviewInput, QuotePreviewV5Output> {
  const v4 = quotePreviewV3Capability({ ...deps, naturalAcceptance: true });
  // (@44) quote.preview@6: the same capability whose offer message is the short template v3.
  const short = deps.shortOffer === true;
  return {
    definition: {
      ...v4.definition,
      version: short ? 6 : 5,
      description: `${v4.definition.description} offerMessage repeats presentation.offerMessage at the top level, only when presentation is present.${short ? ' The offer message is short: one line per product, the delivery and the total; net, VAT and the conditions are in the issued PDF.' : ''}`,
      messageOutputFields: ['offerMessage'],
    },
    input: quotePreviewInput,
    output: short ? quotePreviewV6Output : quotePreviewV5Output,
    ownerValidUntil: (output) => output.evidence.validUntil,
    handler: async (input, context) => {
      const preview = (await v4.handler(input, context)) as z.infer<typeof quotePreviewV4Output> | z.infer<typeof quotePreviewShortOutput>;
      if (!preview.presentation || !preview.snapshot) return preview;
      const { reference, grossClp, offerMessage } = preview.presentation;
      const thread = await deps.conversation.thread(context.execution.taskId);
      const judge = intentGuardJudge(preview.snapshot.shipping.kind === 'selected' ? 'selected' : 'excluded');
      const answered = locateConfirmation(thread, reference, grossClp, deps.limits.confirmationWindowSeconds, judge).status === 'confirmed';
      return answered ? { ...preview, offerAlreadyAnswered: OFFER_ALREADY_ANSWERED } : { ...preview, offerMessage };
    },
  };
}
