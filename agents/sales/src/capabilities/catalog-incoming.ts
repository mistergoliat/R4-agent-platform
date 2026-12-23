import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { CapabilityRegistration } from '@r4/capability-runtime';
import { storeLevelOf, storeStockView, type StoreStockRead } from './catalog.js';
import { readDefinition } from './common.js';

/**
 * (ADR-066) catalog.incoming@1: whether products that cannot be bought now come in an import on its way, when they
 * reach the warehouse and, when the presale store offers them under Decision 6, that offer. Read-only.
 *
 * Two sources, each read whole and kept in memory per worker (Decision 4): Master's import list (Bearer token, read-only
 * on that list) and the presale store's public catalog (no token). A copy is renewed when older than 30 minutes, in the
 * background while the old one still serves; a copy older than 2 hours is never used. Without Master's copy the read is
 * `unavailable`; without the presale copy it answers the arrival only. The model never interprets an ETA: it receives
 * the sentence (Decision 2). Never quantities, balances or prices: only the presale discount % (Decision 6).
 *
 * (ADR-087) catalog.incoming@2 also says whether the physical store has each product: whoever asks when something arrives
 * may find it there today, and the agent does not always read the product to answer that.
 */
export const INCOMING_CAPABILITY_ID = 'catalog.incoming';
export const INCOMING_SCOPE = 'catalog.incoming.read';
/** The profile domain of this read (a Sales domain, not a Core one). */
export const INCOMING_DOMAIN = 'incoming';
export const INCOMING_CONTRACT_REF = 'ADR-066 (Master import list GET /api/preventas/importaciones, read-only token; presale store public catalog)';
export const INCOMING_REFRESH_MS = 30 * 60_000;
export const INCOMING_STALE_MS = 2 * 60 * 60_000;
/** A failed renewal is not retried for a minute: a source that is down is not called on every read. */
const RETRY_AFTER_MS = 60_000;
export const PRESALE_NOTE = 'sujeto a confirmación';

const MAX_MASTER_CHARS = 8 * 1024 * 1024;
const MAX_PRESALE_CHARS = 32 * 1024 * 1024;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const SKU = /^[\x21-\x7e](?:[\x20-\x7e]{0,62}[\x21-\x7e])?$/;
const LOT_CODE = /^[A-Za-z0-9._-]{1,80}$/;
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'] as const;

// ---------------------------------------------------------------------------------------------------------------------
// The two sources, parsed row by row: a field Master or the presale store adds is ignored, a malformed row is dropped.
// ---------------------------------------------------------------------------------------------------------------------

const masterRow = z.object({
  codigo_producto: z.string().trim().regex(SKU),
  estado_operacion: z.string().max(80),
  eta: z.string().regex(DATE).nullable().catch(null),
  eta_tipo: z.string().max(40).nullable().catch(null),
});
const masterAnswer = z.object({ items: z.array(z.unknown()) });

const presaleRow = z.object({
  codigo_compuesto: z.string().regex(LOT_CODE),
  descuento_preventa: z.number().min(0).lt(1),
  valid: z.boolean(),
  producto: z.object({ codigo: z.string().trim().regex(SKU), valid: z.union([z.boolean(), z.number()]) }),
  lote: z.object({ fecha_arribo: z.string().regex(DATE), estado: z.string().max(80), valid: z.boolean() }),
  stock: z.object({ stock_final: z.number() }).nullish(),
});
const presaleAnswer = z.object({ data: z.array(z.unknown()) });

/** Decision 3: what counts as on its way; the states that already arrived are dropped silently. */
const INCOMING_STATES = new Set(['en origen', 'en camino']);
const ARRIVED_STATES = new Set(['en bodega', 'en bodega - ingresado', 'ingresado a sap']);
const state = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const key = (sku: string) => sku.trim().toUpperCase();

export interface IncomingOperation { readonly eta: string | null; readonly etaType: string | null }
export interface PresaleLot { readonly lotCode: string; readonly discount: number; readonly arrival: string; readonly balance: number }
/** Master's copy: the operations on their way, by SKU (upper case). */
export type MasterIndex = ReadonlyMap<string, readonly IncomingOperation[]>;
/** The presale copy: the open lots (valid, not arrived), by SKU (upper case). Date and balance are checked per read. */
export type PresaleIndex = ReadonlyMap<string, readonly PresaleLot[]>;

/** What a load found that someone should look at: a code and a count, never a price or a quantity. */
export interface IncomingLoad { readonly source: 'master' | 'presale'; readonly ok: boolean; readonly code: string | null; readonly rows: number; readonly kept: number; readonly dropped: number; readonly unknownStates: readonly string[]; readonly durationMs: number }

export function indexMaster(items: readonly unknown[]): { index: MasterIndex; dropped: number; unknownStates: string[] } {
  const index = new Map<string, IncomingOperation[]>();
  const unknown = new Set<string>();
  let dropped = 0;
  for (const raw of items) {
    const row = masterRow.safeParse(raw);
    if (!row.success) { dropped += 1; continue; }
    const s = state(row.data.estado_operacion);
    if (!INCOMING_STATES.has(s)) {
      if (!ARRIVED_STATES.has(s)) unknown.add(row.data.estado_operacion.trim().slice(0, 40));
      continue;
    }
    const k = key(row.data.codigo_producto);
    index.set(k, [...(index.get(k) ?? []), { eta: row.data.eta, etaType: row.data.eta_tipo }]);
  }
  return { index, dropped, unknownStates: [...unknown] };
}

export function indexPresale(rows: readonly unknown[]): { index: PresaleIndex; dropped: number } {
  const index = new Map<string, PresaleLot[]>();
  let dropped = 0;
  for (const raw of rows) {
    const row = presaleRow.safeParse(raw);
    if (!row.success) { dropped += 1; continue; }
    const r = row.data;
    if (!r.valid || !r.producto.valid || !r.lote.valid || state(r.lote.estado) !== 'no llega aun' || !r.stock) continue;
    const k = key(r.producto.codigo);
    index.set(k, [...(index.get(k) ?? []), { lotCode: r.codigo_compuesto, discount: r.descuento_preventa, arrival: r.lote.fecha_arribo, balance: r.stock.stock_final }]);
  }
  return { index, dropped };
}

// ---------------------------------------------------------------------------------------------------------------------
// Decisions 2 and 6: the sentence and the offer, from the copies and today's date in Chile.
// ---------------------------------------------------------------------------------------------------------------------

/** Today's date in Chile, YYYY-MM-DD. */
export function chileToday(nowMs: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
}
const ddmmyyyy = (date: string) => date.split('-').reverse().join('-');

/** Decision 2: the earliest future real ETA, else the earliest future calculated one, else no date. */
export function arrivalOf(operations: readonly IncomingOperation[], today: string): { text: string; date: string | null } {
  const future = operations.filter((o) => o.eta !== null && o.eta >= today).sort((a, b) => a.eta!.localeCompare(b.eta!));
  const real = future.find((o) => o.etaType === 'real');
  if (real) return { text: `llega a bodega aproximadamente el ${ddmmyyyy(real.eta!)}`, date: real.eta };
  const calculated = future.find((o) => o.etaType === 'calculado_etd' || o.etaType === 'calculado_pago');
  if (calculated) {
    const [year, month, day] = calculated.eta!.split('-').map(Number) as [number, number, number];
    const half = day <= 15 ? 'primera' : 'segunda';
    return { text: `se espera en bodega para la ${half} quincena de ${MONTHS[month - 1]!}${String(year) === today.slice(0, 4) ? '' : ` de ${String(year)}`}`, date: calculated.eta };
  }
  return { text: 'viene en camino, sin fecha confirmada', date: null };
}

export type ReviewReason = 'presale_without_master' | 'presale_before_eta';

/** Decision 6: the open lot with balance, a future date and a date not before Master's ETA; the earliest of them. */
export function presaleOf(lots: readonly PresaleLot[], eta: string | null, today: string): { lot: PresaleLot | null; review: ReviewReason | null } {
  const open = lots.filter((l) => l.balance > 0 && l.arrival > today);
  if (open.length === 0 || eta === null) return { lot: null, review: null };
  const eligible = open.filter((l) => l.arrival >= eta).sort((a, b) => a.arrival.localeCompare(b.arrival));
  return eligible[0] ? { lot: eligible[0], review: null } : { lot: null, review: 'presale_before_eta' };
}

// ---------------------------------------------------------------------------------------------------------------------
// The copies in memory (Decision 4).
// ---------------------------------------------------------------------------------------------------------------------

export class IncomingUnavailable extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** One source kept in memory: renewed past 30 min (in the background while the copy is under 2 h), never used past 2 h. */
export class SnapshotCache<T> {
  #value: T | null = null;
  #at = 0;
  #tried = Number.NEGATIVE_INFINITY;
  #inflight: Promise<void> | null = null;
  readonly #load: () => Promise<T>;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;

  constructor(options: { readonly load: () => Promise<T>; readonly now: () => number; readonly onError?: (error: unknown) => void }) {
    this.#load = options.load;
    this.#now = options.now;
    this.#onError = options.onError ?? (() => undefined);
  }

  /** The copy and its time, or null when there is none under 2 hours old. */
  async current(): Promise<{ readonly value: T; readonly at: number } | null> {
    const age = this.#value === null ? Number.POSITIVE_INFINITY : this.#now() - this.#at;
    if (age > INCOMING_REFRESH_MS && this.#now() - this.#tried >= RETRY_AFTER_MS) this.#renew();
    if (age > INCOMING_STALE_MS && this.#inflight) await this.#inflight;
    return this.#value !== null && this.#now() - this.#at <= INCOMING_STALE_MS ? { value: this.#value, at: this.#at } : null;
  }

  #renew(): void {
    if (this.#inflight) return;
    this.#tried = this.#now();
    this.#inflight = this.#load().then(
      (value) => {
        this.#value = value;
        this.#at = this.#now();
      },
      (error: unknown) => this.#onError(error),
    ).finally(() => {
      this.#inflight = null;
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Configuration and the two HTTP reads (transport only).
// ---------------------------------------------------------------------------------------------------------------------

export interface IncomingConfig {
  readonly masterUrl: string;
  readonly masterToken: string;
  /** The presale store's public catalog and its product page base; both null when presale is off. */
  readonly presaleCatalogUrl: string | null;
  readonly presaleStoreUrl: string | null;
  readonly timeoutMs: number;
}

/**
 * Configuration (required once a profile grants catalog.incoming; a malformed value is an error, never a fallback):
 *   R4_MASTER_BASE_URL         Master (https; http only on loopback)
 *   R4_MASTER_API_TOKEN        R4's dedicated token, read-only on the import list (secret: never printed)
 *   R4_PRESALE_CATALOG_URL     the presale store's public catalog read (https); together with
 *   R4_PRESALE_STORE_URL       the presale store, for the product links. Both absent = no presale offers.
 *   R4_INCOMING_TIMEOUT_MS     optional, 1000-15000 ms per source read (default 8000)
 * A non-loopback URL also needs R4_PROD_ALLOW_NETWORK=true.
 */
export function loadIncomingConfig(env: Readonly<Record<string, string | undefined>>, options: { readonly allowNetwork: boolean }): IncomingConfig {
  const refuse = (reason: string) => new Error(`refusing catalog.incoming: ${reason}`);
  const url = (name: string): string => {
    let parsed: URL;
    try {
      parsed = new URL(env[name]?.trim() ?? '');
    } catch {
      throw refuse(`${name} is missing or not a URL`);
    }
    if (parsed.hash || parsed.username || parsed.password) throw refuse(`${name} must not carry credentials or a fragment`);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) throw refuse(`${name} must be https (http only on loopback)`);
    if (!loopback && !options.allowNetwork) throw refuse(`a non-loopback ${name} requires R4_PROD_ALLOW_NETWORK=true`);
    return parsed.toString().replace(/\/+$/, '');
  };
  const masterUrl = url('R4_MASTER_BASE_URL');
  const masterToken = env.R4_MASTER_API_TOKEN?.trim() ?? '';
  if (!/^[\x21-\x7e]{20,512}$/.test(masterToken)) throw refuse('R4_MASTER_API_TOKEN is missing or not a plausible token');
  const presaleOn = Boolean(env.R4_PRESALE_CATALOG_URL?.trim() || env.R4_PRESALE_STORE_URL?.trim());
  const rawTimeout = env.R4_INCOMING_TIMEOUT_MS?.trim();
  const timeoutMs = !rawTimeout ? 8_000 : /^\d{1,5}$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
  if (!(timeoutMs >= 1_000 && timeoutMs <= 15_000)) throw refuse('R4_INCOMING_TIMEOUT_MS must be an integer between 1000 and 15000');
  return Object.freeze({ masterUrl, masterToken, presaleCatalogUrl: presaleOn ? url('R4_PRESALE_CATALOG_URL') : null, presaleStoreUrl: presaleOn ? url('R4_PRESALE_STORE_URL') : null, timeoutMs });
}

/** The subset of `fetch` the reads use (injected). `redirect: 'manual'`: a 3xx is never followed. */
export type IncomingFetch = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'manual' }) => Promise<{ status: number; text(): Promise<string> }>;

export async function readJson(fetcher: IncomingFetch, url: string, headers: Record<string, string>, timeoutMs: number, maxChars: number): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  let raw: string;
  try {
    const response = await fetcher(url, { method: 'GET', headers: { accept: 'application/json', ...headers }, signal, redirect: 'manual' });
    if (response.status !== 200) throw new IncomingUnavailable(`http_${String(response.status)}`);
    raw = await response.text();
  } catch (error) {
    if (error instanceof IncomingUnavailable) throw error;
    throw new IncomingUnavailable(signal.aborted ? 'timeout' : 'unreachable');
  }
  if (raw.length > maxChars) throw new IncomingUnavailable('too_large');
  try {
    return JSON.parse(raw);
  } catch {
    throw new IncomingUnavailable('invalid_response');
  }
}

export interface IncomingSources {
  readonly master: SnapshotCache<MasterIndex>;
  readonly presale: SnapshotCache<PresaleIndex> | null;
  readonly presaleStoreUrl: string | null;
}

/** The two copies over HTTP. Nothing is called until the first read; the token is never logged. */
export function incomingSources(config: IncomingConfig, options: { readonly fetch: IncomingFetch; readonly now?: () => number; readonly onLoad?: (event: IncomingLoad) => void }): IncomingSources {
  const now = options.now ?? Date.now;
  const report = (event: IncomingLoad) => {
    try {
      options.onLoad?.(event);
    } catch {
      // Metrics never change an outcome.
    }
  };
  const failed = (source: IncomingLoad['source'], started: number) => (error: unknown) =>
    report({ source, ok: false, code: error instanceof IncomingUnavailable ? error.code : 'error', rows: 0, kept: 0, dropped: 0, unknownStates: [], durationMs: Math.round(performance.now() - started) });
  let masterStarted = 0;
  let presaleStarted = 0;
  const master = new SnapshotCache<MasterIndex>({
    now,
    load: async () => {
      masterStarted = performance.now();
      const answer = masterAnswer.safeParse(await readJson(options.fetch, `${config.masterUrl}/api/preventas/importaciones`, { authorization: `Bearer ${config.masterToken}` }, config.timeoutMs, MAX_MASTER_CHARS));
      if (!answer.success) throw new IncomingUnavailable('invalid_response');
      const { index, dropped, unknownStates } = indexMaster(answer.data.items);
      report({ source: 'master', ok: true, code: null, rows: answer.data.items.length, kept: index.size, dropped, unknownStates, durationMs: Math.round(performance.now() - masterStarted) });
      return index;
    },
    onError: (error) => failed('master', masterStarted)(error),
  });
  const presaleCatalogUrl = config.presaleCatalogUrl;
  const presale = presaleCatalogUrl === null ? null : new SnapshotCache<PresaleIndex>({
    now,
    load: async () => {
      presaleStarted = performance.now();
      const answer = presaleAnswer.safeParse(await readJson(options.fetch, presaleCatalogUrl, {}, config.timeoutMs, MAX_PRESALE_CHARS));
      if (!answer.success) throw new IncomingUnavailable('invalid_response');
      const { index, dropped } = indexPresale(answer.data.data);
      report({ source: 'presale', ok: true, code: null, rows: answer.data.data.length, kept: index.size, dropped, unknownStates: [], durationMs: Math.round(performance.now() - presaleStarted) });
      return index;
    },
    onError: (error) => failed('presale', presaleStarted)(error),
  });
  return { master, presale, presaleStoreUrl: config.presaleStoreUrl };
}

// ---------------------------------------------------------------------------------------------------------------------
// The capability.
// ---------------------------------------------------------------------------------------------------------------------

export const incomingInput = z.strictObject({ skus: z.array(z.string().trim().regex(SKU)).min(1).max(10) });
export type IncomingInput = z.infer<typeof incomingInput>;
const presaleOffer = z.strictObject({ discountPercent: z.int().min(0).max(99), deliveryFrom: z.string(), url: z.string(), note: z.literal(PRESALE_NOTE) });
const incomingProduct = z.strictObject({ sku: z.string(), incoming: z.boolean(), arrivalText: z.string().nullable(), presale: presaleOffer.nullable(), storeStock: storeStockView.optional() });
export const incomingOutput = z.union([
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('ok'), asOf: z.string(), products: z.array(incomingProduct).max(10) }),
]);
export type IncomingOutput = z.infer<typeof incomingOutput>;
type IncomingProduct = z.infer<typeof incomingProduct>;

/** What a read did, for metrics and for review (Decisions 3 and 6): SKUs and codes only, never a price or a quantity. */
export interface IncomingOutcome {
  readonly outcome: 'ok' | 'unavailable';
  readonly skus: number;
  readonly incoming: number;
  readonly presale: number;
  readonly review: readonly { readonly sku: string; readonly reason: ReviewReason }[];
  readonly durationMs: number;
}

export interface IncomingDeps {
  readonly sources: IncomingSources;
  /** (ADR-087) What the physical store has; only the profiles that declare it. */
  readonly storeStock?: StoreStockRead | undefined;
  readonly now?: () => number;
  readonly onOutcome?: (event: IncomingOutcome) => void;
}

export const INCOMING_STORE_NOTE = ' storeStock is what the physical store has of it (available, few, none or unknown): when it is available or few, say first that it is at the store.';

export function incomingCapability(deps: IncomingDeps): CapabilityRegistration<IncomingInput, IncomingOutput> {
  const now = deps.now ?? Date.now;
  return {
    definition: readDefinition({
      capabilityId: INCOMING_CAPABILITY_ID,
      ...(deps.storeStock ? { version: 2 } : {}),
      description:
        'Says whether store products that cannot be bought now come in an import on its way, and when they reach the warehouse. Input: skus, up to 10 SKUs of products or variants exactly as the catalog reads return them. For each: incoming=false means it is not among the imports on their way: say you do not have it among what is coming, never a date, and ask them to confirm the product or offer a person. incoming=true: write arrivalText as returned (the warehouse arrival: a date, a half-month or no confirmed date) and add that delivery comes after it. presale, when present, means they can secure the product by buying it in the presale store; say so in those words, never as a reservation (never «reservar» or «apartar»): say the discount (discountPercent %, only when above 0), the estimated delivery from deliveryFrom and the link url exactly as returned (the only link you write for it), always with «sujeto a confirmación». Without presale, never mention presale. Never state quantities, units, balances or prices, and never reserve, hold or sell in the chat; if asked how many come, say plainly that you can only tell whether it comes and when, and never ask the team for it: whoever wants to secure it buys in the presale store through that link. status=unavailable: say nothing about arrivals and continue as without this tool.' + (deps.storeStock ? INCOMING_STORE_NOTE : ''),
      owner: 'master',
      requiredScopes: [INCOMING_SCOPE],
      freshnessTtlMs: INCOMING_REFRESH_MS,
      timeoutMs: 20_000,
    }),
    input: incomingInput,
    output: incomingOutput,
    handler: async (input) => {
      const started = performance.now();
      const report = (event: Omit<IncomingOutcome, 'durationMs'>) => {
        try {
          deps.onOutcome?.({ ...event, durationMs: Math.round(performance.now() - started) });
        } catch {
          // Metrics never change an outcome.
        }
      };
      const skus = [...new Set(input.skus)];
      const [master, presale, levels] = await Promise.all([deps.sources.master.current(), deps.sources.presale?.current() ?? Promise.resolve(null), deps.storeStock?.() ?? Promise.resolve(null)]);
      if (!master) {
        report({ outcome: 'unavailable', skus: skus.length, incoming: 0, presale: 0, review: [] });
        return { status: 'unavailable' as const };
      }
      const today = chileToday(now());
      const review: { sku: string; reason: ReviewReason }[] = [];
      const products = skus.map((sku): IncomingProduct => {
        const operations = master.value.get(key(sku));
        const store = deps.storeStock ? { storeStock: storeLevelOf(levels, sku) } : {};
        const lots = presale?.value.get(key(sku)) ?? [];
        if (!operations) {
          if (lots.some((l) => l.balance > 0 && l.arrival > today)) review.push({ sku, reason: 'presale_without_master' });
          return { sku, incoming: false, arrivalText: null, presale: null, ...store };
        }
        const arrival = arrivalOf(operations, today);
        const offer = deps.sources.presaleStoreUrl ? presaleOf(lots, arrival.date, today) : { lot: null, review: null };
        if (offer.review) review.push({ sku, reason: offer.review });
        const lot = offer.lot;
        return {
          sku, incoming: true, arrivalText: arrival.text,
          presale: lot ? { discountPercent: Math.round(lot.discount * 100), deliveryFrom: ddmmyyyy(lot.arrival), url: `${deps.sources.presaleStoreUrl!}/producto/${encodeURIComponent(lot.lotCode)}`, note: PRESALE_NOTE } : null,
          ...store,
        };
      });
      report({ outcome: 'ok', skus: skus.length, incoming: products.filter((p) => p.incoming).length, presale: products.filter((p) => p.presale).length, review });
      return { status: 'ok' as const, asOf: new Date(Math.min(master.at, presale?.at ?? master.at)).toISOString(), products };
    },
  };
}
