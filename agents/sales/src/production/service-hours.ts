/**
 * (Owner decision 2026-11-12; closing moved from 17:00 to 19:00 by the owner decision of 2026-12-02, for every channel)
 * The Sales team's service hours: business days (Monday to Friday) from 10:00 to 19:00, Chile time (America/Santiago).
 * Outside them, every platform message that promises a person says so: "nuestro equipo
 * está entrenando" and when they will answer. The instant is always passed in (the composition owns the clock).
 * (owner 2026-12-17) A day the work calendar closes is not a business day, and a day it closes early ends then
 * (work-calendar.ts); while the calendar is not read, only the weekly hours apply.
 */

import { SALES_WORK_CALENDAR_DAYS, chileDay, salesClosingMinute } from './work-calendar.js';

export const SALES_SERVICE_HOURS = Object.freeze({ timeZone: 'America/Santiago', opens: 10, closes: 19 });

export interface ServiceWindow {
  /** A person can answer now. */
  readonly open: boolean;
  /** When closed: whether people answer later today (before opening on a business day) or on the next business day. */
  readonly reopens: 'today' | 'next_business_day' | null;
}

const WEEKDAYS: Readonly<Record<string, number>> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const CHILE = new Intl.DateTimeFormat('en-US', { timeZone: SALES_SERVICE_HOURS.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** The minute service ends on the day of `at` (the calendar may close it early). */
const closesAt = (at: Date): number => Math.min(SALES_SERVICE_HOURS.closes * 60, salesClosingMinute(at) ?? Infinity);

export function salesServiceWindow(at: Date): ServiceWindow {
  const parts = Object.fromEntries(CHILE.formatToParts(at).map((p) => [p.type, p.value]));
  const weekday = WEEKDAYS[parts.weekday ?? ''] ?? 1;
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  const opens = SALES_SERVICE_HOURS.opens * 60;
  const closes = closesAt(at);
  const businessDay = weekday <= 5 && closes > opens;
  if (businessDay && minute >= opens && minute < closes) return { open: true, reopens: null };
  return { open: false, reopens: businessDay && minute < opens ? 'today' : 'next_business_day' };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long the team has to answer a consultation, inside service hours. */
export const SALES_CONSULTATION_ANSWER_MS = 30 * MINUTE;
/** WhatsApp lets the agent write freely for 24 h after the customer's last message; it wakes this much before that. */
export const SALES_CUSTOMER_WINDOW_MARGIN_MS = 30 * MINUTE;

/** The next instant service opens, strictly after `at` (Chile changes offset by whole hours, so whole UTC hours align). */
function nextOpening(at: Date): Date {
  let t = Math.ceil((at.getTime() + 1) / HOUR) * HOUR;
  for (let i = 0; i < 24 * SALES_WORK_CALENDAR_DAYS; i++, t += HOUR) if (salesServiceWindow(new Date(t)).open) return new Date(t);
  return new Date(at.getTime() + 24 * HOUR); // unreachable with business days in every week
}

/** The team can still answer what is asked at `at`: open, with the answer time ahead (from 18:31 it is for the next opening). */
const answersNow = (at: Date): boolean => salesServiceWindow(at).open && salesServiceWindow(new Date(at.getTime() + SALES_CONSULTATION_ANSWER_MS - 1)).open;

const DAY_NAME = new Intl.DateTimeFormat('es-CL', { timeZone: SALES_SERVICE_HOURS.timeZone, weekday: 'long', day: 'numeric', month: 'long' });
const CLOCK = new Intl.DateTimeFormat('es-CL', { timeZone: SALES_SERVICE_HOURS.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** «miércoles 30 de diciembre», the Chilean date of an instant. */
export const salesDayName = (at: Date): string => DAY_NAME.format(at).replace(',', '');

/**
 * When the team answers what is asked at `at`, or null: now. `text` names the day, because the customer does not know
 * our calendar; `opens` and `closes` are that day's.
 */
export function salesTeamAnswers(at: Date): { readonly opens: Date; readonly closes: Date; readonly text: string } | null {
  if (answersNow(at)) return null;
  const opens = nextOpening(at);
  const closes = new Date(opens.getTime() + (closesAt(opens) - SALES_SERVICE_HOURS.opens * 60) * MINUTE);
  return { opens, closes, text: `${chileDay(opens) === chileDay(at) ? 'hoy' : `el ${salesDayName(opens)}`}, entre las ${CLOCK.format(opens)} y las ${CLOCK.format(closes)}` };
}

/**
 * (owner 2026-12-23) On the website, which has no 24 h window, a question asked while nobody answers stays open until
 * the end of the hours the customer was told; in hours, the 30 minutes of 2026-11-23.
 */
export const salesWebConsultationExpiry = ({ now }: { readonly now: string }): string =>
  (salesTeamAnswers(new Date(now))?.closes ?? new Date(Date.parse(now) + SALES_CONSULTATION_ANSWER_MS)).toISOString();

/**
 * (Owner decision 2026-11-23) When a consultation of the team expires: 30 min if the team can answer within service
 * hours; otherwise the next opening + 30 min; never later than the customer's 24 h window (latest input + 24 h, minus a
 * margin), so the agent can still write when it wakes; never earlier than a minute from now.
 */
export function salesConsultationExpiry({ now, latestInputAt }: { readonly now: string; readonly latestInputAt: string | null }): string {
  const at = new Date(now);
  const soon = new Date(at.getTime() + SALES_CONSULTATION_ANSWER_MS);
  const rule = answersNow(at) ? soon : new Date(nextOpening(at).getTime() + SALES_CONSULTATION_ANSWER_MS);
  const window = Date.parse(latestInputAt ?? now) + 24 * HOUR - SALES_CUSTOMER_WINDOW_MARGIN_MS;
  return new Date(Math.max(at.getTime() + MINUTE, Math.min(rule.getTime(), window))).toISOString();
}

/** "Nuestro equipo está entrenando…" with when they answer, or null while they can. */
export function salesTeamTrainingSentence(at: Date): string | null {
  const answers = salesTeamAnswers(at);
  return answers && `Nuestro equipo está entrenando 💪 y te responderá ${answers.text}.`;
}

/**
 * What the customer is told when the bot could not see or process what they sent (and the conversation continues: no
 * hand-off). In hours: the problem, a retry, and the offer of a trainer. Outside hours: the same, and when the team answers.
 */
export function salesUnprocessableSentence(at: Date, sense: 'ver' | 'escuchar' = 'ver'): string {
  const training = salesTeamTrainingSentence(at);
  const ask = `Tuve un problema para ${sense} lo que me enviaste y estoy intentando solucionarlo. ¿Me lo puedes enviar de nuevo o escribirme qué necesitas?`;
  return training === null ? `${ask} Si prefieres, te derivo con un entrenador de nuestro equipo.` : `${ask} Si prefieres hablar con un entrenador: ${training}`;
}

/** The platform's notice when a run failure hands the conversation to a person (a person really reviews it). */
export function salesRunFailureNotice(at: Date): string {
  const training = salesTeamTrainingSentence(at);
  return training === null
    ? 'Tuve un problema con tu mensaje y estoy intentando solucionarlo: ya le avisé a un asesor de nuestro equipo, que te responderá por este mismo chat. No hace falta que repitas lo que escribiste.'
    : `Tuve un problema con tu mensaje y se lo dejé a nuestro equipo. ${training} No hace falta que repitas lo que escribiste.`;
}

/** The platform's notice when the agent opened a human request (consultation or hand-off) without replying. */
export function salesHumanRequestNotice(at: Date): string {
  const training = salesTeamTrainingSentence(at);
  return training === null
    ? 'Gracias por tu mensaje. Lo estoy consultando con un asesor de nuestro equipo de PesasChile; la respuesta llegará por este mismo chat. No hace falta que repitas lo que escribiste.'
    : `Gracias por tu mensaje. ${training} La respuesta llegará por este mismo chat; no hace falta que repitas lo que escribiste.`;
}
