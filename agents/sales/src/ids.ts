/** Identifiers of the Sales agent pack. Namespaced by owner; none of them exists in R4 Core. */
export const SALES_AGENT_ID = 'sales';
/** (ADR-046) The same Sales pack, configured for the store website chat: its own definition line, never a `sales` version. */
export const SALES_WEB_AGENT_ID = 'sales-web';
/** (ADR-060, ADR-053) The same Sales pack in Meta direct messages, one agent per channel: its own definition lines. */
export const SALES_INSTAGRAM_AGENT_ID = 'sales-instagram';
export const SALES_FACEBOOK_AGENT_ID = 'sales-facebook';
/** (ADR-088) The brands with their own accounts: one agent per brand (`brand-<brand>`), one profile per network. */
export const SALES_BRANDS = ['hwm', 'obelix', 'promachine'] as const;
/** (ADR-088; ADR-090: the last version of each can use skills) Every profile whose agent speaks with the voice of its account. Strings: the label-keyed lists import them. */
export const SALES_BRAND_VOICE_LABELS: readonly string[] = [
  ...['sales-instagram@5', 'sales-facebook@5', ...SALES_BRANDS.flatMap((b) => [`brand-${b}-instagram@1`, `brand-${b}-facebook@1`])],
  ...['sales-instagram@6', 'sales-facebook@6', ...SALES_BRANDS.flatMap((b) => [`brand-${b}-instagram@2`, `brand-${b}-facebook@2`])],
];
export const SALES_TASK_TYPE = 'sales.conversation';

export const CAPABILITY_IDS = {
  customerContext: 'customer.get_context',
  catalogSearch: 'catalog.search',
  productContext: 'catalog.get_product_context',
  shippingQuote: 'shipping.quote',
  workspaceUpdate: 'sales.workspace.update',
  quoteCreate: 'quote.create',
} as const;

/**
 * (R4-J3E) Capabilities of autonomous quote issuance, composed only by
 * sales-production@5 (and its isolated canary). Kept out of CAPABILITY_IDS:
 * the reference composition and @1–@4 never register them.
 */
export const AUTONOMOUS_QUOTE_CAPABILITY_IDS = {
  /** READ: the commercial snapshot the workspace would issue. */
  quotePreview: 'quote.preview',
} as const;

/**
 * (ADR-045) Capabilities of the lane profile (sales-production@13) only: Catalog V2 Discover. Kept out of
 * CAPABILITY_IDS: the reference composition and @1–@12 never register it.
 */
export const LANE_CAPABILITY_IDS = {
  /** READ: need → candidates, Catalog V2 Discover. */
  catalogDiscover: 'catalog.discover',
  /** (graph A/B, sales-web@8/@9 only): READ, anchors → store-curated complements. */
  catalogSetComplements: 'catalog.set_complements',
  /** (home-gym builder, sales-web@10+): READ, one build step → up to three compatible options within the budget. */
  catalogBuildStep: 'catalog.build_step',
  /** (sales-web@12+): READ, a product → its second selection and sellable replacements (store graph). */
  catalogReplacements: 'catalog.replacements',
  /** (sales-web@24+): READ, up to 8 products' contexts in one call (each item = what catalog.get_product_context returns). */
  catalogProductsContext: 'catalog.get_products_context',
} as const;

/**
 * (R4 Checkout integration, contract R-2) Checkout capabilities, composed only by the checkout lane profile
 * (sales-production@15). Kept out of CAPABILITY_IDS: no earlier profile or the reference composition registers them.
 */
export const CHECKOUT_CAPABILITY_IDS = {
  /** FINANCIAL: create (or recover) the Checkout session of an issued quote and let Quote prepare the cart. */
  startPurchase: 'checkout.start_purchase',
  /** FINANCIAL: read first; a new payment attempt only when allowed; the platform sends the link. */
  requestPaymentLink: 'checkout.request_payment_link',
  /** READ: Checkout's status mapped by the contract (§6). */
  purchaseStatus: 'checkout.purchase_status',
} as const;

export const CHECKOUT_SCOPES = {
  purchase: 'checkout.purchase',
  read: 'checkout.read',
} as const;

export const SCOPES = {
  customerRead: 'customer.read',
  catalogRead: 'catalog.read',
  shippingRead: 'shipping.read',
  workspaceWrite: 'sales.workspace.write',
  quoteCreate: 'quote.create',
} as const;

export const WORKSPACE_SOURCE_ID = 'sales.workspace';
/** (M3) The conversation's earlier quotes with their current Quote V2 state. */
export const QUOTE_RECOVERY_SOURCE_ID = 'sales.quote_recovery';
/** (ADR-076) The owner-signed store knowledge (ADR-052 knowledge entries). */
export const STORE_KNOWLEDGE_SOURCE_ID = 'sales.store_knowledge';
/** (sales-web@46) Outside service hours: when the team answers (workspace/team-hours-source.ts). */
export const TEAM_HOURS_SOURCE_ID = 'sales.team_hours';
