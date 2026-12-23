import { join, resolve } from 'node:path';
import { AgentRegistry } from '@r4/agent-registry';
import { qaReads } from '@r4/api';
import { runGatewayProcess, loadGatewayConfig } from '@r4/channel-gateway';
import { stableJson } from '@r4/evaluation';
import { gitState, secretsFromEnv, writeArtifacts } from '@r4/evaluator';
import { createLogger } from '@r4/observability';
import { LOAD_SKILL_CAPABILITY_ID, skillSetKind, skillSetSchema, systemClock } from '@r4/contracts';
import { cachedSkillSets, type SkillSetReader } from '@r4/context-compiler';
import type { ModelProvider } from '@r4/model-gateway';
import { PostgresAgentDefinitionStore, PostgresArtifactFacts, PostgresArtifacts, PostgresKnowledge, PostgresObservationStore, PostgresProductionStore, PostgresReplyNotices, createPool, migrate } from '@r4/persistence-postgres';
import {
  assertProductionComposition,
  capabilityAvailability,
  conversationKey,
  declaredExecutionMode,
  loadProductionConfig,
  productionConfigFingerprint,
  profileFingerprint,
  profileLabel,
  rolloutEligibility,
  rolloutFingerprint,
} from '@r4/live-ops';
import { loadWorkerConfig, runWorkerProcess } from '@r4/worker';
import { HttpCatalogAdapter, describeCatalogHttpConfig, loadCatalogHttpConfig, type CatalogFetch } from '@r4-adapters/catalog-http';
import { ProductionShippingAdapter, loadShippingHttpConfig, type ShippingFetch } from '@r4-adapters/shipping-http';
import { QuoteV2HttpClient, describeQuoteHttpConfig, loadQuoteHttpConfig, quoteModeOf, type QuoteFetch } from '@r4-adapters/quote-http';
import { CheckoutHttpClient, SandboxConsentDirectory, loadCheckoutHttpConfig, sandboxConsentDirOf } from '@r4-adapters/checkout-http';
import { describeWhatsAppConfig, loadWhatsAppCloudConfig } from '@r4-adapters/whatsapp-cloud';
import { adminDatabaseUrl } from '../harness/database.js';
import { migrateSales } from '../migrate.js';
import { configuredModelProvider } from '../model.js';
import { assertSalesProductionPrerequisites, composeSalesGateway, composeSalesProductionWorker, composeSalesWebGateway, composeSalesMetaGateway, loadPromotionalQuotes, loadQuoteRecovery, salesAgentOf, selectedSalesProductionProfile, type SalesProductionWorkerOptions } from '../production/composition.js';
import { loadWebBudget } from '../production/web-budget.js';
import { TrialBench, assertTrialGround } from '../trial/bench.js';
import { buildTrialApp } from '../trial/server.js';
import { loadCatalogDescriptiveWindowMs } from '../workspace/catalog-descriptive.js';
import { isSalesWebProfile } from '../production/profile-web.js';
import { SALES_NEXT_VERSION_PROFILES, readsStoreGraph } from '../production/profile-v32.js';
import { isSalesMetaProfile } from '../production/profile-meta.js';
import { checkMetaConnection, loadMetaChannelConfig, META_CONNECTION_PARAMETERS } from '@r4-adapters/meta';
import { STORE_GRAPH_KIND, SignedStoreGraph, type SignedRead } from '../production/store-graph.js';
import { startSalesWorkCalendar } from '../production/work-calendar.js';
import { artifactReadMode, readArtifact } from '../production/invitations.js';
import { ProductFactsSource, type ProductFactsRead } from '../production/product-facts.js';
import { QUOTE_RECOVERY_SOURCE_ID, STORE_KNOWLEDGE_SOURCE_ID } from '../ids.js';
import type { StoreKnowledgeRead } from '../workspace/store-knowledge-source.js';
import { webProgressReporter } from '../production/web-progress.js';
import { WebOutboundAdapter, loadWebChannelConfig } from '@r4-adapters/web';
import { isAutonomousQuoteProfile } from '../production/profile-v5.js';
import { isConfirmedIntentProfile } from '../production/profile-v6.js';
import { isCustomerIdentityProfile } from '../production/profile-v8.js';
import { loadAutonomousQuoteLimits, loadAutonomousQuoteLimitsV6 } from '../capabilities/autonomy-limits.js';
import { salesShippingPlan } from '../production/shipping-plan.js';
import { SALES_DOMAINS, SALES_PRODUCTION_PROFILE } from '../production/profile.js';
import { isCheckoutLaneProfile, isQuoteLaneProfile, isSalesLaneProfile, salesCatalogSourceOf } from '../production/profile-v15.js';
import { assertF1CanaryWriteCeiling } from '../production/profile-v12.js';
import { QUOTE_PARITY_REQUIRED_PROFILES, loadQuoteParityGuard } from '../capabilities/parity-guard.js';
import { DESK_OPPORTUNITY_CAPABILITY_ID, loadDeskIngestConfig } from '../capabilities/desk-opportunity.js';
import { STORE_ORDERS_CAPABILITY_ID, StoreOrdersHttpClient, loadStoreOrdersConfig } from '../capabilities/customer-store-orders.js';
import { INCOMING_CAPABILITY_ID, incomingSources, loadIncomingConfig, type IncomingLoad } from '../capabilities/catalog-incoming.js';
import { SALES_PRODUCTION_PROCESSES, schedulerConfigurationStatus } from '../production/topology.js';
import { flag, loadLocalEnv, option, print } from './common.js';
import { VALIDATION_SCENARIOS, VALIDATION_SECRETS, validationIdentity, type ScenarioResult } from './production-validation.js';

/**
 * `npm run production:sales:*` — R4-I governed production of the Sales canary.
 *
 *   --plan            (production:sales:plan) print what production WOULD run —
 *                     mode, model profile, channel, redacted recipient identity,
 *                     rollout eligibility, kill switch, domain bindings,
 *                     capabilities, writes requiring approval — and exit. Sends
 *                     nothing, writes nothing. Requires the production declaration.
 *   --validate        (production:sales:validate) OFFLINE production validation:
 *                     real composition, disposable database, scripted model,
 *                     local fake provider. Writes artifacts/production-validation/<id>/.
 *   --smoke           (production:sales:smoke) REAL canary smoke. Refuses unless
 *                     production is declared, R4_PROD_ALLOW_NETWORK=true, the
 *                     WhatsApp canary secrets and R4_MODEL_* exist, the rollout is
 *                     allowlist-only (0 %), R4_PROD_SMOKE_RECIPIENT is allowlisted and
 *                     the kill switch was ALREADY released by an operator. Waits for
 *                     one real inbound from that identity, then for provider
 *                     acceptance (and a status callback if it arrives).
 *   --gateway         run the channel gateway process (deployment entry point)
 *   --web-gateway     (ADR-046) run the store website chat gateway (a web profile; its own process)
 *   --meta-gateway    (ADR-060) run the gateway of one Meta channel (a sales-instagram or sales-facebook profile; its own process)
 *   --meta-check      (ADR-060) check the Meta connection parameters (reads only); --subscribe also subscribes the Page
 *   --worker          run the production worker process (deployment entry point)
 *   --trial           (ADR-089) run the console's trial chat: every brand and channel in one process, on a trial database
 *   --identity-key W  print the conversation key (keyed hash) of wa_id W for the allowlist
 *
 * The third production process, the scheduler, is the generic one
 * (`npm run start:scheduler`, apps/scheduler): see SALES_PRODUCTION_PROCESSES.
 * `--plan` reports whether its configuration is usable and which schedules
 * are already due (it would fire them as soon as it starts).
 *
 * Never enables autonomy, never widens the rollout: those are operator acts.
 */
async function main(): Promise<void> {
  loadLocalEnv();
  if (flag('validate')) return validate();
  const mode = declaredExecutionMode(process.env);
  if (flag('identity-key')) {
    const waId = option('identity-key');
    const phone = process.env.R4_WHATSAPP_PHONE_NUMBER_ID;
    const key = process.env.R4_PROD_IDENTITY_HASH_KEY;
    if (!waId || !phone || !key) throw new Error('usage: --identity-key <wa_id> with R4_WHATSAPP_PHONE_NUMBER_ID and R4_PROD_IDENTITY_HASH_KEY set');
    print(conversationKey(key, 'whatsapp', phone, waId));
    return;
  }
  if (mode !== 'production') {
    print(`refusing: ${'R4_EXECUTION_MODE'} is "${mode}". Production commands require the explicit production declaration (see docs/adr/ADR-029).`);
    process.exitCode = 1;
    return;
  }
  if (flag('trial')) return trial();
  const production = loadProductionConfig(process.env);
  if (flag('plan')) return plan(production);
  if (flag('gateway')) return gateway(production);
  if (flag('web-gateway')) return webGateway(production);
  if (flag('meta-gateway')) return metaGateway(production);
  if (flag('meta-check')) return metaCheck(production);
  if (flag('worker')) return worker(production);
  if (flag('smoke')) return smoke(production);
  print('usage: --plan | --validate | --smoke | --gateway | --worker | --identity-key <wa_id>');
}

/** (ADR-045) The profile a production WORKER (and its plan) runs: a production profile or a lane profile (@13). The gateway's main profile never is a lane profile. */
function workerProfile(production: ReturnType<typeof loadProductionConfig>) {
  return selectedSalesProductionProfile(production.config, { lane: true, web: true });
}

const nodeFetch: CatalogFetch = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: () => response.text() };
};

/**
 * The catalog-service binding when the selected profile makes Catalog REAL (v2); undefined under v1. Nothing is called
 * here. (ADR-045) The source is the profile's: Catalog V2 (with Discover) only for the lane profile, never a variable.
 */
function productionCatalog(production: ReturnType<typeof loadProductionConfig>, logger?: ReturnType<typeof createLogger>): HttpCatalogAdapter | undefined {
  const profile = workerProfile(production);
  if (profile.domains[SALES_DOMAINS.catalog]?.status !== 'REAL') return undefined;
  const config = loadCatalogHttpConfig(process.env, { allowNetwork: production.config.allowNetwork, source: salesCatalogSourceOf(profile) });
  return new HttpCatalogAdapter({ config, fetch: nodeFetch, ...(logger ? { onCall: (event) => logger.info({ event: 'catalog.call', ...event }, 'catalog call') } : {}) });
}

const shippingFetch: ShippingFetch = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: () => response.text() };
};

/**
 * The pc-carrier binding when the selected profile makes Shipping REAL (v3); undefined under v1/v2.
 * Fails closed on an incomplete R4_SHIPPING_* configuration. Nothing is called here.
 */
function productionShipping(production: ReturnType<typeof loadProductionConfig>, logger?: ReturnType<typeof createLogger>): ProductionShippingAdapter | undefined {
  if (workerProfile(production).domains[SALES_DOMAINS.shipping]?.status !== 'REAL') return undefined;
  const config = loadShippingHttpConfig(process.env, { allowNetwork: production.config.allowNetwork });
  return new ProductionShippingAdapter({ config, fetch: shippingFetch, ...(logger ? { onEvent: (event) => logger.info({ event: `shipping.${event.kind}`, ...event }, 'shipping call') } : {}) });
}

const quoteFetch: QuoteFetch = (url, init) => fetch(url, init);

/**
 * The Quote V2 binding when the selected profile makes Quote REAL (v4); undefined under v1–v3.
 * Fails closed on an incomplete R4_QUOTE_* configuration. Nothing is called here; the token is never logged.
 */
function productionQuotes(production: ReturnType<typeof loadProductionConfig>, logger?: ReturnType<typeof createLogger>): QuoteV2HttpClient | undefined {
  if (workerProfile(production).domains[SALES_DOMAINS.quote]?.status !== 'REAL') return undefined;
  const config = loadQuoteHttpConfig(process.env, { allowNetwork: production.config.allowNetwork });
  return new QuoteV2HttpClient({ config, fetch: quoteFetch, ...(logger ? { onCall: (event) => logger.info({ event: 'quote.call', ...event }, 'quote call') } : {}) });
}

/**
 * (R4 Checkout, R-1/R-3) The Checkout sandbox-purchase binding when the selected profile composes Checkout (@15), and the
 * sandbox consent source when R4_CHECKOUT_SBX_CONSENT_DIR is set: the artifacts an operator obtained with Checkout's own
 * test tooling (R4 never signs consent). Without it a @15 worker refuses to compose.
 */
function checkoutOf(production: ReturnType<typeof loadProductionConfig>, logger?: ReturnType<typeof createLogger>) {
  if (!isCheckoutLaneProfile(workerProfile(production))) return {};
  const config = loadCheckoutHttpConfig(process.env, { allowNetwork: production.config.allowNetwork });
  const consentDir = sandboxConsentDirOf(process.env);
  return {
    checkout: new CheckoutHttpClient({ config, fetch: (url, init) => fetch(url, init), ...(logger ? { onCall: (event) => logger.info({ event: 'checkout.call', ...event }, 'checkout call') } : {}) }),
    ...(consentDir ? { checkoutConsent: new SandboxConsentDirectory({ dir: consentDir }) } : {}),
  };
}

/** (R4-J3E) The autonomous issuance limits, read only when the selected profile issues quotes autonomously (v5); fails closed without them. */
function autonomousLimits(production: ReturnType<typeof loadProductionConfig>) {
  const profile = workerProfile(production);
  if (!isAutonomousQuoteProfile(profile)) return {};
  // (R4-J3E-B) @6 also requires the total-units limit and the confirmation window.
  const autonomousQuoteLimits = isConfirmedIntentProfile(profile) ? loadAutonomousQuoteLimitsV6(process.env) : loadAutonomousQuoteLimits(process.env);
  // (R4 Quote E2E, P-1) A profile that requires the parity-verified SKU set (@14) gets it from R4_QUOTE_PARITY_*; the composition refuses it absent.
  // (F1-COMMERCIAL-POLICY-v3) R4_F1_PROMOTIONAL_QUOTES=enabled turns on promotional quotes (@19 to @26 only; default off).
  const promotionalQuotes = loadPromotionalQuotes(process.env);
  return QUOTE_PARITY_REQUIRED_PROFILES.has(profileLabel(profile)) ? { autonomousQuoteLimits, promotionalQuotes, quoteParity: loadQuoteParityGuard(process.env) } : { autonomousQuoteLimits, promotionalQuotes };
}

/** (ADR-062 O1) The sales desk ingest, read only when the selected profile records opportunities (sales-web@21); fails closed without R4_DESK_INGEST_*. */
function deskOf(production: ReturnType<typeof loadProductionConfig>) {
  if (!capabilityAvailability(workerProfile(production), DESK_OPPORTUNITY_CAPABILITY_ID).available) return {};
  return { deskIngest: loadDeskIngestConfig(process.env, { allowNetwork: production.config.allowNetwork }) };
}

/** (ADR-066) Master's import list and the presale catalog, only when the selected profile grants catalog.incoming; fails closed without Master. Nothing is called here; the token is never logged. */
function incomingOf(production: ReturnType<typeof loadProductionConfig>, onLoad?: (event: IncomingLoad) => void) {
  if (!capabilityAvailability(workerProfile(production), INCOMING_CAPABILITY_ID).available) return {};
  const config = loadIncomingConfig(process.env, { allowNetwork: production.config.allowNetwork });
  return { incoming: incomingSources(config, { fetch: (url, init) => fetch(url, init), ...(onLoad ? { onLoad } : {}) }) };
}

/** (ADR-084) Customer Profile's store orders, read only when the selected profile grants customer.store_orders; fails closed without them. Nothing is called here; the token is never logged. */
function storeOrdersOf(production: ReturnType<typeof loadProductionConfig>) {
  if (!capabilityAvailability(workerProfile(production), STORE_ORDERS_CAPABILITY_ID).available) return {};
  return { storeOrders: new StoreOrdersHttpClient({ config: loadStoreOrdersConfig(process.env, { allowNetwork: production.config.allowNetwork }), fetch: (url, init) => fetch(url, init) }) };
}

/** (ADR-081 N2) The notice address is recorded only while the web gateway sends the notice (R4_WEB_REPLY_NOTICE=on, the same flag). */
function replyNoticesOf(pool: ReturnType<typeof createPool>): { replyNotices?: PostgresReplyNotices } {
  return process.env.R4_WEB_REPLY_NOTICE === 'on' ? { replyNotices: new PostgresReplyNotices(pool) } : {};
}

function composition() {
  const planOnly = () => Promise.reject(new Error('plan only'));
  const noStore = { readControls: planOnly, bindingByTask: planOnly, taskState: planOnly, thread: planOnly } as never;
  const taskObservations = { listByTask: planOnly };
  const production = loadProductionConfig(process.env);
  const catalog = productionCatalog(production);
  const shipping = productionShipping(production);
  const quotes = productionQuotes(production);
  // (ADR-078) A profile that reads only the signed store graph composes in the plan with a graph it never reads.
  const planGraph = SALES_NEXT_VERSION_PROFILES.has(profileLabel(workerProfile(production))) ? { storeGraph: { get: () => { throw new Error('plan only'); } } } : {};
  return composeSalesProductionWorker({ pool: { query: () => Promise.reject(new Error('plan only')) } as never, store: noStore, storeKnowledge: planOnly, ...planGraph, production, modelProvider: { providerId: 'plan', invoke: () => Promise.reject(new Error('plan only')) }, logger: createLogger({ service: 'plan', level: 'silent' }), ...(catalog ? { catalog } : {}), ...discoverOf(production, catalog), ...(shipping ? { shipping } : {}), ...(quotes ? { quotes } : {}), catalogDescriptiveWindowMs: loadCatalogDescriptiveWindowMs(process.env), ...autonomousLimits(production), ...customerOf(production), ...checkoutOf(production), ...deskOf(production), ...storeOrdersOf(production), ...incomingOf(production), taskObservations });
}

/** (ADR-046) A web worker reports what it reads to the store chat, through the same signed edge as its replies. */
function webProgressOf(production: ReturnType<typeof loadProductionConfig>, pool: ReturnType<typeof createPool>) {
  if (!isSalesWebProfile(workerProfile(production))) return {};
  const web = loadWebChannelConfig(process.env, { allowNetwork: production.config.allowNetwork });
  return { webProgress: webProgressReporter(pool, new WebOutboundAdapter(web), web.accountRef) };
}

/** (ADR-045) The lane profile's Discover binding: the same Catalog V2 adapter (the composition refuses it without the Discover key). */
function discoverOf(production: ReturnType<typeof loadProductionConfig>, catalog: HttpCatalogAdapter | undefined) {
  const profile = workerProfile(production);
  return catalog && (isSalesLaneProfile(profile) || isSalesWebProfile(profile) || isSalesMetaProfile(profile)) ? { catalogDiscover: catalog } : {};
}

/** (R4-J4-R4) The worker's R4_CUSTOMER_* configuration, passed only when the selected profile composes Customer (v8). */
function customerOf(production: ReturnType<typeof loadProductionConfig>) {
  return isCustomerIdentityProfile(workerProfile(production)) ? { customer: { env: process.env } } : {};
}

async function plan(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const whatsapp = (() => {
    try {
      return describeWhatsAppConfig(loadWhatsAppCloudConfig(process.env, { allowNetwork: production.config.allowNetwork }));
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  })();
  // A well-formed configuration proves neither authentication nor connectivity (nothing is probed here).
  const catalog = (() => {
    const gate = workerProfile(production).domains[SALES_DOMAINS.catalog]?.status === 'REAL' ? 'REAL: catalog-service v2 over HTTP (read-only)' : 'UNAVAILABLE in this profile';
    try {
      return { binding: gate, ...describeCatalogHttpConfig(loadCatalogHttpConfig(process.env, { allowNetwork: production.config.allowNetwork, source: salesCatalogSourceOf(workerProfile(production)) })) };
    } catch (error) {
      return { binding: gate, configuration: `not usable: ${error instanceof Error ? error.message : String(error)}` };
    }
  })();
  // Shipping is composed only when the profile makes it REAL (sales-production@3); nothing is probed here.
  const shipping = salesShippingPlan(workerProfile(production), process.env, { allowNetwork: production.config.allowNetwork });
  // Quote is composed only when the profile makes it REAL (sales-production@4); nothing is probed here.
  const quote = (() => {
    const gate = workerProfile(production).domains[SALES_DOMAINS.quote]?.status === 'REAL' ? 'REAL: Quote Service V2 over HTTP (quote.create@2, approval required)' : 'UNAVAILABLE in this profile (not composed)';
    try {
      if (quoteModeOf(process.env) !== 'real') return { binding: gate, configuration: 'not configured (R4_QUOTE_MODE unset)' };
      return { profile: gate, ...describeQuoteHttpConfig(loadQuoteHttpConfig(process.env, { allowNetwork: production.config.allowNetwork })) };
    } catch (error) {
      return { binding: gate, configuration: `not usable: ${error instanceof Error ? error.message : String(error)}` };
    }
  })();
  const model = configuredModelProvider(process.env);
  const recipient = process.env.R4_PROD_SMOKE_RECIPIENT;
  const recipientKey = recipient && process.env.R4_WHATSAPP_PHONE_NUMBER_ID ? conversationKey(production.secrets.identityHashKey, 'whatsapp', process.env.R4_WHATSAPP_PHONE_NUMBER_ID, recipient) : null;
  let killSwitch: unknown = 'unknown (R4_DATABASE_URL not set)';
  let dueSchedules: unknown = 'unknown (R4_DATABASE_URL not set)';
  if (process.env.R4_DATABASE_URL) {
    const pool = createPool({ connectionString: process.env.R4_DATABASE_URL, logger: createLogger({ service: 'plan', level: 'silent' }), applicationName: 'production-plan', max: 1 });
    try {
      killSwitch = (await new PostgresProductionStore(pool).readControls()).state;
    } catch (error) {
      killSwitch = `unreadable (${error instanceof Error ? error.message : String(error)}) — treated as DISABLED`;
    }
    try {
      // Read-only: what a scheduler starting now would claim at once (the claim predicate of claimDueSchedule).
      const due = await pool.query<{ schedule_id: string; task_id: string; kind: string; status: string; due_at: Date }>(
        `select schedule_id, task_id, kind, status, due_at from schedules
          where due_at <= r4_now() and (status = 'pending' or (status = 'claimed' and lease_expires_at <= r4_now()))
          order by due_at, schedule_id`,
      );
      dueSchedules = due.rows.map((r) => ({ scheduleId: r.schedule_id, taskId: r.task_id, kind: r.kind, status: r.status, dueAt: r.due_at.toISOString() }));
    } catch (error) {
      dueSchedules = `unreadable (${error instanceof Error ? error.message : String(error)})`;
    } finally {
      await pool.end();
    }
  }
  const report = composition().report;
  print(stableJson({
    executionMode: production.config.mode,
    networkAllowed: production.config.allowNetwork,
    profile: report.profile,
    profileFingerprint: report.profileFingerprint,
    agentDefinition: `${salesAgentOf(workerProfile(production)).agentId}@${salesAgentOf(workerProfile(production)).version}`,
    productionConfigFingerprint: productionConfigFingerprint(production.config),
    model: model ? { provider: 'openai_compatible', ...model.description } : 'not configured (R4_MODEL_*)',
    channel: whatsapp,
    catalog,
    shipping,
    quote,
    recipient: recipientKey ? { conversationKey: `${recipientKey.slice(0, 12)}…`, eligibility: rolloutEligibility(production.config.rollout, recipientKey) } : 'R4_PROD_SMOKE_RECIPIENT not set',
    // (ADR-045) What a gateway with this environment serves as its lane (keys counted, never echoed).
    lane: process.env.R4_PROD_LANE_PROFILE ? { profile: process.env.R4_PROD_LANE_PROFILE, conversations: (process.env.R4_PROD_LANE_ALLOWLIST ?? '').split(/[\s,]+/).filter(Boolean).length } : 'none',
    rollout: { percent: production.config.rollout.percent, allowlisted: production.config.rollout.allowlist.length, denylisted: production.config.rollout.denylist.length, fingerprint: rolloutFingerprint(production.config.rollout) },
    killSwitch,
    processes: SALES_PRODUCTION_PROCESSES.map((p) => ({ name: p.name, command: `npm run ${p.script}`, owns: p.owns })),
    scheduler: { configuration: schedulerConfigurationStatus(process.env), dueSchedules },
    domainBindings: report.domains,
    capabilities: report.capabilities,
    writes: report.writes,
    sends: 'nothing (plan only)',
  }));
}

async function gateway(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const config = loadGatewayConfig(process.env);
  const logger = createLogger({ service: 'r4-channel-gateway', level: config.logLevel });
  startSalesWorkCalendar(process.env, logger);
  const pool = createPool({ connectionString: config.databaseUrl, logger, applicationName: 'r4-gateway-bindings', max: 2 });
  await assertSalesProductionPrerequisites(selectedSalesProductionProfile(production.config), pool);
  const { bindings, describe } = composeSalesGateway({ pool, production, env: process.env });
  // The vision model's request-rate share of this process (R4_PERCEPTION_VISION_MAX_REQUESTS_PER_MINUTE), for the operator.
  logger.info({ event: 'model.rate_guard', perceptionVisionMaxRequestsPerMinute: describe.perceptionVisionMaxRequestsPerMinute ?? 'unlimited' }, 'perception request-rate budget');
  await runGatewayProcess(config, bindings, { logger });
}

/** (ADR-046) The store website chat gateway: a web profile, the web edge adapters; nothing of the WhatsApp gateway. */
async function webGateway(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const config = loadGatewayConfig(process.env);
  const logger = createLogger({ service: 'r4-web-gateway', level: config.logLevel });
  startSalesWorkCalendar(process.env, logger);
  const pool = createPool({ connectionString: config.databaseUrl, logger, applicationName: 'r4-web-gateway-bindings', max: 2 });
  const { bindings, describe, startBudget, startInvitations } = composeSalesWebGateway({ pool, production, env: process.env, artifacts: new PostgresArtifacts(pool) });
  logger.info({ event: 'service.composed', profile: profileLabel(bindings.profile), web: describe }, 'web gateway composed');
  // (Daily spend cap) Reports the day's state to the edge every minute; only with R4_WEB_DAILY_SPEND_CAP_USD.
  const stopBudget = startBudget?.((event, fields) => logger.info({ ...fields, event }, event));
  // (ADR-086 part 4) The product invitations, only with R4_WEB_INVITATIONS.
  const stopInvitations = startInvitations?.((event, fields) => logger.info({ ...fields, event }, event));
  try {
    await runGatewayProcess(config, bindings, { logger });
  } finally {
    stopBudget?.();
    stopInvitations?.();
  }
}

/** (ADR-060) The gateway of one Meta channel (the profile's: instagram or facebook), the Meta adapters; nothing of the other gateways. */
async function metaGateway(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const config = loadGatewayConfig(process.env);
  const channel = selectedSalesProductionProfile(production.config, { web: true }).channel.id;
  const logger = createLogger({ service: `r4-${channel}-gateway`, level: config.logLevel });
  startSalesWorkCalendar(process.env, logger);
  const pool = createPool({ connectionString: config.databaseUrl, logger, applicationName: `r4-${channel}-gateway-bindings`, max: 2 });
  const { bindings, describe } = composeSalesMetaGateway({ pool, production, env: process.env });
  logger.info({ event: 'service.composed', profile: profileLabel(bindings.profile), meta: describe }, 'meta gateway composed');
  await runGatewayProcess(config, bindings, { logger });
}

/**
 * (ADR-060) What is missing to connect Messenger and Instagram, and whether what is there works: the parameters, the
 * token against the Page, the linked Instagram account and the app's subscription to the Page's messages. Reads only,
 * unless --subscribe. Never prints a secret.
 */
async function metaCheck(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const missing = META_CONNECTION_PARAMETERS.filter((name) => !process.env[name]?.trim());
  let config: ReturnType<typeof loadMetaChannelConfig>;
  try {
    config = loadMetaChannelConfig(process.env, { allowNetwork: production.config.allowNetwork });
  } catch (error) {
    print(JSON.stringify({ ok: false, parameters: META_CONNECTION_PARAMETERS, missing, problem: error instanceof Error ? error.message : String(error) }, null, 2));
    process.exitCode = 1;
    return;
  }
  const result = await checkMetaConnection(config, { subscribe: flag('subscribe') });
  const webhooks = [{ object: 'page', path: '/v1/channels/facebook/webhook', field: 'messages' }, ...(config.instagramAccountId ? [{ object: 'instagram', path: '/v1/channels/instagram/webhook', field: 'messages' }] : [])];
  print(JSON.stringify({ ok: result.ok, missing, webhooks, steps: result.steps }, null, 2));
  if (!result.ok) process.exitCode = 1;
}

/** (ADR-058 G5) The current signed store graph of the production database (Core artifacts). */
function signedStoreGraphRead(pool: ReturnType<typeof createPool>): SignedRead {
  const artifacts = new PostgresArtifacts(pool);
  return async () => {
    const current = await artifacts.current(STORE_GRAPH_KIND);
    return current ? { version: current.version, content: current.content } : null;
  };
}

/** (ADR-058 G5b) The current facts answered in R4 for products (Core artifact facts of the store graph kind). */
function productFactsRead(pool: ReturnType<typeof createPool>): ProductFactsRead {
  const facts = new PostgresArtifactFacts(pool);
  return async () => (await facts.current(STORE_GRAPH_KIND)).map((f) => ({ subject: f.subject, field: f.field, value: f.value }));
}

/** (ADR-076) The signed store knowledge entries of the production database (Core knowledge entries, ADR-052). */
function storeKnowledgeRead(pool: ReturnType<typeof createPool>): StoreKnowledgeRead {
  const knowledge = new PostgresKnowledge(pool);
  return () => knowledge.signed();
}

/** (ADR-085) Which skill set a profile with skills.load reads: R4_SALES_SKILLS = off (its definition's own text), signed, or latest (the newest version, signed or not: QA only). */
function skillSetsOf(production: ReturnType<typeof loadProductionConfig>, pool: ReturnType<typeof createPool>, logger: ReturnType<typeof createLogger>): { skillSets?: SkillSetReader } {
  const mode = artifactReadMode(process.env, 'R4_SALES_SKILLS');
  if (mode === 'off' || !capabilityAvailability(workerProfile(production), LOAD_SKILL_CAPABILITY_ID).available) return {};
  const artifacts = new PostgresArtifacts(pool);
  return { skillSets: cachedSkillSets((name) => readArtifact(artifacts, skillSetKind(name), mode), logger) };
}

/** What a worker composes for the declared profile from this process's environment; `own` is what each entry point reads its own way. */
function composeWorker(production: ReturnType<typeof loadProductionConfig>, pool: ReturnType<typeof createPool>, modelProvider: ModelProvider, logger: ReturnType<typeof createLogger>, own: Pick<SalesProductionWorkerOptions, 'storeGraph' | 'productFacts' | 'skillSets' | 'replyNotices' | 'webProgress' | 'storeKnowledge'>) {
  const catalog = productionCatalog(production, logger);
  const shipping = productionShipping(production, logger);
  const quotes = productionQuotes(production, logger);
  return composeSalesProductionWorker({ pool, store: new PostgresProductionStore(pool), production, modelProvider, logger, storeKnowledge: storeKnowledgeRead(pool), ...own, ...(catalog ? { catalog } : {}), ...discoverOf(production, catalog), ...(shipping ? { shipping } : {}), ...(quotes ? { quotes } : {}), ...autonomousLimits(production), ...customerOf(production), ...checkoutOf(production, logger), ...deskOf(production), ...storeOrdersOf(production), ...incomingOf(production, (event) => logger.info({ event: 'sales.incoming.load', ...event }, 'incoming source loaded')), taskObservations: new PostgresObservationStore(pool), quoteRecovery: loadQuoteRecovery(process.env) , catalogDescriptiveWindowMs: loadCatalogDescriptiveWindowMs(process.env) });
}

async function worker(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const model = configuredModelProvider(process.env);
  if (!model) throw new Error('refusing: no model provider configured (R4_MODEL_*)');
  if (!production.config.allowNetwork) throw new Error('refusing: a real model call requires R4_PROD_ALLOW_NETWORK=true');
  const config = loadWorkerConfig(process.env);
  // (R4 Quote E2E) The quote lane worker issues quotes within the owner-approved write ceiling (1..SALES_F1_CANARY_MAX_WRITE_ACTIONS; 0 cannot issue).
  if (isQuoteLaneProfile(workerProfile(production))) assertF1CanaryWriteCeiling(config.execution.maxWriteActions, profileLabel(workerProfile(production)));
  // (ADR-062 O1) A profile that records opportunities needs at least one write action per run (a Meta worker without writes runs 0, which would hide the capability).
  if (capabilityAvailability(workerProfile(production), DESK_OPPORTUNITY_CAPABILITY_ID).available && config.execution.maxWriteActions < 1) throw new Error(`refusing the worker: ${profileLabel(workerProfile(production))} records opportunities in the sales desk and needs R4_EXEC_MAX_WRITE_ACTIONS of at least 1`);
  const logger = createLogger({ service: 'r4-worker', level: config.logLevel });
  startSalesWorkCalendar(process.env, logger);
  const pool = createPool({ connectionString: config.databaseUrl, logger, applicationName: 'r4-worker-bindings', max: 2 });
  // (ADR-058 G5) A web worker reads the owner-signed store graph and refreshes it in the background; (ADR-078 D1) so does
  // any worker whose profile grants a read that uses it (the WhatsApp lane @32).
  const storeGraph = isSalesWebProfile(workerProfile(production)) || readsStoreGraph(workerProfile(production)) ? (await SignedStoreGraph.load(signedStoreGraphRead(pool), logger))?.start() ?? null : null;
  // (ADR-058 G5b) Facts answered in R4 for products: part of each product sheet Pesín reads (WhatsApp and web).
  const productFacts = workerProfile(production).domains[SALES_DOMAINS.catalog]?.status === 'REAL' ? (await ProductFactsSource.load(productFactsRead(pool), logger)).start() : null;
  const composed = composeWorker(production, pool, model.provider, logger, { ...(storeGraph ? { storeGraph } : {}), ...(productFacts ? { productFacts } : {}), ...skillSetsOf(production, pool, logger), ...replyNoticesOf(pool), ...webProgressOf(production, pool) });
  await assertSalesProductionPrerequisites(workerProfile(production), pool);
  // (M3) What the operator needs to see from the logs: whether the quote-recovery source was composed, and the promotional-quotes switch.
  const features = { quoteRecovery: composed.bindings.contextSources?.some((s) => s.id === QUOTE_RECOVERY_SOURCE_ID) === true, storeKnowledge: composed.bindings.contextSources?.some((s) => s.id === STORE_KNOWLEDGE_SOURCE_ID) === true, promotionalQuotes: loadPromotionalQuotes(process.env), replyNotice: replyNoticesOf(pool).replyNotices !== undefined, skills: composed.bindings.skills ? process.env.R4_SALES_SKILLS : 'off' };
  logger.info({ event: 'service.composed', profile: composed.report.profile, profileFingerprint: composed.report.profileFingerprint, features }, 'production worker composed');
  await runWorkerProcess(config, composed.bindings, { logger });
}

/**
 * (ADR-089) The console's trial chat: every brand and channel in one process, each bot loaded when someone writes to it.
 * Loopback only, on a database of its own and against the simulated quote service and desk, with its own daily cap.
 */
async function trial(): Promise<void> {
  const model = configuredModelProvider(process.env);
  if (!model) throw new Error('refusing: no model provider configured (R4_MODEL_*)');
  const { databaseUrl, logLevel } = loadWorkerConfig(process.env);
  const logger = createLogger({ service: 'r4-trial', level: logLevel });
  // US$ 2 a day (owner, ADR-054 D2) unless the deployment says otherwise.
  const budget = loadWebBudget({ ...process.env, R4_WEB_DAILY_SPEND_CAP_USD: process.env.R4_TRIAL_DAILY_SPEND_CAP_USD?.trim() || '2' })!;
  const pool = createPool({ connectionString: databaseUrl, logger, applicationName: 'r4-trial', max: 5 });
  await assertTrialGround(process.env, pool);
  // The database is its own: nobody else migrates it or turns it on.
  await migrate(pool);
  await migrateSales(pool);
  const controls = new PostgresProductionStore(pool);
  await controls.setControl({ scope: 'global', autonomyEnabled: true, reason: 'the trial chat started', changedBy: 'r4-trial', correlationId: 'r4-trial' });
  // What QA holds for every bot (knowledge, skills, store graph, product facts), read with its SELECT-only role (ADR-080 D1).
  if (!process.env.R4_QA_DATABASE_URL) throw new Error('refusing the trial chat: R4_QA_DATABASE_URL (the SELECT-only role of QA) is required');
  const qa = createPool({ connectionString: process.env.R4_QA_DATABASE_URL, logger, applicationName: 'r4-trial-qa', max: 1 });
  const knowledge = storeKnowledgeRead(qa);
  startSalesWorkCalendar(process.env, logger);
  const artifacts = new PostgresArtifacts(qa);
  const registry = new AgentRegistry({ store: new PostgresAgentDefinitionStore(pool), clock: systemClock, logger });
  const skills = artifactReadMode(process.env, 'R4_SALES_SKILLS');
  // Read once for every bot: they are the same for all of them.
  const storeGraph = (await SignedStoreGraph.load(signedStoreGraphRead(qa), logger))?.start();
  const productFacts = (await ProductFactsSource.load(productFactsRead(qa), logger)).start();
  const bench = new TrialBench({
    pool, env: process.env, logger, model: model.description.model, budget, knowledge, controls, register: (definition) => registry.sync([definition]), library: new PostgresArtifacts(pool),
    skillSet: async (name) => {
      const found = await readArtifact(artifacts, skillSetKind(name), skills);
      return found && skillSetSchema.parse(found.content);
    },
    composeWorker: (production, own) => composeWorker(production, pool, model.provider, logger, { ...(storeGraph ? { storeGraph } : {}), productFacts, storeKnowledge: knowledge, ...own }).bindings,
  });
  const app = buildTrialApp({ bench, reads: qaReads(pool, systemClock, logger), tokenSha256: process.env.R4_TRIAL_TOKEN_SHA256, logger });
  await app.listen({ host: '127.0.0.1', port: Number(process.env.R4_TRIAL_PORT ?? 8098) });
  logger.info({ event: 'service.composed', model: model.description.model, capUsd: budget.capUsd }, 'trial chat ready');
  const stop = () => void app.close().then(() => bench.close()).then(() => Promise.all([pool.end(), qa.end()])).then(() => process.exit(0), () => process.exit(1));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function validate(): Promise<void> {
  const git = gitState();
  const id = `pval_${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const results: ScenarioResult[] = [];
  for (const scenario of VALIDATION_SCENARIOS) {
    const result = await scenario.run(adminDatabaseUrl(process.env));
    results.push(result);
    print(`${result.checks.every((c) => c.passed) ? 'PASS' : 'FAIL'} ${result.id} — ${result.title}`);
    for (const c of result.checks) print(`   ${c.passed ? 'ok  ' : 'FAIL'} ${c.id}: ${c.detail}`);
  }
  const passed = results.every((r) => r.checks.every((c) => c.passed));
  const report = assertProductionComposition(SALES_PRODUCTION_PROFILE, [{ domain: 'sales-workspace', bindingKind: 'internal' }], ['sales.workspace.update']);
  const effects = results.map((r) => ({
    scenario: r.id,
    inboundEvents: r.metrics.inbound_received, duplicates: r.metrics.inbound_duplicate,
    outboundAttempts: r.metrics.outbound_dispatch_attempted, outboundAccepted: r.metrics.outbound_accepted, confirmedDeliveries: r.metrics.outbound_delivered,
    unknownOutcomes: r.metrics.outbound_unknown, domainReads: 0, domainWrites: r.metrics.writes_by_capability, approvals: r.metrics.approvals, humanInterventions: r.metrics.human_handoffs,
    realProviderSubmissions: 0, realCustomerMessages: 0,
  }));
  const files = {
    'manifest.json': stableJson({ validationId: id, kind: 'offline-production-validation', gitSha: git.sha, gitDirty: git.dirty, ...validationIdentity(), channelBinding: 'local fake WhatsApp Cloud API (loopback)', model: 'scripted stand-in (FakeModelProvider)', network: false, realCustomerTraffic: false, passed }),
    'bindings.json': stableJson({ domains: report.domains, capabilities: report.capabilities, writes: report.writes, channel: SALES_PRODUCTION_PROFILE.channel }),
    'results.json': stableJson(results.map((r) => ({ id: r.id, title: r.title, checks: r.checks }))),
    'effects.json': stableJson(effects),
    'metrics.json': stableJson(results.map((r) => ({ scenario: r.id, metrics: r.metrics }))),
    'evaluation-summary.json': stableJson(results.map((r) => ({ scenario: r.id, evaluation: r.evaluation }))),
    'report.md': [`# Production validation ${id}`, '', `Offline (no network, no credentials, no real person). Git ${git.sha}${git.dirty ? ' (dirty)' : ''}. Profile ${profileLabel(SALES_PRODUCTION_PROFILE)} (${profileFingerprint(SALES_PRODUCTION_PROFILE).slice(0, 12)}).`, '', ...results.flatMap((r) => [`## ${r.id} — ${r.title}`, '', ...r.checks.map((c) => `- ${c.passed ? 'PASS' : 'FAIL'} \`${c.id}\` — ${c.detail}`), '']), `Result: **${passed ? 'PASSED' : 'FAILED'}**`, ''].join('\n'),
  };
  const dir = writeArtifacts(join(resolve('artifacts'), 'production-validation', id), files, { secrets: [...Object.values(VALIDATION_SECRETS), ...secretsFromEnv(process.env, ['R4_MODEL_API_KEY', 'R4_WHATSAPP_APP_SECRET', 'R4_WHATSAPP_ACCESS_TOKEN', 'R4_WHATSAPP_VERIFY_TOKEN', 'R4_PROD_IDENTITY_HASH_KEY', 'R4_CATALOG_API_KEY'])] });
  print(`\n${passed ? 'PASSED' : 'FAILED'} — artifacts: ${dir}`);
  if (!passed) process.exitCode = 1;
}

async function smoke(production: ReturnType<typeof loadProductionConfig>): Promise<void> {
  const problems: string[] = [];
  if (!production.config.allowNetwork) problems.push('R4_PROD_ALLOW_NETWORK is not "true"');
  if (production.config.rollout.percent !== 0) problems.push('the smoke only runs with an allowlist-only rollout (R4_PROD_ROLLOUT_PERCENT=0)');
  const recipient = process.env.R4_PROD_SMOKE_RECIPIENT;
  const phone = process.env.R4_WHATSAPP_PHONE_NUMBER_ID;
  if (!recipient || !phone) problems.push('R4_PROD_SMOKE_RECIPIENT (an internal/test identity) and R4_WHATSAPP_PHONE_NUMBER_ID are required');
  else if (!production.config.rollout.allowlist.includes(conversationKey(production.secrets.identityHashKey, 'whatsapp', phone, recipient))) problems.push('R4_PROD_SMOKE_RECIPIENT is not in R4_PROD_ROLLOUT_ALLOWLIST');
  if (!configuredModelProvider(process.env)) problems.push('no real model configured (R4_MODEL_*)');
  if (!process.env.R4_DATABASE_URL) problems.push('R4_DATABASE_URL is required (a migrated production/staging database)');
  try {
    loadWhatsAppCloudConfig(process.env, { allowNetwork: production.config.allowNetwork });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (problems.length > 0) {
    print(`real-channel smoke NOT executed (external configuration pending):\n- ${problems.join('\n- ')}`);
    process.exitCode = 2;
    return;
  }
  const pool = createPool({ connectionString: process.env.R4_DATABASE_URL!, logger: createLogger({ service: 'smoke', level: 'silent' }), applicationName: 'production-smoke', max: 2 });
  try {
    const store = new PostgresProductionStore(pool);
    if (!(await store.readControls()).state.globalEnabled) {
      print('real-channel smoke NOT executed: autonomy is disabled (kill switch engaged). An operator must release it explicitly first (POST /v1/production/controls); this command never does.');
      process.exitCode = 2;
      return;
    }
    print('smoke: run the gateway (--gateway, publicly reachable webhook URL) and the worker (--worker) with this same configuration, then send one message from the allowlisted identity.');
    const key = conversationKey(production.secrets.identityHashKey, 'whatsapp', phone!, recipient!);
    const deadline = Date.now() + Number(process.env.R4_PROD_SMOKE_WAIT_MS ?? 300_000);
    for (;;) {
      const binding = await store.findOpenBinding('whatsapp', key);
      const outbound = binding?.taskId ? await store.outboundForTask(binding.taskId) : [];
      const accepted = outbound.find((o) => o.providerMessageId !== null);
      if (accepted && (accepted.status === 'delivered' || accepted.status === 'read' || Date.now() > deadline)) {
        const git = gitState();
        const id = `psmoke_${new Date().toISOString().replace(/[:.]/g, '-')}`;
        const files = {
          'manifest.json': stableJson({ smokeId: id, kind: 'real-channel-smoke', gitSha: git.sha, gitDirty: git.dirty, profile: profileLabel(workerProfile(production)), conversationKey: `${key.slice(0, 12)}…`, rolloutFingerprint: rolloutFingerprint(production.config.rollout) }),
          'outbound.json': stableJson(outbound.map((o) => ({ outboundId: o.outboundId, status: o.status, attempts: o.attempts, providerMessageIdKnown: o.providerMessageId !== null, acceptedAt: o.acceptedAt, deliveredAt: o.deliveredAt, readAt: o.readAt }))),
          'metrics.json': stableJson(await store.metrics()),
        };
        print(`smoke result: provider accepted; final status ${accepted.status} — ${writeArtifacts(join(resolve('artifacts'), 'production-validation', id), files, { secrets: secretsFromEnv(process.env, ['R4_MODEL_API_KEY', 'R4_WHATSAPP_APP_SECRET', 'R4_WHATSAPP_ACCESS_TOKEN', 'R4_WHATSAPP_VERIFY_TOKEN', 'R4_PROD_IDENTITY_HASH_KEY', 'R4_CATALOG_API_KEY']) })}`);
        return;
      }
      if (Date.now() > deadline) {
        print('smoke timed out: no provider-accepted response for the allowlisted identity');
        process.exitCode = 1;
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
