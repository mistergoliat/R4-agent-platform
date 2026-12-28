import type { StructuredLogger } from '@r4/observability';

/**
 * (owner 2026-12-17, ADR-055 rev. 2) The company's work calendar: the days the Las Condes store (site `LC`) does not
 * work, and the days it closes early. Sales' service hours (service-hours.ts) and its messages on its own initiative
 * (the contact gate) never fall on them. Read in the background (`startSalesWorkCalendar`); until a read succeeds, and
 * for any day it could not read, only the weekly hours apply. Configured by R4_WORK_CALENDAR_URL (the calendar API's
 * base, `…/api/v1/calendario`) and R4_WORK_CALENDAR_KEY (a read-only key); without them, off.
 */
export const SALES_WORK_CALENDAR_SITE = 'LC';
/** Days read ahead, today included (the longest look ahead is the next opening, at most a few days away). */
export const SALES_WORK_CALENDAR_DAYS = 14;
export const SALES_WORK_CALENDAR_REFRESH_MS = 60 * 60_000;

const DAY_MS = 86_400_000;
const CHILE_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' });
const CHILE_CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** The Chilean date of an instant, `YYYY-MM-DD`. */
export const chileDay = (at: Date): string => CHILE_DAY.format(at);

/** Chilean date → the minute of the day service ends (0: no service that day). Days not here follow the weekly hours. */
let closings: ReadonlyMap<string, number> = new Map();

/** The minute of the day service ends on the Chilean date of `at`, or null (a normal day, or one not known). */
export function salesClosingMinute(at: Date): number | null {
  return closings.get(chileDay(at)) ?? null;
}

/** True when the calendar has ended service at `at`: the contact gate's `closed`. */
export function salesCalendarClosed(at: Date): boolean {
  const end = salesClosingMinute(at);
  if (end === null) return false;
  const p = Object.fromEntries(CHILE_CLOCK.formatToParts(at).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute) >= end;
}

/** The known days off and early closings (date → minute), sorted. */
export const salesClosings = (): readonly (readonly [string, number])[] => [...closings].sort(([a], [b]) => a.localeCompare(b));

/** Replaces what is known (tests; the reader). */
export function setSalesClosings(next: ReadonlyMap<string, number>): void {
  closings = new Map(next);
}

/**
 * One `dia/{fecha}` answer → the minute service ends: `hora_cierre` on a short day (`jornada: especial`), 0 on a day
 * not worked (`habil: false`), null on a working day; undefined when the answer cannot be read.
 */
export function calendarDayClosing(body: unknown): number | null | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const b = body as { readonly habil?: unknown; readonly jornada?: unknown; readonly hora_cierre?: unknown };
  const close = typeof b.hora_cierre === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(b.hora_cierre) : null;
  if (b.jornada === 'especial' && close) return Number(close[1]) * 60 + Number(close[2]);
  if (b.habil === false) return 0;
  if (b.habil === true) return null;
  return undefined;
}

export interface SalesWorkCalendarConfig {
  readonly url: string;
  readonly key: string;
}

export function loadSalesWorkCalendar(env: Readonly<Record<string, string | undefined>>): SalesWorkCalendarConfig | null {
  const url = env.R4_WORK_CALENDAR_URL?.trim().replace(/\/+$/, '') ?? '';
  const key = env.R4_WORK_CALENDAR_KEY?.trim() ?? '';
  if (!url && !key) return null;
  if (!/^https:\/\/[^\s]+$/.test(url) || !key) throw new Error('refusing: R4_WORK_CALENDAR_URL (https) and R4_WORK_CALENDAR_KEY go together');
  return { url, key };
}

type CalendarFetch = (url: string, init: { readonly headers: Record<string, string>; readonly signal: AbortSignal }) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;

/**
 * Reads the next SALES_WORK_CALENDAR_DAYS days. A day that could not be read keeps what was known of it; past days are
 * forgotten. Returns how many days were read and the last failure seen (an HTTP status or the error), if any.
 * ponytail: one request per day (the `dia` answer is the documented one): 14 an hour per process; one range request
 * (`?desde&hasta`) once its answer is documented.
 */
export async function readSalesWorkCalendar(config: SalesWorkCalendarConfig, now: Date, fetchImpl: CalendarFetch = fetch): Promise<{ readonly read: number; readonly failure: string | null }> {
  const today = chileDay(now);
  const noon = Date.parse(`${today}T12:00:00Z`);
  const next = new Map([...closings].filter(([day]) => day >= today));
  let read = 0;
  let failure: string | null = null;
  for (let i = 0; i < SALES_WORK_CALENDAR_DAYS; i++) {
    const day = new Date(noon + i * DAY_MS).toISOString().slice(0, 10);
    try {
      const res = await fetchImpl(`${config.url}/dia/${day}?sede=${SALES_WORK_CALENDAR_SITE}`, { headers: { authorization: `Bearer ${config.key}` }, signal: AbortSignal.timeout(5_000) });
      if (!res.ok) { failure = `http ${res.status}`; continue; }
      const end = calendarDayClosing(await res.json());
      if (end === undefined) { failure = 'unreadable answer'; continue; }
      if (end === null) next.delete(day);
      else next.set(day, end);
      read++;
    } catch (error) {
      failure = error instanceof Error ? error.message.slice(0, 120) : 'unexpected';
    }
  }
  closings = next;
  return { read, failure };
}

/** Reads the calendar now and every hour in the background (nothing when it is not configured). */
export function startSalesWorkCalendar(env: Readonly<Record<string, string | undefined>>, logger: StructuredLogger, fetchImpl?: CalendarFetch): void {
  // Days off written by hand (`2026-12-30,2026-12-31`): what holds until the calendar answers (its answer for a day wins),
  // and, without the calendar's settings, a day off to try in QA.
  if (env.R4_WORK_CALENDAR_CLOSED_DAYS) setSalesClosings(new Map((env.R4_WORK_CALENDAR_CLOSED_DAYS.match(/\d{4}-\d{2}-\d{2}/g) ?? []).map((day) => [day, 0])));
  const config = loadSalesWorkCalendar(env);
  if (!config) return;
  let shown = '';
  const tick = async (): Promise<void> => {
    const { read, failure } = await readSalesWorkCalendar(config, new Date(), fetchImpl);
    const known = salesClosings();
    if (failure) logger.warn({ event: 'work_calendar.read_failed', read, of: SALES_WORK_CALENDAR_DAYS, failure, closings: known }, 'work calendar read failed; keeping what was known');
    else if (JSON.stringify(known) !== shown) logger.info({ event: 'work_calendar.read', closings: known }, 'work calendar read');
    shown = JSON.stringify(known);
  };
  void tick();
  setInterval(() => void tick(), SALES_WORK_CALENDAR_REFRESH_MS).unref?.();
}
