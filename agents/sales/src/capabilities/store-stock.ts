import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { STORE_LEVELS, type StoreLevel, type StoreStockRead } from './catalog.js';
import { IncomingUnavailable, SnapshotCache, readJson } from './catalog-incoming.js';
import { deskSignature, type DeskIngestConfig } from './desk-opportunity.js';

/**
 * (ADR-087) What the physical store has of each product, read from the sales desk: a level per SKU, never a count. The
 * whole list is kept in memory per worker like the import list (renewed past 30 minutes, never used past 2 hours). When
 * the desk does not answer, every product is unknown and the agent asks the team, as without this read.
 */
const PATH = '/api/r4/store-stock';
/** A product read waits for this one at most this long, and only when there is no recent copy. */
const TIMEOUT_MS = 3_000;
const MAX_CHARS = 1024 * 1024;

const answer = z.object({ levels: z.record(z.string().min(1).max(64), z.enum(STORE_LEVELS)) });

/** What a load found: a code and a count of products, never a level. */
export interface StoreStockLoad { readonly ok: boolean; readonly code: string | null; readonly products: number; readonly durationMs: number }

export function storeStockRead(desk: DeskIngestConfig & { readonly fetch?: (url: string, init: RequestInit) => Promise<Response> }, options: { readonly now?: () => number; readonly onLoad?: (event: StoreStockLoad) => void } = {}): StoreStockRead {
  const now = options.now ?? Date.now;
  const send = desk.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const url = new URL(PATH, desk.url).toString();
  let started = 0;
  const report = (event: Omit<StoreStockLoad, 'durationMs'>) => {
    try {
      options.onLoad?.({ ...event, durationMs: Math.round(performance.now() - started) });
    } catch {
      // Metrics never change an outcome.
    }
  };
  const cache = new SnapshotCache<ReadonlyMap<string, StoreLevel>>({
    now,
    load: async () => {
      started = performance.now();
      // Signed like the desk's records, over the path instead of a body.
      const at = String(Math.floor(now() / 1000));
      const read = answer.safeParse(await readJson(send, url, { 'x-r4-timestamp': at, 'x-r4-signature': deskSignature(desk.key, at, PATH) }, TIMEOUT_MS, MAX_CHARS));
      if (!read.success) throw new IncomingUnavailable('invalid_response');
      const levels = new Map(Object.entries(read.data.levels).map(([sku, level]) => [sku.trim().toUpperCase(), level]));
      report({ ok: true, code: null, products: levels.size });
      return levels;
    },
    onError: (error) => report({ ok: false, code: error instanceof IncomingUnavailable ? error.code : 'error', products: 0 }),
  });
  return async () => (await cache.current())?.value ?? null;
}
