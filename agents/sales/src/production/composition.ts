import { NEXT_STEP_CAPABILITY_ID, nextStepCapability } from '../capabilities/next-step.js';
import { loadSkillCapability } from '../capabilities/load-skill.js';
import { NOTICE_ADDRESS_CAPABILITY_ID, noticeAddressCapability } from '../capabilities/notice-address.js';
import { loadInitiative, SALES_WEB_CONTACT_RULES, salesInitiativeSource } from './initiative.js';
import { initiativeGuide } from './initiative-learning.js';
import { artifactReadMode, startInvitationsPublisher, type ArtifactReader } from './invitations.js';
import { QUOTE_EMAIL_CAPABILITY_ID, quoteEmailCapability } from '../capabilities/quote-email.js';
import { DESK_DOMAIN, DESK_OPPORTUNITY_CAPABILITY_ID, deskOpportunityCapability, deskOpportunityV2Capability, deskOpportunityV3Capability, type DeskIngestConfig, type TaskObservationReader } from '../capabilities/desk-opportunity.js';
import type pg from 'pg';
import type { Logger } from 'pino';
import { DomainError, type CatalogPort, type CheckoutConsentSource, type CheckoutService, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import { identityVerificationSchemaIsCurrent } from '@r4-adapters/identity-verification';
import { WHATSAPP_CHANNEL_ID, WhatsAppCallTranscriptAdapter, WhatsAppInboundAdapter, WhatsAppMediaDownloader, loadWhatsAppCallConfig, WhatsAppOutboundAdapter, describeWhatsAppConfig, loadWhatsAppCloudConfig, type FetchLike, type WhatsAppCloudConfig } from '@r4-adapters/whatsapp-cloud';
import { BrevoReplyNotifier, WEB_CHANNEL_ID, WebInboundAdapter, WebOutboundAdapter, describeWebChannelConfig, describeWebReplyNoticeConfig, loadWebChannelConfig, loadWebReplyNoticeConfig, type WebFetch } from '@r4-adapters/web';
import { STORE_ORDERS_CAPABILITY_ID, STORE_ORDERS_DOMAIN, storeOrdersCapability, type StoreOrdersDeps } from '../capabilities/customer-store-orders.js';
import { INCOMING_CAPABILITY_ID, INCOMING_DOMAIN, incomingCapability, type IncomingSources } from '../capabilities/catalog-incoming.js';
import { CapabilityRegistry, type CapabilityRegistration } from '@r4/capability-runtime';
import { LOAD_SKILL_CAPABILITY_ID, systemClock, type Clock, type Principal } from '@r4/contracts';
import type { SkillSetReader } from '@r4/context-compiler';
import type { ModelProvider } from '@r4/model-gateway';
import {
  AutonomyControls,
  DeliveryStateContextSource,
  PriorConversationContextSource,
  assertProductionComposition,
  assertProductionMode,
  capabilityAvailability,
  guardProductionWrites,
  profileLabel,
  type ContactMode,
  type ContactSource,
  type ConversationLane,
  type ConversationTaskFactory,
  type MediaPerception,
  type ProductionCompositionReport,
  type ProductionProfile,
  type ProductionConfig,
  type ProductionSecrets,
  type ProductionStore,
  type ReplyNoticeStore,
} from '@r4/live-ops';
import type { WorkerBindings } from '@r4/worker';
import type { GatewayBindings } from '@r4/channel-gateway';
import { workspaceCapability } from '../capabilities/workspace.js';
import { SALES_AGENT_ID, SALES_TASK_TYPE, AUTONOMOUS_QUOTE_CAPABILITY_IDS, CAPABILITY_IDS } from '../ids.js';
import { SALES_ROOT_GOAL } from '../goal.js';
import { SalesWorkspaceContextSource } from '../workspace/context-source.js';
import { SalesQuoteRecoveryContextSource } from '../workspace/quote-recovery-source.js';
import { SalesStoreKnowledgeContextSource, type StoreKnowledgeRead } from '../workspace/store-knowledge-source.js';
import { SalesTeamHoursContextSource } from '../workspace/team-hours-source.js';
import { SALES_QUOTE_LANE_V22_PROFILE_LABEL } from './profile-v22.js';
import { SALES_QUOTE_LANE_V23_PROFILE_LABEL, SALES_STOCK_COUNT_PROFILES } from './profile-v23.js';
import { SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_QUOTE_LANE_V24_PROFILE_LABEL } from './profile-v24.js';
import { SALES_QUOTE_LANE_V25_PROFILE_LABEL } from './profile-v25.js';
import { SALES_QUOTE_LANE_V26_PROFILE_LABEL } from './profile-v26.js';
import { SALES_QUOTE_LANE_V27_PROFILE_LABEL } from './profile-v27.js';
import { SALES_DESK_SIGNALS_PROFILES, SALES_QUOTE_LANE_V28_PROFILE_LABEL } from './profile-v28.js';
import { SALES_QUOTE_LANE_V29_PROFILE_LABEL } from './profile-v29.js';
import { SALES_QUOTE_LANE_V30_PROFILE_LABEL } from './profile-v30.js';
import { SALES_QUOTE_LANE_V31_PROFILE_LABEL, SALES_STORE_KNOWLEDGE_PROFILES } from './profile-v31.js';
import { SALES_NEXT_VERSION_PROFILES, SALES_QUOTE_LANE_V32_PROFILE_LABEL } from './profile-v32.js';
import { salesConsultationExpiry } from './service-hours.js';
import { PostgresSalesStore } from '../workspace/store.js';
import { SALES_DOMAINS } from './profile.js';
import { isAutonomousQuoteProfile } from './profile-v5.js';
import { isConfirmedIntentProfile } from './profile-v6.js';
import { isDeterministicOfferProfile } from './profile-v7.js';
import { SALES_PRODUCTION_PROFILES, isCustomerIdentityProfile, salesActionPolicyFor, salesProductionAgentVersion, salesProductionProfile } from './profile-v8.js';
import { composeSyntheticCustomerCapabilities, composeSyntheticIdentityVerificationCapabilities } from '../capabilities/customer-synthetic.js';
import { GATEWAY_ONLY_ENV, salesGatewayInspection } from './gateway-identity.js';
import { SALES_IMAGE_PERCEPTION_INSTRUCTIONS, SALES_TRANSCRIPTION_PROMPT, SalesMediaPerceiver } from './media-perception.js';
import { salesHumanRequestNotice, salesRunFailureNotice } from './service-hours.js';
import { configuredMediaPerception } from '../model.js';
import { catalogCapabilities, catalogProductsContextCapability, type StoreStockRead } from '../capabilities/catalog.js';
import { storeStockRead } from '../capabilities/store-stock.js';
import { withWebProgress, type WebProgressReporter } from './web-progress.js';
import { loadWebBudget, ntfyBudgetNotifier, startWebBudgetReporter } from './web-budget.js';
import { F1_COMMERCIAL_POLICY_V2_VERSION, F1_COMMERCIAL_POLICY_VERSION, type CommercialEligibility } from '../capabilities/commercial-snapshot.js';
import { F1_COMMERCIAL_POLICY_V3_VERSION } from '../capabilities/promotion-policy.js';
import { shippingCapability } from '../capabilities/shipping.js';
import { quoteCreateV2Capability } from '../capabilities/quote-v2.js';
import { quoteCreateV3Capability } from '../capabilities/quote-v3.js';
import { quotePreviewCapability, quotePreviewV2Capability, quotePreviewV3Capability, quotePreviewV5Capability } from '../capabilities/quote-preview.js';
import { quoteCreateV4Capability } from '../capabilities/quote-v4.js';
import { quoteCreateV5Capability, quoteWritesBlockedError } from '../capabilities/quote-v5.js';
import { workspaceCapabilityV2 } from '../capabilities/workspace-v2.js';
import type { AutonomousQuoteLimits, AutonomousQuoteLimitsV6 } from '../capabilities/autonomy-limits.js';
import { assertQuoteParityConfigured, type QuoteParityGuard } from '../capabilities/parity-guard.js';
import { SALES_CANARY_ONLY_PROFILES, assertF1CanaryLimits, isF1CanaryProfile } from './profile-v12.js';
import { SALES_LANE_PROFILES, isCheckoutLaneProfile, isQuoteLaneProfile, isSalesLaneProfile } from './profile-v15.js';
import { SALES_QUOTE_LANE_V17_PROFILE_LABEL, SALES_VARIANT_AVAILABILITY_PROFILES } from './profile-v17.js';
import { SALES_QUOTE_DOCUMENT_PROFILES, SALES_QUOTE_LANE_V18_PROFILE_LABEL } from './profile-v18.js';
import { SALES_F1_SHIPPING_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES } from './profile-v19.js';
import { SALES_QUOTE_LANE_V21_PROFILE_LABEL } from './profile-v21.js';
import { quoteDocumentDelivery } from '../capabilities/quote-document.js';
import { SALES_BRIDGE_CODE_PATTERN, SALES_CONTACT_RULES, SALES_OPT_OUT, SALES_QUOTE_OPT_OUT_LINE, salesQuoteFollowUpSource } from './contact.js';
import { loadInterestFollowUp, salesInterestFollowUpSource, salesObservedContact } from './interest-follow-up.js';
import { SALES_FEEDBACK_REPLIES, contactSources, loadWhatsAppSatisfaction, salesSatisfactionSource } from './satisfaction.js';
import { catalogDiscoverCapability } from '../capabilities/catalog-discover.js';
import { catalogSetComplementsCapability } from '../capabilities/catalog-set-complements.js';
import { catalogBuildStepCapability, catalogReplacementsCapability, graphReader, signedUpgradeOf, type GraphSource } from '../capabilities/catalog-build-step.js';
import { catalogWithFacts, type ProductFactsSource } from './product-facts.js';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { checkoutPurchaseStatusCapability, checkoutRequestLinkCapability, checkoutStartPurchaseCapability } from '../capabilities/checkout.js';
import { SALES_SHORT_OFFER_PROFILES, SALES_STORE_STOCK_PROFILES, SALES_TEAM_HOURS_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES, isSalesWebProfile, salesBadRatingFrame, salesWebAgentVersion, salesWebProfile } from './profile-web.js';
import { LANE_CAPABILITY_IDS, SALES_WEB_AGENT_ID } from '../ids.js';
import { MetaInboundAdapter, MetaOutboundAdapter, describeMetaChannelConfig, loadMetaChannelConfig, type MetaFetch, type MetaSurface } from '@r4-adapters/meta';
import { SALES_META_PROFILES, isSalesMetaProfile, salesMetaAgentOf, salesMetaProfile } from './profile-meta.js';
import { SALES_RETENTION } from './retention.js';

/** (ADR-046) The agent (identity and pinned definition version) a Sales profile runs: `sales-web@N` for web profiles, `sales@vN` otherwise. */
export function salesAgentOf(profile: ProductionProfile): { readonly agentId: string; readonly version: number } {
  const web = salesWebAgentVersion(profile);
  const meta = salesMetaAgentOf(profile);
  if (meta !== null) return meta;
  return web === null ? { agentId: SALES_AGENT_ID, version: salesProductionAgentVersion(profile) } : { agentId: SALES_WEB_AGENT_ID, version: web };
}

/** Who opens production Sales conversations: the channel ingress (a platform service, never the model). */
export const SALES_CHANNEL_INGRESS: Principal = { kind: 'service', ref: 'sales-channel-ingress' };

/**
 * A Catalog port for a deployment where Catalog is UNAVAILABLE: every call is
 * refused before any effect, classified like an owner outage. It exists only
 * because the (internal) workspace capability validates product ids against
 * Catalog; with it, selections are refused honestly instead of accepted
 * against fixture data.
 */
export const UNAVAILABLE_CATALOG: CatalogPort & { readonly bindingKind: 'unavailable' } = Object.freeze({
  bindingKind: 'unavailable' as const,
  search: unavailableCatalog,
  getProductContext: unavailableCatalog,
  getItemContext: unavailableCatalog,
});

function unavailableCatalog(): Promise<never> {
  return Promise.reject(new DomainError('temporarily_unavailable', 'catalog_unavailable', 'the catalog is not available in this deployment'));
}

export interface SalesProductionWorkerOptions {
  readonly pool: pg.Pool;
  /** (ADR-058 G5b) Facts answered in R4 for products, added to each product sheet Pesín reads; absent: the sheets alone. */
  readonly productFacts?: Pick<ProductFactsSource, 'of'>;
  /** (ADR-058 G5) The owner-signed store graph the web tools read; absent: the exported file R4_EXP_GRAPH_FILE. */
  readonly storeGraph?: GraphSource;
  /** (ADR-076) Reads the signed store knowledge entries (the deployment binds it to Core's knowledge entries); required by the knowledge profiles, ignored by every other. */
  readonly storeKnowledge?: StoreKnowledgeRead;
  /** (ADR-085) The skill sets in force, for a profile that grants skills.load; absent: it runs with its definition's instructions. */
  readonly skillSets?: SkillSetReader;
  /** The durable production store (autonomy controls, delivery state), composed by the deployment. */
  readonly store: ProductionStore;
  readonly production: { readonly config: ProductionConfig };
  readonly modelProvider: ModelProvider;
  readonly logger: Logger;
  readonly clock?: Clock;
  /** The catalog-service binding; required when the selected profile makes Catalog REAL (v2). */
  readonly catalog?: CatalogPort & { readonly bindingKind: string };
  /** (ADR-046) Where a web profile reports what it is reading while it works (the store chat shows it). Ignored by any other profile. */
  readonly webProgress?: WebProgressReporter;
  /** (ADR-045) Catalog V2 Discover; required when the selected profile is a lane profile (@13), ignored otherwise. */
  readonly catalogDiscover?: CatalogDiscoverPort;
  /** The pc-carrier binding (ProductionShippingAdapter); required when the selected profile makes Shipping REAL (v3). */
  readonly shipping?: ShippingService & { readonly bindingKind: string };
  /** The Quote V2 binding (QuoteV2HttpClient); required when the selected profile makes Quote REAL (v4). */
  readonly quotes?: QuoteV2Service & { readonly bindingKind: string };
  /** (R4-J3E) The configured limits of autonomous issuance; required when the selected profile issues quotes autonomously (v5; v6 also needs the total-units limit and the confirmation window). */
  readonly autonomousQuoteLimits?: AutonomousQuoteLimits | AutonomousQuoteLimitsV6;
  /** (R4-J5 F1, P-1) The parity-verified SKU set for autonomous quotes (R4_QUOTE_PARITY_*); applied to the deterministic-offer path (v7 lineage) when given. The F1 profile gate must require it. */
  readonly quoteParity?: QuoteParityGuard | null;
  /** Catalog descriptive freshness (R4_SALES_CATALOG_DESCRIPTIVE_WINDOW_SECONDS): null or absent = off; see workspace/catalog-descriptive.ts. */
  readonly catalogDescriptiveWindowMs?: number | null;
  /** (F1-COMMERCIAL-POLICY-v3) Promotional prices that outlast the quote may be quoted (@19 to @26 only; default off). */
  readonly promotionalQuotes?: boolean;
  /** (M3) R4_SALES_QUOTE_RECOVERY=enabled: the conversation's earlier quotes with their current Quote V2 state enter the context (profiles with a REAL Quote; default off). */
  readonly quoteRecovery?: boolean;
  /** (R4-J5 F1) Set only by the isolated canary runtime: it may also compose canary-only profiles (@12). A production worker never sets it. */
  readonly canary?: boolean;
  /** (R4 Checkout, R-1) The Checkout sandbox-purchase binding (CheckoutHttpClient); required when the selected profile composes Checkout (@15). */
  readonly checkout?: CheckoutService & { readonly bindingKind: string };
  /** (R4 Checkout, R-3) Where the purchase-consent artifact comes from; required by @15. Sandbox only: SandboxConsentDirectory (R4 never signs). */
  readonly checkoutConsent?: CheckoutConsentSource;
  /** (ADR-062 O1) The sales desk ingest (loadDeskIngestConfig: R4_DESK_INGEST_URL, R4_DESK_INGEST_KEY); required when the profile records opportunities (sales-web@21). */
  readonly deskIngest?: DeskIngestConfig & { readonly fetch?: (url: string, init: RequestInit) => Promise<Response> };
  /** (ADR-062) The task observations (PostgresObservationStore) desk.opportunity.record@2 computes the buying signals from; required by SALES_DESK_SIGNALS_PROFILES. */
  readonly taskObservations?: TaskObservationReader;
  /** (ADR-081 N2) Where channel.notice_address.set records the address; absent (notice off): the capability refuses and the agent never promises the notice. */
  readonly replyNotices?: Pick<ReplyNoticeStore, 'setNoticeAddress'>;
  /** (ADR-084) Customer Profile's store orders (StoreOrdersHttpClient); required when the selected profile grants customer.store_orders. */
  readonly storeOrders?: StoreOrdersDeps['orders'];
  /** (ADR-066) Master's import list and the presale catalog (incomingSources); required when the selected profile grants catalog.incoming. */
  readonly incoming?: IncomingSources;
  /** (R4-J4-R4) The R4_CUSTOMER_* configuration of the worker; required when the selected profile composes Customer and identity verification (v8). */
  readonly customer?: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
    /** (R4-J4-R5 preparation) The isolated canary's closed test-host allowlist. The production CLI never sets it. */
    readonly allowedHosts?: readonly string[];
  };
}

/** The Sales production profile the deployment declared, or a refusal (nothing is defaulted). */
export function selectedSalesProductionProfile(config: ProductionConfig, options: { readonly canary?: boolean; readonly lane?: boolean; readonly web?: boolean } = {}): ProductionProfile {
  const profile =
    salesProductionProfile(config.policyProfile) ??
    (options.canary ? (SALES_CANARY_ONLY_PROFILES.find((p) => profileLabel(p) === config.policyProfile) ?? null) : null) ??
    // (ADR-045) A lane profile is selected only by a production worker; a gateway serves it as its lane, never as its main profile.
    (options.lane ? (SALES_LANE_PROFILES.find((p) => profileLabel(p) === config.policyProfile) ?? null) : null) ??
    // (ADR-046) A web profile is selected by a worker or by the web gateway, never by the WhatsApp gateway.
    (options.web ? salesWebProfile(config.policyProfile) : null) ??
    // (ADR-060) A Meta direct-messages profile is selected by a worker or by the Meta gateway only.
    (options.web ? salesMetaProfile(config.policyProfile) : null);
  if (!profile) throw new Error(`refusing production composition: R4_PROD_POLICY_PROFILE=${config.policyProfile} is not a Sales production profile (${SALES_PRODUCTION_PROFILES.map(profileLabel).join(', ')})`);
  return profile;
}

export interface SalesProductionWorker {
  readonly bindings: WorkerBindings;
  readonly report: ProductionCompositionReport;
  readonly controls: AutonomyControls;
}

/** (ADR-062 O1) The channels the sales desk ingest accepts (its contract). */
const DESK_CHANNELS: readonly string[] = Object.freeze(['whatsapp', 'web', 'instagram', 'facebook']);

/**
 * Production composition of the Sales worker (R4-I). Same pack, same
 * instructions, same kernel/runtimes as F–H: production only changes what is
 * plugged into the worker's public seams —
 *   capabilities  only those the profile makes AVAILABLE (UNAVAILABLE owners' capabilities are not registered)
 *   actionPolicy  SALES_PRODUCTION_ACTION_POLICY (R4-D governs every proposal); v5–v7:
 *                 SALES_PRODUCTION_AUTONOMOUS_ACTION_POLICY (ADR-034)
 *   quote writes  v7 only: Quote V2 createAndIssue behind the kill switch (killSwitchGuardedQuotes)
 *   admission     the durable kill switch, asked before every claim
 *   context       + the delivery state of earlier responses (honest: sent ≠ received)
 *   presence      production mode + the profile version (execution-contract compatibility)
 * and refuses to compose unless production is proven, the profile is the
 * declared one, and every registered capability is available.
 */
export function composeSalesProductionWorker(options: SalesProductionWorkerOptions): SalesProductionWorker {
  const config = assertProductionMode(options.production.config);
  const profile = selectedSalesProductionProfile(config, { canary: options.canary === true, lane: true, web: true });
  const clock = options.clock ?? systemClock;
  const sales = new PostgresSalesStore(options.pool);
  const controls = new AutonomyControls({ store: options.store, logger: options.logger });
  const capabilities = new CapabilityRegistry();
  // (ADR-046) A web profile's reads also say what they are doing, for the store chat; any other profile's are untouched.
  const webProgress = isSalesWebProfile(profile) ? options.webProgress : undefined;
  const progress = <I, O>(registration: CapabilityRegistration<I, O>): CapabilityRegistration<I, O> => (webProgress ? withWebProgress(registration, webProgress) : registration);
  // Catalog is bound only when the profile makes it REAL (v2); otherwise every call is refused honestly.
  const catalogReal = profile.domains[SALES_DOMAINS.catalog]?.status === 'REAL';
  if (catalogReal && (!options.catalog || options.catalog.bindingKind === UNAVAILABLE_CATALOG.bindingKind)) {
    throw new Error(`refusing production composition: ${profileLabel(profile)} binds Catalog REAL but no catalog-service binding was provided (R4_CATALOG_*)`);
  }
  // (ADR-078 D1/D2) This version reads only the owner-signed store graph (never the exported file): its build reads and
  // the signed higher model come from it. Without it the profile does not compose (fails closed).
  const nextVersion = SALES_NEXT_VERSION_PROFILES.has(profileLabel(profile));
  if (nextVersion && (!catalogReal || !options.storeGraph || typeof options.storeGraph === 'string')) throw new Error(`refusing production composition: ${profileLabel(profile)} reads the signed store graph but none was loaded`);
  // (ADR-058 G5b) A product sheet carries the facts a person answered in R4 for fields the store does not declare yet.
  const catalog: CatalogPort = catalogReal ? (options.productFacts ? catalogWithFacts(options.catalog!, options.productFacts) : options.catalog!) : UNAVAILABLE_CATALOG;
  // (R4-J3E) v5 records the customer's shipping choice and quote request (workspace.update@2, which re-quotes Shipping); v1–v4 keep version 1.
  const autonomousQuotes = isAutonomousQuoteProfile(profile);
  if (capabilityAvailability(profile, CAPABILITY_IDS.workspaceUpdate).available && !autonomousQuotes) {
    capabilities.registerWrite(workspaceCapability({ store: sales, catalog, clock }));
  }
  // (ADR-087) One copy of the store's levels for the product reads and the arrivals read.
  const storeStock = storeStockOf(profile, options);
  if (catalogReal) {
    // READ capabilities offered to the model; they execute through the CapabilityInvoker only.
    // (F1-COMMERCIAL-POLICY-v3) Under an F1 policy, a discounted product says whether its promotional price can be quoted.
    const commercial = salesCommercialEligibility(profile, options.promotionalQuotes === true);
    const signedGraph = nextVersion ? graphReader(options.storeGraph!) : null;
    const productReads = { variantAvailability: SALES_VARIANT_AVAILABILITY_PROFILES.has(profileLabel(profile)) || isSalesWebProfile(profile) || isSalesMetaProfile(profile), stockCount: SALES_STOCK_COUNT_PROFILES.has(profileLabel(profile)), promotions: commercial ? { eligibility: commercial, now: () => clock.now() } : null, ...(signedGraph ? { upgrades: (key: string) => signedUpgradeOf(signedGraph(), key) } : {}), ...storeStock };
    const [catalogSearch, productContext] = catalogCapabilities(catalog, productReads);
    capabilities.register(progress(catalogSearch));
    capabilities.register(progress(productContext));
    // (sales-web@24) Several products in one call, each read exactly as the single read above reads it.
    if (capabilityAvailability(profile, LANE_CAPABILITY_IDS.catalogProductsContext).available) capabilities.register(progress(catalogProductsContextCapability(catalog, productReads)));
  }
  // (ADR-045) The lane profile reads Catalog V2 Discover; it never composes without it. (ADR-046) Nor does a web profile.
  if (isSalesLaneProfile(profile) || isSalesWebProfile(profile) || isSalesMetaProfile(profile)) {
    // A port whose Discover key (or V2 source) is missing would compose and then fail every call: refuse at start.
    if (!catalogReal || !options.catalogDiscover?.discoverConfigured) throw new Error(`refusing production composition: ${profileLabel(profile)} requires Catalog V2 Discover (R4_CATALOG_V2_* and R4_CATALOG_V2_DISCOVER_API_KEY)`);
    capabilities.register(progress(catalogDiscoverCapability(options.catalogDiscover)));
  }
  // The store graph (product relations) behind the web tools: one source, read here only. (ADR-058 G5) The owner-signed
  // version the worker loaded and refreshes; when nothing is signed yet, the exported file named by R4_EXP_GRAPH_FILE.
  const storeGraph = (): GraphSource => {
    const graph = options.storeGraph ?? process.env.R4_EXP_GRAPH_FILE;
    if (!catalogReal || !graph) throw new Error(`refusing production composition: ${profileLabel(profile)} requires a REAL Catalog and the store graph (a signed version, or R4_EXP_GRAPH_FILE)`);
    return graph;
  };
  // Their progress (what they found and filtered) goes to the store chat as the build step's own report (web only).
  const buildProgress = webProgress ? (taskId: string, detail: string, products?: readonly string[]) => webProgress.report(taskId, 'build', detail, products) : undefined;
  if (capabilityAvailability(profile, LANE_CAPABILITY_IDS.catalogSetComplements).available) {
    capabilities.register(progress(catalogSetComplementsCapability(catalog, storeGraph())));
  }
  if (capabilityAvailability(profile, LANE_CAPABILITY_IDS.catalogBuildStep).available) {
    capabilities.register(catalogBuildStepCapability(catalog, storeGraph(), buildProgress));
  }
  if (capabilityAvailability(profile, LANE_CAPABILITY_IDS.catalogReplacements).available) {
    capabilities.register(catalogReplacementsCapability(catalog, storeGraph(), buildProgress));
  }
  // Shipping is bound only when the profile makes it REAL (v3): the pc-carrier HTTP adapter, never a fixture.
  // Its order basis reads Catalog, so a REAL Shipping without a REAL Catalog is refused too.
  const shippingReal = profile.domains[SALES_DOMAINS.shipping]?.status === 'REAL';
  if (shippingReal) {
    if (!options.shipping || options.shipping.bindingKind !== 'http') {
      throw new Error(`refusing production composition: ${profileLabel(profile)} binds Shipping REAL but no pc-carrier binding was provided (R4_SHIPPING_*)`);
    }
    if (!catalogReal) throw new Error(`refusing production composition: ${profileLabel(profile)} binds Shipping REAL without a REAL Catalog (the order basis reads Catalog)`);
    if (capabilityAvailability(profile, CAPABILITY_IDS.shippingQuote).available) capabilities.register(progress(shippingCapability(options.shipping, catalog)));
  }
  // Quote is bound only when the profile makes it REAL (v4): the Quote V2 HTTP adapter, never a fixture.
  // quote.create@2 verifies the approved snapshot against Catalog and Shipping, so both must be REAL too.
  const quoteReal = profile.domains[SALES_DOMAINS.quote]?.status === 'REAL';
  if (quoteReal) {
    if (!options.quotes || options.quotes.bindingKind !== 'http') {
      throw new Error(`refusing production composition: ${profileLabel(profile)} binds Quote REAL but no Quote V2 binding was provided (R4_QUOTE_*)`);
    }
    if (!catalogReal || !shippingReal || !options.shipping) throw new Error(`refusing production composition: ${profileLabel(profile)} binds Quote REAL without REAL Catalog and Shipping (the commercial snapshot is verified against both)`);
    if (autonomousQuotes) {
      // (R4-J3E, ADR-034) Autonomous issuance: the commercial snapshot (READ) and quote.create@3, gated by configured limits.
      const limits = options.autonomousQuoteLimits;
      if (!limits) throw new Error(`refusing production composition: ${profileLabel(profile)} issues quotes autonomously but no autonomous quote limits were configured (R4_AUTONOMOUS_QUOTE_*)`);
      capabilities.registerWrite(workspaceCapabilityV2({ store: sales, catalog, shipping: options.shipping, clock }));
      if (isConfirmedIntentProfile(profile)) {
        // (R4-J3E-B, ADR-035) v6: the customer's confirmation is read from the conversation the platform recorded (ProductionStore.thread).
        if (!isV6Limits(limits)) throw new Error(`refusing production composition: ${profileLabel(profile)} needs the total-units limit and the confirmation window (R4_AUTONOMOUS_QUOTE_MAX_TOTAL_UNITS, R4_AUTONOMOUS_QUOTE_CONFIRMATION_WINDOW_SECONDS)`);
        if (isDeterministicOfferProfile(profile)) {
          // (R4-J3E-C1) v7: the offer message is rendered by Sales and must be presented exactly; Quote V2 writes stop with the kill switch.
          // (F1 concurrency) At most ONE Quote V2 issuance in flight across every worker of the deployment: the shared
          // PostgreSQL advisory lock wraps the kill-switch guard, so the switch is re-read after the wait.
          const quotes = salesQuotePort(profile, options.quotes, controls, options.pool, options.logger);
          // (R4-J5 F1, P-1) A profile that requires the parity-verified set never composes quote.create without it; the evidence in use is logged.
          assertQuoteParityConfigured(profileLabel(profile), options.quoteParity);
          // (R4-J5 F1) The F1 canary, and the quote lane @14, run within the owner-approved canary limits, never looser.
          if (isF1CanaryProfile(profile) || isQuoteLaneProfile(profile) || SALES_WEB_QUOTE_PROFILES.has(profileLabel(profile))) assertF1CanaryLimits(limits, profileLabel(profile));
          if (options.quoteParity) options.logger.info({ quoteParity: { profile: profileLabel(profile), fingerprint: options.quoteParity.fingerprint, items: options.quoteParity.items, maxAgeSeconds: options.quoteParity.maxAgeSeconds } }, 'sales quote parity evidence configured');
          // (ADR-079 F2) A reply-first profile: the offer message is declared a message for the requester (quote.preview@5),
          // the issued quoteNumber referenceable by a later action ($from), and a failed email delivery is a failure (quote.email@2).
          const replyFirst = SALES_WEB_REPLY_FIRST_PROFILES.has(profileLabel(profile));
          if (capabilityAvailability(profile, AUTONOMOUS_QUOTE_CAPABILITY_IDS.quotePreview).available) {
            const previewDeps = { store: sales, catalog, shipping: options.shipping, limits, now: () => clock.now(), parity: options.quoteParity ?? null, eligibility: salesCommercialEligibility(profile, options.promotionalQuotes === true), naturalAcceptance: SALES_INTENT_ACCEPTANCE_PROFILES.has(profileLabel(profile)), hideStockCounts: SALES_STOCK_COUNT_PROFILES.has(profileLabel(profile)), shortOffer: SALES_SHORT_OFFER_PROFILES.has(profileLabel(profile)) };
            if (replyFirst) capabilities.register(quotePreviewV5Capability({ ...previewDeps, conversation: options.store }));
            else capabilities.register(quotePreviewV3Capability(previewDeps));
          }
          if (capabilityAvailability(profile, CAPABILITY_IDS.quoteCreate).available) capabilities.registerWrite(withReferenceable(replyFirst, quoteCreateV5Capability({ store: sales, quotes, catalog, shipping: options.shipping, limits, conversation: options.store, admission: controls, now: () => clock.now(), parity: options.quoteParity ?? null, eligibility: salesCommercialEligibility(profile, options.promotionalQuotes === true), documents: SALES_QUOTE_DOCUMENT_PROFILES.has(profileLabel(profile)) ? quoteDocumentDelivery(options.store, options.logger, config.contactMode && profile.channel.id === WHATSAPP_CHANNEL_ID ? SALES_QUOTE_OPT_OUT_LINE : null) : null, naturalAcceptance: SALES_INTENT_ACCEPTANCE_PROFILES.has(profileLabel(profile)), shortOffer: SALES_SHORT_OFFER_PROFILES.has(profileLabel(profile)), requireCustomerEmail: SALES_WEB_EMAIL_REQUIRED_PROFILES.has(profileLabel(profile)) })));
          // (ADR-057 C4) The issued quote's PDF by email, through the same kill-switch-guarded Quote port.
          if (capabilityAvailability(profile, QUOTE_EMAIL_CAPABILITY_ID).available) capabilities.registerWrite(quoteEmailCapability({ store: sales, quotes, conversation: options.store, failedDeliveryFails: replyFirst }));
        } else {
          if (capabilityAvailability(profile, AUTONOMOUS_QUOTE_CAPABILITY_IDS.quotePreview).available) capabilities.register(quotePreviewV2Capability({ store: sales, catalog, shipping: options.shipping, limits, now: () => clock.now() }));
          if (capabilityAvailability(profile, CAPABILITY_IDS.quoteCreate).available) capabilities.registerWrite(quoteCreateV4Capability({ store: sales, quotes: options.quotes, catalog, shipping: options.shipping, limits, conversation: options.store, now: () => clock.now() }));
        }
      } else {
        if (capabilityAvailability(profile, AUTONOMOUS_QUOTE_CAPABILITY_IDS.quotePreview).available) capabilities.register(quotePreviewCapability({ store: sales, catalog, shipping: options.shipping, limits, now: () => clock.now() }));
        if (capabilityAvailability(profile, CAPABILITY_IDS.quoteCreate).available) capabilities.registerWrite(quoteCreateV3Capability({ store: sales, quotes: options.quotes, catalog, shipping: options.shipping, limits, now: () => clock.now() }));
      }
    } else if (capabilityAvailability(profile, CAPABILITY_IDS.quoteCreate).available) {
      capabilities.registerWrite(quoteCreateV2Capability({ store: sales, quotes: options.quotes, catalog, shipping: options.shipping, now: () => clock.now() }));
    }
  } else if (autonomousQuotes) {
    throw new Error(`refusing production composition: ${profileLabel(profile)} issues quotes autonomously without a REAL Quote domain`);
  }
  // (R4 Checkout, contract R-2/R-4) @15: Checkout sandbox-purchase; its commands behind the kill switch; the link goes out as a platform notice.
  const checkoutReal = isCheckoutLaneProfile(profile);
  if (checkoutReal) {
    if (!options.checkout || options.checkout.bindingKind !== 'http') throw new Error(`refusing production composition: ${profileLabel(profile)} binds Checkout but no Checkout binding was provided (R4_CHECKOUT_*)`);
    if (!options.checkoutConsent) throw new Error(`refusing production composition: ${profileLabel(profile)} requires a purchase-consent source (contract R-3: R4_CHECKOUT_SBX_CONSENT_DIR, artifacts from Checkout's test tooling); R4 never signs consent`);
    if (!quoteReal || !options.quotes) throw new Error(`refusing production composition: ${profileLabel(profile)} binds Checkout without a REAL Quote domain`);
    const deps = { store: sales, checkout: killSwitchGuardedCheckout(options.checkout, controls, options.logger), quotes: options.quotes, consent: options.checkoutConsent, conversation: options.store, notices: options.store, now: () => clock.now() };
    capabilities.registerWrite(checkoutStartPurchaseCapability(deps));
    capabilities.registerWrite(checkoutRequestLinkCapability(deps));
    capabilities.register(checkoutPurchaseStatusCapability(deps));
  }
  // (ADR-076) The signed store knowledge: only the knowledge profiles compose it (their bases compose exactly as before).
  const storeKnowledge = SALES_STORE_KNOWLEDGE_PROFILES.has(profileLabel(profile));
  if (storeKnowledge && !options.storeKnowledge) throw new Error(`refusing production composition: ${profileLabel(profile)} reads the signed store knowledge but no knowledge read was provided`);
  // (ADR-062 O1) The sales desk ingest: a profile that declares desk.opportunity.record never composes without it.
  const deskReal = capabilityAvailability(profile, DESK_OPPORTUNITY_CAPABILITY_ID).available;
  if (deskReal) {
    if (!options.deskIngest) throw new Error(`refusing production composition: ${profileLabel(profile)} records opportunities in the sales desk but no desk ingest was configured (R4_DESK_INGEST_URL, R4_DESK_INGEST_KEY)`);
    const deskDeps = { desk: options.deskIngest, store: sales, quotes: quoteReal ? options.quotes! : null, bindings: options.store, profileChannel: profile.channel.id, channels: DESK_CHANNELS, ...(options.deskIngest.fetch ? { fetch: options.deskIngest.fetch } : {}) };
    if (SALES_DESK_SIGNALS_PROFILES.has(profileLabel(profile))) {
      // (ADR-062) @2: the buying signals come from the task's recorded observations, never from the model.
      if (!options.taskObservations) throw new Error(`refusing production composition: ${profileLabel(profile)} records opportunity signals but no task observation reader was provided`);
      // (ADR-078 D5) @3: plus the topic of a consultation or a handoff (the sales desk must accept version 3 first).
      if (nextVersion) capabilities.registerWrite(deskOpportunityV3Capability({ ...deskDeps, observations: options.taskObservations }));
      else capabilities.registerWrite(deskOpportunityV2Capability({ ...deskDeps, observations: options.taskObservations }));
    } else capabilities.registerWrite(deskOpportunityCapability(deskDeps));
  }
  // (ADR-081 N2) The contact's notice address, accepted only when they wrote it in this conversation.
  if (capabilityAvailability(profile, NOTICE_ADDRESS_CAPABILITY_ID).available) capabilities.registerWrite(noticeAddressCapability({ conversation: options.store, notices: options.replyNotices ?? null }));
  // (ADR-086) The conversation's next step: a note the initiative source reads.
  if (capabilityAvailability(profile, NEXT_STEP_CAPABILITY_ID).available) capabilities.registerWrite(nextStepCapability());
  // (ADR-085) The agent may ask for a skill of its set the platform did not load.
  const skills = capabilityAvailability(profile, LOAD_SKILL_CAPABILITY_ID).available;
  if (skills) capabilities.register(loadSkillCapability({ sets: options.skillSets ?? null, name: salesAgentOf(profile).agentId, now: () => clock.now() }));
  const storeOrders = composeStoreOrders(profile, options, capabilities);
  const incoming = composeIncoming(profile, options, capabilities, storeStock);
  // (R4-J4-R4) v8: the Customer reads and the identity verification; every other profile leaves Customer UNAVAILABLE.
  const customerIdentity = isCustomerIdentityProfile(profile);
  if (customerIdentity) composeCustomerIdentity(profile, options, capabilities);
  // Customer (before v8, and Catalog under v1, Shipping under v1/v2, Quote under v1–v3) are UNAVAILABLE: their capabilities are deliberately not registered.
  const report = assertProductionComposition(
    profile,
    [
      { domain: SALES_DOMAINS.workspace, bindingKind: 'internal' },
      { domain: SALES_DOMAINS.catalog, bindingKind: catalogReal ? 'real' : UNAVAILABLE_CATALOG.bindingKind },
      ...(shippingReal ? [{ domain: SALES_DOMAINS.shipping, bindingKind: 'real' as const }] : []),
      ...(quoteReal ? [{ domain: SALES_DOMAINS.quote, bindingKind: 'real' as const }] : []),
      ...(customerIdentity ? [{ domain: SALES_DOMAINS.customer, bindingKind: 'real' as const }, { domain: SALES_DOMAINS.identity, bindingKind: 'real' as const }] : []),
      ...(checkoutReal ? [{ domain: SALES_DOMAINS.checkout, bindingKind: 'real' as const }] : []),
      ...(deskReal ? [{ domain: DESK_DOMAIN, bindingKind: 'real' as const }] : []),
      ...(storeOrders ? [{ domain: STORE_ORDERS_DOMAIN, bindingKind: 'real' as const }] : []),
      ...(incoming ? [{ domain: INCOMING_DOMAIN, bindingKind: 'real' as const }] : []),
    ],
    capabilities.list().map((c) => c.capabilityId),
  );
  if (options.catalogDescriptiveWindowMs) options.logger.info({ catalogDescriptiveWindowMs: options.catalogDescriptiveWindowMs }, 'sales catalog descriptive freshness on (price and stock keep the owner validity)');
  return {
    report,
    controls,
    bindings: {
      modelProvider: options.modelProvider,
      capabilities,
      contextSources: [
        new SalesWorkspaceContextSource(sales, { catalogDescriptiveWindowMs: options.catalogDescriptiveWindowMs ?? null }),
        new DeliveryStateContextSource(options.store),
        new PriorConversationContextSource(options.store, { windowDays: config.priorConversationDays }),
        // (M3) Read-only; only when enabled AND the profile is one the owner allowed (@22; Quote V2 REAL there).
        ...(quoteRecoveryComposed(profile, options) ? [new SalesQuoteRecoveryContextSource({ conversation: options.store, sales, quotes: options.quotes!, windowDays: config.priorConversationDays })] : []),
        ...(storeKnowledge ? [new SalesStoreKnowledgeContextSource(options.storeKnowledge!, options.logger)] : []),
        ...(SALES_TEAM_HOURS_PROFILES.has(profileLabel(profile)) ? [new SalesTeamHoursContextSource()] : []),
      ],
      ...(skills && options.skillSets ? { skills: options.skillSets } : {}),
      actionPolicy: salesActionPolicyFor(profile),
      admission: controls,
      presence: { executionMode: 'production', runtimeProfile: profileLabel(profile) },
      // R4-J4-R6 EV-2: only tasks pinned to this profile's definition; after a rollback, tasks of another
      // definition wait (durable, visible) instead of running with this profile's capabilities.
      servedAgents: [salesAgentOf(profile)],
      // (ADR-056 K3) The platform, not the model, makes these profiles' consultations non-pausing.
      ...(SALES_NON_PAUSING_CONSULTATION_PROFILES.has(profileLabel(profile)) ? { consultationsWithoutPause: { expiry: salesConsultationExpiry } } : {}),
    },
  };
}

/**
 * (ADR-084 D3) customer.store_orders@1, only where the profile grants it: on the web chat (the only channel whose binding
 * carries a store session) and with Customer Profile's store orders configured; either missing refuses the composition.
 * True when composed (its domain is then bound REAL).
 */
export function composeStoreOrders(profile: ProductionProfile, options: Pick<SalesProductionWorkerOptions, 'store' | 'storeOrders' | 'logger'>, capabilities: CapabilityRegistry): boolean {
  if (!capabilityAvailability(profile, STORE_ORDERS_CAPABILITY_ID).available) return false;
  if (profile.channel.id !== WEB_CHANNEL_ID) throw new Error(`refusing production composition: ${profileLabel(profile)} grants ${STORE_ORDERS_CAPABILITY_ID} outside the web chat (no store session there)`);
  if (!options.storeOrders) throw new Error(`refusing production composition: ${profileLabel(profile)} reads store orders but Customer Profile is not configured for them (R4_CUSTOMER_PROFILE_BASE_URL, R4_CUSTOMER_PROFILE_BEARER_TOKEN, R4_WEB_STORE_SESSION_SHOP)`);
  capabilities.register(storeOrdersCapability({ bindings: options.store, channel: WEB_CHANNEL_ID, orders: options.storeOrders, onOutcome: (event) => options.logger.info({ event: 'sales.store_orders', ...event }, 'store orders read') }));
  return true;
}

/** (ADR-087) What the physical store has, read from the desk over its signed channel, only in the profiles that declare it. */
function storeStockOf(profile: ProductionProfile, options: Pick<SalesProductionWorkerOptions, 'deskIngest' | 'logger'>): { storeStock?: StoreStockRead } {
  if (!SALES_STORE_STOCK_PROFILES.has(profileLabel(profile))) return {};
  if (!options.deskIngest) throw new Error(`refusing production composition: ${profileLabel(profile)} reads the physical store's stock but the sales desk is not configured (R4_DESK_INGEST_URL, R4_DESK_INGEST_KEY)`);
  return { storeStock: storeStockRead(options.deskIngest, { onLoad: (event) => options.logger.info({ event: 'sales.store_stock.load', ...event }, 'store stock loaded') }) };
}

/**
 * (ADR-066) catalog.incoming@1, only where the profile grants it, and never without Master configured (fails closed).
 * True when composed (its domain is then bound REAL).
 */
export function composeIncoming(profile: ProductionProfile, options: Pick<SalesProductionWorkerOptions, 'incoming' | 'logger'>, capabilities: CapabilityRegistry, store: { storeStock?: StoreStockRead } = {}): boolean {
  if (!capabilityAvailability(profile, INCOMING_CAPABILITY_ID).available) return false;
  if (!options.incoming) throw new Error(`refusing production composition: ${profileLabel(profile)} reads incoming imports but Master is not configured (R4_MASTER_BASE_URL, R4_MASTER_API_TOKEN)`);
  capabilities.register(incomingCapability({ sources: options.incoming, ...store, onOutcome: (event) => options.logger.info({ event: 'sales.incoming', ...event }, 'incoming imports read') }));
  return true;
}

/**
 * (R4-J4-R4) The v8 Customer and identity capabilities, through the same compositions the synthetic campaigns
 * run: R4_CUSTOMER_MODE=synthetic, `synthetic-` credentials and loopback URLs only (`real` is refused by the
 * adapters), the trusted binding, task state and thread of the production store, and the identity-verification
 * schema of the platform database. Each missing dependency refuses the composition; nothing is defaulted.
 */
function composeCustomerIdentity(profile: ProductionProfile, options: SalesProductionWorkerOptions, capabilities: CapabilityRegistry): void {
  const refuse = (reason: string, cause?: unknown) => new Error(`refusing production composition: ${profileLabel(profile)} ${reason}`, cause === undefined ? undefined : { cause });
  if (!options.customer) throw refuse('composes Customer and identity verification but no R4_CUSTOMER_* configuration was provided');
  const leaked = GATEWAY_ONLY_ENV.filter((name) => options.customer!.env[name]?.trim());
  if (leaked.length > 0) throw refuse(`must not receive ${leaked.join(', ')}: they belong to the channel gateway only`);
  const fetch = { ...(options.customer.fetch ? { fetch: options.customer.fetch } : {}), ...(options.customer.allowedHosts ? { allowedHosts: options.customer.allowedHosts } : {}) };
  try {
    const [context, history] = composeSyntheticCustomerCapabilities({ env: options.customer.env, bindings: options.store, ...fetch });
    const identity = composeSyntheticIdentityVerificationCapabilities({ env: options.customer.env, bindings: options.store, pool: options.pool, ...fetch });
    capabilities.register(context);
    capabilities.register(history);
    capabilities.register(identity.reads[0]);
    capabilities.registerWrite(identity.writes[0]);
  } catch (error) {
    throw refuse(`cannot compose Customer and identity verification: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

/**
 * (R4-J4-R4) What a v8 process checks against the database before it starts (worker and gateway): the
 * identity-verification migrations are applied. Earlier profiles need nothing.
 */
export async function assertSalesProductionPrerequisites(profile: ProductionProfile, pool: pg.Pool): Promise<void> {
  if (!isCustomerIdentityProfile(profile)) return;
  if (!(await identityVerificationSchemaIsCurrent(pool))) throw new Error(`refusing production composition: ${profileLabel(profile)} needs the identity-verification migrations applied (identity_verification schema not current)`);
}

/**
 * How the channel ingress opens a Sales conversation task (deterministic in the binding; idempotent hook).
 * The task is pinned to the Sales definition version of the selected profile (R4-J2D): registering a newer
 * definition never switches a running profile, since an unpinned task would run the latest registered version.
 */
export function salesConversationTaskFactory(pool: pg.Pool, agentVersion: number, agentId: string = SALES_AGENT_ID): ConversationTaskFactory {
  const sales = new PostgresSalesStore(pool);
  return {
    requestedBy: SALES_CHANNEL_INGRESS,
    request: (binding) => ({ taskType: SALES_TASK_TYPE, agentId, agentVersion, goal: SALES_ROOT_GOAL, input: { channel: binding.channel, conversationBinding: binding.bindingId } }),
    // Customer identity is UNAVAILABLE in this profile: the conversation acts for an unknown customer.
    afterOpen: async (taskId, binding) => {
      await sales.bindConversation({ taskId, customerRef: null, channelRef: binding.channel });
    },
  };
}

export interface SalesGatewayOptions {
  readonly pool: pg.Pool;
  readonly production: { readonly config: ProductionConfig; readonly secrets: ProductionSecrets };
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Tests: an injected fetch (the adapter still refuses non-loopback URLs without the network opt-in). */
  readonly fetch?: FetchLike;
  /** (R4-J4-R4) Tests: the transport of the CIA confirm client (v8). */
  readonly identityFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** (R4-J4-R5 preparation) The isolated canary's closed test-host allowlist for the CIA confirm client. */
  readonly allowedHosts?: readonly string[];
  /** The clock of the service-hours wording of platform messages (tests pin it); default: now. */
  readonly now?: () => Date;
}

/**
 * (R4-J5 P0, ADR-041) The notice the delivery owner sends once when a model failure hands the conversation to a
 * person (ADR-028 recovery exhausted, or a non-retryable model failure). Fixed text, never model output. It claims
 * no effect: whatever was or was not done (a quote, a verification) stays for the person to confirm.
 */
/** A business-day noon in Chile: the in-hours wording of the platform messages (tests, synthetic canary). */
export const SALES_IN_HOURS_REFERENCE = new Date('2026-01-07T15:00:00.000Z');
export const SALES_RUN_FAILURE_FALLBACK_TEXT = salesRunFailureNotice(SALES_IN_HOURS_REFERENCE);

/**
 * (F-ADV-2, ADR-041 extension) The notice the delivery owner sends once when the agent opens a human request (a
 * consultation or a handoff) without replying in that run, so the contact never waits in silence. Fixed text, never
 * model output; it claims no commercial effect: the answer, and any commercial resolution, stay with the person.
 */
export const SALES_HUMAN_REQUEST_NOTICE_TEXT = salesHumanRequestNotice(SALES_IN_HOURS_REFERENCE);

/** The profiles whose conversations get that notice: only the F1 quote lane candidate (@13 and the others unchanged). */
export const SALES_HUMAN_REQUEST_NOTICE_PROFILES: readonly string[] = Object.freeze([SALES_QUOTE_LANE_V17_PROFILE_LABEL, SALES_QUOTE_LANE_V18_PROFILE_LABEL, 'sales-production@19', 'sales-production@20', 'sales-production@21', 'sales-production@22', 'sales-production@23', 'sales-production@24', 'sales-production@25', 'sales-production@26', 'sales-production@27', 'sales-production@28', 'sales-production@29', 'sales-production@30', 'sales-production@31', 'sales-production@32']);

/**
 * (ADR-046) The web chat's own notices. No person attends it yet: they say so, show the store contact ([[contacto]],
 * filled by the web edge from its configuration) and start a fresh conversation for the visitor's next message
 * ([[nueva-conversacion]]), so a task blocked on a handoff never leaves the visitor without an answer. Fixed text.
 */
export const SALES_WEB_RUN_FAILURE_FALLBACK_TEXT =
  'Disculpa, tuve un problema técnico y no pude responder tu último mensaje. Escríbeme de nuevo y lo intento otra vez. Si prefieres hablar con una persona del equipo:\n[[contacto]]\n[[nueva-conversacion]]';
export const SALES_WEB_HUMAN_REQUEST_NOTICE_TEXT =
  'En este chat todavía no puede atenderte una persona del equipo. Para hablar con alguien:\n[[contacto]]\nSi quieres, escríbeme de nuevo y sigo ayudándote por aquí.\n[[nueva-conversacion]]';

/** Gateway bindings of the Sales canary: the WhatsApp Cloud adapter (canary number), the profile and the task factory. */
export function composeSalesGateway(options: SalesGatewayOptions): { bindings: GatewayBindings; whatsapp: WhatsAppCloudConfig; describe: Record<string, string | boolean> } {
  const config = assertProductionMode(options.production.config);
  const profile = selectedSalesProductionProfile(config);
  const lane = salesGatewayLane(options.env, options.pool);
  assertSalesGatewayCohort(config.rollout.percent, lane);
  const whatsapp = loadWhatsAppCloudConfig(options.env, { allowNetwork: config.allowNetwork });
  const now = options.now ?? (() => new Date());
  const media = salesMediaPerception(options.env, whatsapp, config.allowNetwork, isCustomerIdentityProfile(profile), now);
  // (ADR-068) The call gateway's ingress: only with R4_WHATSAPP_CALL_SECRET; its transcripts are framed only where media
  // perception is composed for the conversation's profile (elsewhere they are unsupported content, as before).
  const call = loadWhatsAppCallConfig(options.env, whatsapp);
  // (ADR-067 S3) «¿Cómo te atendimos?» rides the contact gate, in its mode: without R4_PROD_CONTACT_MODE the flag is
  // ignored (stated in `describe`), never refused, so turning the gate off stays a one-variable rollback.
  const satisfactionFlag = loadWhatsAppSatisfaction(options.env);
  const satisfaction = satisfactionFlag && config.contactMode !== undefined;
  const interest = interestFollowUpContact(options, config.contactMode, WHATSAPP_CHANNEL_ID);
  const quotes = config.contactMode ? salesQuoteFollowUpSource(options.pool, config.contactMode) : null;
  // The gate's one source, in order: quote follow-ups first, then the satisfaction question, then (T4) the follow-up without a quote.
  const withSatisfaction = quotes && satisfaction ? contactSources(quotes, salesSatisfactionSource(options.pool)) : quotes;
  const source = withSatisfaction && interest.source ? contactSources(withSatisfaction, interest.source) : withSatisfaction;
  return {
    whatsapp,
    describe: { ...describeWhatsAppConfig(whatsapp), ...media.describe, callIngress: call !== null, satisfaction: satisfaction ? config.contactMode! : satisfactionFlag ? 'ignored: needs R4_PROD_CONTACT_MODE' : 'off', interestFollowUp: interest.describe },
    bindings: {
      production: options.production,
      profile,
      inbound: [new WhatsAppInboundAdapter(whatsapp), ...(call ? [new WhatsAppCallTranscriptAdapter(call)] : [])],
      outbound: [new WhatsAppOutboundAdapter(whatsapp, options.fetch ? { fetch: options.fetch } : {})],
      taskFactory: salesConversationTaskFactory(options.pool, salesProductionAgentVersion(profile)),
      // (Owner decision 2026-11-12) Worded by the team's service hours at the moment each notice is created.
      runFailureFallback: { text: () => salesRunFailureNotice(now()) },
      humanRequestNotice: { text: () => salesHumanRequestNotice(now()), profiles: SALES_HUMAN_REQUEST_NOTICE_PROFILES },
      ...laneOf(lane),
      ...(media.perception ? { media: media.perception } : {}),
      // (ADR-055) Opt-out words and quote follow-ups; used only while R4_PROD_CONTACT_MODE is observe or active.
      // (ADR-067 S3) With R4_SALES_WHATSAPP_SATISFACTION=enabled, the question after the quote follow-ups, and the fixed
      // answers to a tap and to its comment. (ADR-077 T4) With R4_PROD_INTEREST_FOLLOWUP_MODE=active the follow-up without a
      // quote joins them, in the same mode.
      ...(source ? { contact: { rules: SALES_CONTACT_RULES, optOut: SALES_OPT_OUT, source } } : {}),
      ...(satisfaction ? { feedbackReplies: SALES_FEEDBACK_REPLIES } : {}),
      // (ADR-077 T3) Otherwise the follow-up without a quote is observed only: decided and recorded, nothing of it is sent.
      ...(interest.source ? {} : { contactObserved: salesObservedContact(options.pool, WHATSAPP_CHANNEL_ID) }),
      // (ADR-053 F2) A web visitor who follows on WhatsApp brings the code the web chat gave them: both contacts link.
      bridge: { pattern: SALES_BRIDGE_CODE_PATTERN },
      retention: SALES_RETENTION,
      // (R4-J4-R4) v8 never runs without the inbound inspector, requested in full (ADR-040).
      ...(isCustomerIdentityProfile(profile) ? { inspection: salesGatewayInspection(profile, options.env, { transport: options.identityFetch, allowedHosts: options.allowedHosts }) } : {}),
    },
  };
}

/**
 * (ADR-046) Gateway bindings of the store website chat: the web edge adapters, a web profile and its own task factory
 * (sales-web). A separate process from the WhatsApp gateway (one channel per profile); no lane, no inspector.
 */
export function composeSalesWebGateway(options: Omit<SalesGatewayOptions, 'fetch'> & { readonly fetch?: WebFetch; /** (ADR-086) The signed artifacts: invitations and the initiative guide. */ readonly artifacts?: ArtifactReader }): {
  bindings: GatewayBindings;
  describe: Record<string, string>;
  /** (Daily spend cap) Present only with R4_WEB_DAILY_SPEND_CAP_USD: starts the minute-by-minute report to the edge; returns stop(). */
  startBudget?: (log: (event: string, fields: Record<string, unknown>) => void) => () => void;
  /** (ADR-086 part 4) Present only with R4_WEB_INVITATIONS: keeps the edge's product invitations up to date; returns stop(). */
  startInvitations?: (log: (event: string, fields: Record<string, unknown>) => void) => () => void;
} {
  const config = assertProductionMode(options.production.config);
  const profile = salesWebProfile(config.policyProfile);
  if (!profile) throw new Error(`refusing the web gateway: R4_PROD_POLICY_PROFILE=${config.policyProfile} is not a Sales web profile (${SALES_WEB_PROFILES.map(profileLabel).join(', ')})`);
  const web = loadWebChannelConfig(options.env, { allowNetwork: config.allowNetwork });
  // (ADR-081 D3) Off unless R4_WEB_REPLY_NOTICE=on; nothing is sent until a conversation has a notice address.
  const notice = loadWebReplyNoticeConfig(options.env);
  const agent = salesAgentOf(profile);
  const now = options.now ?? (() => new Date());
  const budget = loadWebBudget(options.env);
  // (ADR-086) Off by default. It needs a profile that reads its turns, and the contact gate active: turning the gate off
  // (R4_PROD_CONTACT_MODE) is also its emergency off.
  const initiative = loadInitiative(options.env);
  if (initiative && !capabilityAvailability(profile, NEXT_STEP_CAPABILITY_ID).available) throw new Error(`refusing the web gateway: R4_WEB_INITIATIVE needs a profile with ${NEXT_STEP_CAPABILITY_ID}, not ${profileLabel(profile)}`);
  const initiativeOn = initiative !== null && config.contactMode === 'active';
  const guideMode = artifactReadMode(options.env, 'R4_WEB_INITIATIVE_GUIDE');
  const invitationsMode = artifactReadMode(options.env, 'R4_WEB_INVITATIONS');
  if ((guideMode !== 'off' || invitationsMode !== 'off') && !options.artifacts) throw new Error('refusing the web gateway: R4_WEB_INITIATIVE_GUIDE and R4_WEB_INVITATIONS need the artifact registry');
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  const notify = budget ? ntfyBudgetNotifier(options.env) : null;
  return {
    ...(budget ? {
      startBudget: (log: (event: string, fields: Record<string, unknown>) => void) =>
        startWebBudgetReporter({ pool: options.pool, adapter: new WebOutboundAdapter(web, fetchOption), accountRef: web.accountRef, agentId: agent.agentId, config: budget, log, now, ...(notify ? { notify } : {}) }),
    } : {}),
    ...(invitationsMode !== 'off' ? {
      startInvitations: (log: (event: string, fields: Record<string, unknown>) => void) =>
        startInvitationsPublisher({ artifacts: options.artifacts!, mode: invitationsMode, adapter: new WebOutboundAdapter(web, fetchOption), accountRef: web.accountRef, log, now }).stop,
    } : {}),
    describe: { ...describeWebChannelConfig(web), invitations: invitationsMode, initiativeGuide: guideMode, ...describeWebReplyNoticeConfig(notice), dailySpendCapUsd: budget ? String(budget.capUsd) : 'off', dailySpendCapAlerts: notify ? 'ntfy' : 'off', initiative: !initiative ? 'off' : initiativeOn ? `${initiative.mode} (${[...initiative.parts].join(',')}; control ${initiative.holdoutPercent} %; ${initiative.dailyTurns} turns/day)` : 'off: R4_PROD_CONTACT_MODE is not active' },
    bindings: {
      production: options.production,
      profile,
      inbound: [new WebInboundAdapter(web)],
      outbound: [new WebOutboundAdapter(web, fetchOption)],
      taskFactory: salesConversationTaskFactory(options.pool, agent.version, agent.agentId),
      runFailureFallback: { text: SALES_WEB_RUN_FAILURE_FALLBACK_TEXT },
      // (ADR-077 T3) Observed only: how many follow-ups would be due on the website chat. Nothing is sent.
      contactObserved: salesObservedContact(options.pool, profile.channel.id),
      // (ADR-086) The agent's own turns and what may leave them, with the opt-out words of ADR-055.
      ...(initiativeOn ? { contact: { rules: SALES_WEB_CONTACT_RULES, optOut: SALES_OPT_OUT, source: salesInitiativeSource(options.pool, profile.channel.id, initiative, options.artifacts ? initiativeGuide(options.artifacts, guideMode) : undefined) } } : {}),
      // (ADR-053 F2) The edge's bridge codes are recorded here; they are redeemed on WhatsApp.
      bridge: {},
      // (ADR-082 D1) A «mal» of the conversation wakes the agent, only for a web profile whose definition reads it.
      ...(SALES_WEB_BAD_RATING_PROFILES.has(profileLabel(profile)) ? { badRating: { profiles: [profileLabel(profile)], frame: salesBadRatingFrame } } : {}),
      retention: SALES_RETENTION,
      // (ADR-081 D3) «Someone replied» by email to a contact who left, with a link back to the conversation.
      ...(notice ? { replyNotice: { notifier: new BrevoReplyNotifier(notice) } } : {}),
      // (ADR-056 K4) A web profile that consults the team says so (no restart), worded by service hours like WhatsApp;
      // earlier ones keep «nobody can attend».
      humanRequestNotice: { text: SALES_NON_PAUSING_CONSULTATION_PROFILES.has(profileLabel(profile)) ? () => salesHumanRequestNotice(now()) : SALES_WEB_HUMAN_REQUEST_NOTICE_TEXT, profiles: [profileLabel(profile)] },
    },
  };
}

/**
 * (ADR-060 M1) Gateway bindings of one Meta channel (instagram or facebook, through the Page): the Meta adapters of the
 * profile's channel, its agent's task factory. A separate process per channel, apart from the WhatsApp and web gateways
 * (one channel per profile); no lane, no inspector. Its notices are the WhatsApp ones (worded by service hours): the team
 * answers consultations from the desk and its replies go out through this same channel, within Meta's 24 h window.
 */
export function composeSalesMetaGateway(options: Omit<SalesGatewayOptions, 'fetch'> & { readonly fetch?: MetaFetch }): { bindings: GatewayBindings; describe: Record<string, string | boolean> } {
  const config = assertProductionMode(options.production.config);
  const profile = salesMetaProfile(config.policyProfile);
  if (!profile) throw new Error(`refusing the Meta gateway: R4_PROD_POLICY_PROFILE=${config.policyProfile} is not a Sales Meta profile (${SALES_META_PROFILES.map(profileLabel).join(', ')})`);
  const surface = profile.channel.id as MetaSurface;
  const meta = loadMetaChannelConfig(options.env, { allowNetwork: config.allowNetwork, surface });
  const agent = salesAgentOf(profile);
  const now = options.now ?? (() => new Date());
  const interest = interestFollowUpContact(options, config.contactMode, surface);
  return {
    describe: { ...describeMetaChannelConfig(meta, surface), interestFollowUp: interest.describe },
    bindings: {
      production: options.production,
      profile,
      inbound: [new MetaInboundAdapter(meta, surface)],
      outbound: [new MetaOutboundAdapter(meta, surface, options.fetch ? { fetch: options.fetch } : {})],
      taskFactory: salesConversationTaskFactory(options.pool, agent.version, agent.agentId),
      runFailureFallback: { text: () => salesRunFailureNotice(now()) },
      humanRequestNotice: { text: () => salesHumanRequestNotice(now()), profiles: [profileLabel(profile)] },
      // (ADR-077 T4) With R4_PROD_INTEREST_FOLLOWUP_MODE=active and R4_PROD_CONTACT_MODE: the follow-up without a quote is
      // this channel's contact source, with the opt-out words its message tells the contact about. Otherwise (T3)
      // observed only: nothing is sent.
      ...(interest.source ? { contact: { rules: SALES_CONTACT_RULES, optOut: SALES_OPT_OUT, source: interest.source } } : { contactObserved: salesObservedContact(options.pool, surface) }),
      retention: SALES_RETENTION,
    },
  };
}

/**
 * (ADR-077 T4) The follow-up without a quote as one of the channel's contact sources: only with
 * R4_PROD_INTEREST_FOLLOWUP_MODE=active AND R4_PROD_CONTACT_MODE set, so the contact gate's emergency off
 * (R4_PROD_CONTACT_MODE=off, or observe) also takes it back to T3. Its mode is R4_PROD_CONTACT_MODE's: in observe it
 * records what T4 would decide without waking the agent. The website chat never composes it (its follow-up is by e-mail).
 */
function interestFollowUpContact(options: Pick<SalesGatewayOptions, 'pool' | 'env'>, contactMode: ContactMode | undefined, channel: string): { source: ContactSource | null; describe: string } {
  const send = loadInterestFollowUp(options.env);
  if (!send) return { source: null, describe: 'observed (T3)' };
  if (!contactMode) return { source: null, describe: 'observed (T3): R4_PROD_CONTACT_MODE is off' };
  return { source: salesInterestFollowUpSource(options.pool, channel, send), describe: `${contactMode} (T4, frame ${send.example ? 'example' : 'own_words'})` };
}


/**
 * (Inbound multimodal v1) Image and voice-note perception for the gateway, off unless R4_MEDIA_PERCEPTION=enabled.
 * The downloader holds the WhatsApp token; the describer (DeepSeek deepseek-flash) and the transcriber (OpenAI
 * gpt-transcribe) hold their own credentials, which only the gateway's environment carries (never the worker's).
 */
export function salesMediaPerception(env: Readonly<Record<string, string | undefined>>, whatsapp: WhatsAppCloudConfig, allowNetwork: boolean, inspected: boolean, now: () => Date = () => new Date()): { perception?: { perception: MediaPerception; profiles: readonly string[] }; describe: Record<string, string | boolean> } {
  const c = configuredMediaPerception(env, { allowNetwork, imageInstructions: SALES_IMAGE_PERCEPTION_INSTRUCTIONS });
  if (!c.enabled) return { describe: c.description };
  // Opt-in per profile (never the whole gateway): every other profile keeps holding media for a person, as before.
  const profiles = [...new Set((env.R4_MEDIA_PERCEPTION_PROFILES ?? '').split(/[\s,]+/).map((p) => p.trim()).filter(Boolean))];
  const known = new Set([...SALES_PRODUCTION_PROFILES, ...SALES_LANE_PROFILES].map(profileLabel));
  if (profiles.length === 0 || profiles.some((p) => !known.has(p))) throw new Error(`refusing media perception: R4_MEDIA_PERCEPTION_PROFILES must list Sales profiles (${[...known].join(', ')})`);
  // The ADR-040 inspector covers text only: with it, the ingress never perceives media (and says so here).
  if (inspected) return { describe: { ...c.description, mediaPerception: 'off_inspector_composed' } };
  const perception = new SalesMediaPerceiver({
    downloader: new WhatsAppMediaDownloader(whatsapp),
    ...(c.describer ? { describer: c.describer } : {}),
    ...(c.transcriber ? { transcriber: c.transcriber } : {}),
    transcriptionPrompt: c.transcriptionPromptOverride ?? SALES_TRANSCRIPTION_PROMPT,
    now,
  });
  return { perception: { perception, profiles }, describe: { ...c.description, mediaPerceptionProfiles: profiles.join(','), mediaPerceptionKinds: [...perception.kinds].join(',') || 'none', unsupportedContentOnPerceptionProfiles: 'agent_answers' } };
}

/** (ADR-045) The lane variables of the gateway: both set (the lane) or neither (exactly R4-I). */
export const SALES_LANE_ENV = ['R4_PROD_LANE_PROFILE', 'R4_PROD_LANE_ALLOWLIST'] as const;

/**
 * (ADR-045) The gateway's lane: a lane profile (sales-production@13) for an explicit list of conversation keys, each
 * of which ChannelIngress also requires to be allowlisted in the rollout, and for the rollout cohort
 * (R4_PROD_ROLLOUT_PERCENT; `laneRoute`). Refuses partial or malformed configuration.
 */
export function salesGatewayLane(env: Readonly<Record<string, string | undefined>>, pool: pg.Pool): ConversationLane | undefined {
  const label = env.R4_PROD_LANE_PROFILE?.trim() ?? '';
  const raw = env.R4_PROD_LANE_ALLOWLIST?.trim() ?? '';
  if (label === '' && raw === '') return undefined;
  if (label === '' || raw === '') throw new Error(`refusing the gateway lane: ${SALES_LANE_ENV.join(' and ')} are set together or not at all`);
  const profile = SALES_LANE_PROFILES.find((p) => profileLabel(p) === label);
  if (!profile) throw new Error(`refusing the gateway lane: R4_PROD_LANE_PROFILE=${label} is not a Sales lane profile (${SALES_LANE_PROFILES.map(profileLabel).join(', ')})`);
  const keys = [...new Set(raw.split(/[\s,]+/).map((k) => k.trim().toLowerCase()).filter(Boolean))];
  if (keys.some((k) => !/^[0-9a-f]{64}$/.test(k))) throw new Error('refusing the gateway lane: R4_PROD_LANE_ALLOWLIST must list 64-hex conversation keys (--identity-key)');
  return { conversationKeys: keys, profile, taskFactory: salesConversationTaskFactory(pool, salesProductionAgentVersion(profile)) };
}

/**
 * (ADR-045 amendment 1) The lane profiles the owner approved to serve the rollout cohort, i.e. real customers. A code
 * constant on purpose: adding a profile is a reviewed change, never a variable. @22 is the live lane profile and @21 its
 * declared rollback (owner decision 2026-11-18): switching the lane @22 → @21 never requires dropping the percentage to 0.
 * @23 (owner decision 2026-11-23: @22 plus units in stock on request, capped at 20) succeeds @22, which stays its rollback.
 * @24 (ADR-056 K3: @23 plus consultations without pause) succeeds @23, which stays its rollback.
 * @25 (owner feedback on the live @24 relay test: follow-up consultations, official contacts) succeeds @24, its rollback.
 * @26 (owner decisions 2026-11-23: asymmetric safety rule, options on every consultation, general help) succeeds @25, its rollback.
 */
export const SALES_COHORT_LANE_PROFILES: readonly string[] = Object.freeze([SALES_QUOTE_LANE_V32_PROFILE_LABEL, SALES_QUOTE_LANE_V31_PROFILE_LABEL, SALES_QUOTE_LANE_V30_PROFILE_LABEL, SALES_QUOTE_LANE_V29_PROFILE_LABEL, SALES_QUOTE_LANE_V28_PROFILE_LABEL, SALES_QUOTE_LANE_V27_PROFILE_LABEL, SALES_QUOTE_LANE_V26_PROFILE_LABEL, SALES_QUOTE_LANE_V25_PROFILE_LABEL, SALES_QUOTE_LANE_V24_PROFILE_LABEL, SALES_QUOTE_LANE_V23_PROFILE_LABEL, SALES_QUOTE_LANE_V22_PROFILE_LABEL, SALES_QUOTE_LANE_V21_PROFILE_LABEL]);

/**
 * (ADR-045 amendment 1) With R4_PROD_ROLLOUT_PERCENT > 0 the WhatsApp gateway serves the cohort only through an
 * owner-approved lane profile: without a lane the cohort would open, autonomous, on the main profile; with another lane
 * profile (@13–@20, superseded or never approved) real customers would get a profile not approved for them. At 0 %
 * nothing is required (as before).
 */
export function assertSalesGatewayCohort(percent: number, lane: ConversationLane | undefined): void {
  if (percent <= 0) return;
  if (!lane) throw new Error(`refusing the gateway: R4_PROD_ROLLOUT_PERCENT=${percent} without a lane would serve the cohort with the main profile; compose ${SALES_LANE_ENV.join(' and ')} with ${SALES_COHORT_LANE_PROFILES.join(', ')}, or keep the percentage at 0`);
  const label = profileLabel(lane.profile);
  if (!SALES_COHORT_LANE_PROFILES.includes(label)) throw new Error(`refusing the gateway: R4_PROD_ROLLOUT_PERCENT=${percent} with the lane profile ${label}, which is not approved for the rollout cohort (${SALES_COHORT_LANE_PROFILES.join(', ')})`);
}

function laneOf(lane: ConversationLane | undefined): { lane?: ConversationLane } {
  return lane ? { lane } : {};
}

/**
 * (R4-J3E-C1) Quote V2 with its mutations (createAndIssue and, ADR-057 C4, requestEmailDelivery) behind the kill switch: the guard re-reads the
 * durable autonomy controls immediately before every call (never cached; unreadable = engaged) and refuses with
 * "definitely not sent" instead of calling the owner. The reads (idempotency lookup, quote, operation, document)
 * stay open, so reconciliation and document verification keep working while the switch is engaged.
 *
 * The port is first adapted to plain functions: guardProductionWrites returns non-write methods unbound, so a
 * port that keeps its state in private class fields (QuoteV2HttpClient) would fail on every read through it.
 */
export function killSwitchGuardedQuotes(quotes: QuoteV2Service, controls: AutonomyControls, logger: Logger): QuoteV2Service {
  const port: QuoteV2Service = {
    createAndIssue: (...a) => quotes.createAndIssue(...a),
    getQuote: (...a) => quotes.getQuote(...a),
    getOperation: (...a) => quotes.getOperation(...a),
    lookupIdempotency: (...a) => quotes.lookupIdempotency(...a),
    getDocument: (...a) => quotes.getDocument(...a),
    // (ADR-057 C4) Emailing the quote reaches the customer: a write, stopped by the kill switch like issuance.
    requestEmailDelivery: (...a) => quotes.requestEmailDelivery(...a),
    getDelivery: (...a) => quotes.getDelivery(...a),
  };
  return guardProductionWrites(port, { domain: SALES_DOMAINS.quote, writeOperations: ['createAndIssue', 'requestEmailDelivery'], controls, logger, blocked: () => quoteWritesBlockedError() });
}

/**
 * (F1 commercial eligibility) The policy the F1 candidate @17 enforces at quote.preview and quote.create; null elsewhere.
 * `promotionalQuotes` (R4_F1_PROMOTIONAL_QUOTES=enabled, default off; owner decision 2026-11-13, activated only after the
 * Quote owner accepts it) selects v3 for @19 alone; asking for it under any other profile refuses the composition.
 */
export function salesCommercialEligibility(profile: ProductionProfile, promotionalQuotes = false): CommercialEligibility | null {
  const label = profileLabel(profile);
  if (promotionalQuotes && !SALES_F1_SHIPPING_PROFILES.has(label)) throw new Error(`refusing production composition: promotional quotes (R4_F1_PROMOTIONAL_QUOTES) are defined only for ${[...SALES_F1_SHIPPING_PROFILES].join(', ')}, not ${label}`);
  if (!SALES_VARIANT_AVAILABILITY_PROFILES.has(label)) return null;
  // (owner decision 2026-11-10) @19: F1 policy v2, delivery at the Shipping owner price; @17/@18 keep v1 (no delivery).
  if (!SALES_F1_SHIPPING_PROFILES.has(label)) return { policyVersion: F1_COMMERCIAL_POLICY_VERSION };
  return promotionalQuotes ? { policyVersion: F1_COMMERCIAL_POLICY_V3_VERSION, shippingAllowed: true, promotionsAllowed: true } : { policyVersion: F1_COMMERCIAL_POLICY_V2_VERSION, shippingAllowed: true };
}

/** (F1-COMMERCIAL-POLICY-v3) R4_F1_PROMOTIONAL_QUOTES: `enabled` | `disabled` (default). Anything else refuses (fail closed). */
export function loadPromotionalQuotes(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = (env.R4_F1_PROMOTIONAL_QUOTES ?? 'disabled').trim();
  if (value !== 'enabled' && value !== 'disabled') throw new Error('R4_F1_PROMOTIONAL_QUOTES must be enabled or disabled');
  return value === 'enabled';
}

/** (M3) R4_SALES_QUOTE_RECOVERY: `enabled` | `disabled` (default). Anything else refuses (fail closed). */
export function loadQuoteRecovery(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = (env.R4_SALES_QUOTE_RECOVERY ?? 'disabled').trim();
  if (value !== 'enabled' && value !== 'disabled') throw new Error('R4_SALES_QUOTE_RECOVERY must be enabled or disabled');
  return value === 'enabled';
}

/** (M3, owner mandate 2026-11-18) The only profiles on which R4_SALES_QUOTE_RECOVERY takes effect. */
export const SALES_QUOTE_RECOVERY_PROFILES: ReadonlySet<string> = new Set([SALES_QUOTE_LANE_V22_PROFILE_LABEL, SALES_QUOTE_LANE_V23_PROFILE_LABEL, SALES_QUOTE_LANE_V24_PROFILE_LABEL, SALES_QUOTE_LANE_V25_PROFILE_LABEL, SALES_QUOTE_LANE_V26_PROFILE_LABEL, SALES_QUOTE_LANE_V27_PROFILE_LABEL, SALES_QUOTE_LANE_V28_PROFILE_LABEL, SALES_QUOTE_LANE_V29_PROFILE_LABEL, SALES_QUOTE_LANE_V30_PROFILE_LABEL, SALES_QUOTE_LANE_V31_PROFILE_LABEL, SALES_QUOTE_LANE_V32_PROFILE_LABEL]);

/**
 * (M3) Whether the quote-recovery source is composed: enabled, an allowed profile, and a REAL Quote V2 binding. On any
 * other profile the flag is IGNORED with a warning (not refused): the lane's rollback to @21 must stay a one-variable
 * change (R4_PROD_POLICY_PROFILE), and a worker that refused to start over a leftover flag would turn a rollback into an
 * outage. The `service.composed` log states the outcome (`features.quoteRecovery`).
 */
export function quoteRecoveryComposed(profile: ProductionProfile, options: Pick<SalesProductionWorkerOptions, 'quoteRecovery' | 'quotes' | 'logger'>): boolean {
  if (options.quoteRecovery !== true) return false;
  const label = profileLabel(profile);
  if (!SALES_QUOTE_RECOVERY_PROFILES.has(label) || profile.domains[SALES_DOMAINS.quote]?.status !== 'REAL' || !options.quotes) {
    options.logger.warn({ event: 'sales.quote_recovery.ignored', profile: label, allowed: [...SALES_QUOTE_RECOVERY_PROFILES] }, 'R4_SALES_QUOTE_RECOVERY=enabled is ignored: this profile does not compose quote recovery');
    return false;
  }
  return true;
}

/** The Quote V2 port quote.create@5 uses: behind the kill switch; for the F1 profiles also single-flight (see below). */
export function salesQuotePort(profile: ProductionProfile, quotes: QuoteV2Service, controls: AutonomyControls, pool: pg.Pool, logger: Logger): QuoteV2Service {
  const guarded = killSwitchGuardedQuotes(quotes, controls, logger);
  return isF1CanaryProfile(profile) || isQuoteLaneProfile(profile) ? singleFlightQuoteIssuance(guarded, pool) : guarded;
}

/** (F1 concurrency) The advisory-lock key of Quote V2 issuance (database-wide, like the autonomous-decision lock). */
export const QUOTE_ISSUANCE_LOCK = 'sales.quote_v2_issuance';
/** How long an issuance waits for the one in flight before it is held (definitely not sent) on its own key. */
export const QUOTE_ISSUANCE_LOCK_WAIT_MS = 20_000;

/**
 * (F1 concurrency) Quote V2 with at most ONE createAndIssue in flight across every worker and process that shares the
 * production database: a session advisory lock (the existing coordination mechanism of this database, as for the
 * autonomous decisions) is held on a dedicated connection for the duration of the owner call. A worker that dies
 * releases it with its connection. A wait longer than `waitMs` fails BEFORE calling the owner as
 * temporarily_unavailable: quote.create holds the command on its key (reconcile, then the same key and body again),
 * so a wait never duplicates nor strands an issuance. Reads are never serialized.
 */
export function singleFlightQuoteIssuance(quotes: QuoteV2Service, pool: pg.Pool, waitMs = QUOTE_ISSUANCE_LOCK_WAIT_MS): QuoteV2Service {
  return {
    getQuote: (...a) => quotes.getQuote(...a),
    getOperation: (...a) => quotes.getOperation(...a),
    lookupIdempotency: (...a) => quotes.lookupIdempotency(...a),
    getDocument: (...a) => quotes.getDocument(...a),
    // Emailing an issued quote is not issuance: never serialized.
    requestEmailDelivery: (...a) => quotes.requestEmailDelivery(...a),
    getDelivery: (...a) => quotes.getDelivery(...a),
    createAndIssue: async (...a) => {
      const client = await pool.connect();
      let locked = false;
      let broken = false;
      try {
        await client.query("select set_config('lock_timeout', $1, false)", [`${waitMs}ms`]);
        try {
          await client.query('select pg_advisory_lock(hashtextextended($1, 8))', [QUOTE_ISSUANCE_LOCK]);
          locked = true;
        } catch (error) {
          if ((error as { code?: string }).code === '55P03') throw new DomainError('temporarily_unavailable', 'quote_issuance_busy', `another Quote V2 issuance is in flight (waited ${waitMs} ms); nothing was sent`);
          throw error;
        }
        return await quotes.createAndIssue(...a);
      } finally {
        if (locked) await client.query('select pg_advisory_unlock(hashtextextended($1, 8))', [QUOTE_ISSUANCE_LOCK]).catch(() => (broken = true));
        await client.query('reset lock_timeout').catch(() => (broken = true));
        // A connection that could not release the lock is destroyed, which releases it.
        client.release(broken);
      }
    },
  };
}

/** (R4 Checkout) Checkout with its commands behind the kill switch (re-read before every call; unreadable = engaged); reads stay open. */
export function killSwitchGuardedCheckout(checkout: CheckoutService, controls: AutonomyControls, logger: Logger): CheckoutService {
  const port: CheckoutService = {
    createSession: (...a) => checkout.createSession(...a),
    getSession: (...a) => checkout.getSession(...a),
    prepareSession: (...a) => checkout.prepareSession(...a),
    createPaymentAttempt: (...a) => checkout.createPaymentAttempt(...a),
    listPaymentAttempts: (...a) => checkout.listPaymentAttempts(...a),
    getOrders: (...a) => checkout.getOrders(...a),
  };
  return guardProductionWrites(port, { domain: SALES_DOMAINS.checkout, writeOperations: ['createSession', 'prepareSession', 'createPaymentAttempt'], controls, logger, blocked: () => new DomainError('conflict', 'OPERATIONAL_GATE_BLOCKED', 'Checkout commands are stopped by the kill switch; nothing was sent') });
}

function isV6Limits(limits: AutonomousQuoteLimits | AutonomousQuoteLimitsV6): limits is AutonomousQuoteLimitsV6 {
  return 'maxTotalUnits' in limits && 'confirmationWindowSeconds' in limits;
}

/** (ADR-079 F2) quote.create, for a reply-first profile, declares the issued quoteNumber referenceable by a later action of the same decision. */
function withReferenceable<T extends { readonly definition: object }>(replyFirst: boolean, registration: T): T {
  return replyFirst ? { ...registration, definition: { ...registration.definition, referenceableOutputFields: ['quoteNumber'] } } : registration;
}
