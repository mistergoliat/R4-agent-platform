import type pg from 'pg';
import type { WebBudgetState, WebOutboundAdapter } from '@r4-adapters/web';

/**
 * (Owner decision 2026-11-30, canvas «Chat web: tope de gasto diario», option A) A daily cap on what the store website
 * chat spends on the model. R4 measures the day's spend and tells the edge the state; the edge applies it:
 *   open        under the cap: everything as usual;
 *   new_closed  at the cap: new conversations get the «sigue por WhatsApp» notice, ongoing ones continue;
 *   closed      at the cap plus the grace (20 %): every message gets the notice.
 * The day starts at 00:00 in Chile. Spend = the web agent's run tokens × the configured prices, the same formula the
 * console shows (R4_PRICE_INPUT_USD_PER_M / R4_PRICE_OUTPUT_USD_PER_M): known at once, unlike the provider's bill.
 */
export interface WebBudgetConfig {
  readonly capUsd: number;
  readonly inputUsdPerM: number;
  readonly outputUsdPerM: number;
}

export const WEB_BUDGET_GRACE = 0.2;
const DAY_ZONE = 'America/Santiago';
const REPORT_TIMEOUT_MS = 3_000;

/** R4_WEB_DAILY_SPEND_CAP_USD unset or empty = no cap. With a cap, both prices are required (no silent zero cost). */
export function loadWebBudget(env: Readonly<Record<string, string | undefined>>): WebBudgetConfig | null {
  const raw = env.R4_WEB_DAILY_SPEND_CAP_USD?.trim();
  if (!raw) return null;
  const number = (name: string, value: string | undefined): number => {
    const n = Number(value?.trim());
    if (!value?.trim() || !Number.isFinite(n) || n < 0) throw new Error(`R4_WEB_DAILY_SPEND_CAP_USD needs ${name} (a number >= 0)`);
    return n;
  };
  const capUsd = Number(raw);
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error('R4_WEB_DAILY_SPEND_CAP_USD must be a number > 0');
  return { capUsd, inputUsdPerM: number('R4_PRICE_INPUT_USD_PER_M', env.R4_PRICE_INPUT_USD_PER_M), outputUsdPerM: number('R4_PRICE_OUTPUT_USD_PER_M', env.R4_PRICE_OUTPUT_USD_PER_M) };
}

export function webBudgetState(spentUsd: number, capUsd: number): WebBudgetState {
  if (spentUsd >= capUsd * (1 + WEB_BUDGET_GRACE)) return 'closed';
  return spentUsd >= capUsd ? 'new_closed' : 'open';
}

export const WEB_BUDGET_WARN = 0.8;
/** 0 under 80 %, 1 from 80 %, 2 from the cap, 3 from the cap + 20 %. */
export function webBudgetAlertLevel(spentUsd: number, capUsd: number): number {
  if (spentUsd >= capUsd * (1 + WEB_BUDGET_GRACE)) return 3;
  if (spentUsd >= capUsd) return 2;
  return spentUsd >= capUsd * WEB_BUDGET_WARN ? 1 : 0;
}

export interface WebBudgetAlert { readonly title: string; readonly message: string; readonly priority: number }
const usdText = (n: number) => `US$ ${n.toFixed(2).replace('.', ',')}`;
/** Plain words for the owner's phone; amounts only, never customer data. */
export function webBudgetAlert(level: number, spentUsd: number, capUsd: number): WebBudgetAlert {
  const spent = `${usdText(spentUsd)} de ${usdText(capUsd)}`;
  if (level >= 3) return { title: 'Chat web detenido hasta las 00:00', message: `Pasó el tope más 20 % (${spent}). Todos los mensajes reciben el aviso de WhatsApp. Puedes subir el tope en la consola (Autonomía).`, priority: 5 };
  if (level === 2) return { title: 'Chat web llegó al tope diario', message: `${spent}. Las conversaciones nuevas reciben el aviso de WhatsApp; las que ya estaban siguen hasta un 20 % más.`, priority: 4 };
  return { title: 'Chat web al 80 % del tope diario', message: `${spent} hoy. Sin cambios para los clientes todavía.`, priority: 3 };
}

/** ntfy, like the other R4 alerts (NTFY_SERVER default https://ntfy.sh, NTFY_TOPIC); null without a topic. */
export function ntfyBudgetNotifier(env: Readonly<Record<string, string | undefined>>, fetchImpl: typeof fetch = fetch): ((alert: WebBudgetAlert) => Promise<void>) | null {
  const topic = env.NTFY_TOPIC?.trim();
  if (!topic) return null;
  const server = env.NTFY_SERVER?.trim() || 'https://ntfy.sh';
  return async (alert) => {
    const res = await fetchImpl(server, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic, title: alert.title, message: alert.message, priority: alert.priority, tags: ['moneybag'] }), signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`ntfy ${res.status}`);
  };
}

/** What the agent's runs started since 00:00 in Chile cost so far (USD); (ADR-089) `agentId` null and a version: every agent's runs from that version on. */
export async function webSpendTodayUsd(pool: Pick<pg.Pool, 'query'>, agentId: string | null, config: WebBudgetConfig, now: Date, fromVersion = 0): Promise<number> {
  // ponytail: a scan of today's runs once a minute (no index on started_at); add one if agent_runs grows into millions.
  const { rows } = await pool.query<{ input: string; output: string }>(
    `select coalesce(sum(input_tokens), 0) as input, coalesce(sum(output_tokens), 0) as output from agent_runs
      where ($1::text is null or agent_id = $1) and agent_version >= $3 and started_at >= (date_trunc('day', $2::timestamptz at time zone '${DAY_ZONE}') at time zone '${DAY_ZONE}')`,
    [agentId, now.toISOString(), fromVersion],
  );
  const usage = rows[0] ?? { input: '0', output: '0' };
  return (Number(usage.input) * config.inputUsdPerM + Number(usage.output) * config.outputUsdPerM) / 1_000_000;
}

/**
 * Measures and reports every `intervalMs` (and once at start). Best effort: a failed read or report is logged and the
 * next tick tries again; the edge treats a state older than a few minutes as open (the cap never silences the chat by
 * accident). Logs only on a change of state. Returns stop().
 */
export function startWebBudgetReporter(options: {
  readonly pool: Pick<pg.Pool, 'query'>;
  readonly adapter: Pick<WebOutboundAdapter, 'reportBudget'>;
  readonly accountRef: string;
  readonly agentId: string;
  readonly config: WebBudgetConfig;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
  readonly intervalMs?: number;
  readonly now?: () => Date;
  /** The owner's phone alert (ntfy), once each time the day climbs to 80 %, to the cap and to the cap + 20 %. */
  readonly notify?: (alert: WebBudgetAlert) => Promise<void>;
}): () => void {
  const now = options.now ?? (() => new Date());
  let last: WebBudgetState | null = null;
  let level = 0;
  const tick = async () => {
    try {
      const spentUsd = await webSpendTodayUsd(options.pool, options.agentId, options.config, now());
      const state = webBudgetState(spentUsd, options.config.capUsd);
      if (state !== last) options.log('web.budget.state', { state, spentUsd: Math.round(spentUsd * 100) / 100, capUsd: options.config.capUsd });
      last = state;
      // ponytail: the level lives in memory; a restart above 80 % alerts once more (rare, and better than missing one).
      const reached = webBudgetAlertLevel(spentUsd, options.config.capUsd);
      if (reached > level && options.notify) void options.notify(webBudgetAlert(reached, spentUsd, options.config.capUsd)).catch(() => options.log('web.budget.notify_failed', { level: reached }));
      level = reached; // a new day starts at 0 again
      const delivered = await options.adapter.reportBudget({ accountRef: options.accountRef, state, spentUsd, capUsd: options.config.capUsd }, { timeoutMs: REPORT_TIMEOUT_MS });
      if (!delivered) options.log('web.budget.report_failed', { state });
    } catch (error) {
      options.log('web.budget.read_failed', { error: error instanceof Error ? error.message : String(error) });
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), options.intervalMs ?? 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
