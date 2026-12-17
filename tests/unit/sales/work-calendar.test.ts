import { afterEach, describe, expect, it } from 'vitest';
import { decideContact } from '@r4/live-ops';
import {
  SALES_CONTACT_RULES,
  calendarDayClosing,
  loadSalesWorkCalendar,
  readSalesWorkCalendar,
  salesClosings,
  salesConsultationExpiry,
  salesServiceWindow,
  setSalesClosings,
} from '@r4-sales/agent/production';

/** (owner 2026-12-17, ADR-055 rev. 2) The work calendar (site LC) closes Sales' service hours and its own-initiative messages. */
const CONFIG = { url: 'https://calendar.test/api/v1/calendario', key: 'k' };
// Chile is UTC-3 in December (summer time).
const at = (local: string) => new Date(`${local}-03:00`);

/** The calendar of December 2026 in a fake API: the 24th until 14:00, the 25th off; every other day a working day. */
function fakeApi(over: Record<string, { status: number; body?: unknown }> = {}) {
  const asked: string[] = [];
  const fetchImpl = (url: string, init: { readonly headers: Record<string, string> }) => {
    asked.push(url);
    expect(init.headers.authorization).toBe('Bearer k');
    const day = /\/dia\/(\d{4}-\d{2}-\d{2})\?sede=LC$/.exec(url)?.[1] ?? '';
    const answer = over[day] ?? {
      status: 200,
      body: day === '2026-12-24' ? { fecha: day, habil: true, jornada: 'especial', hora_cierre: '14:00' }
        : day === '2026-12-25' ? { fecha: day, habil: false, jornada: 'completo', hora_cierre: null }
        : { fecha: day, habil: true, jornada: null, hora_cierre: null },
    };
    return Promise.resolve({ ok: answer.status === 200, status: answer.status, json: () => Promise.resolve(answer.body) });
  };
  return { asked, fetchImpl };
}

afterEach(() => setSalesClosings(new Map()));

describe('work calendar', () => {
  it('reads one answer per day: a short day ends at its closing time, a day off at 0, a working day is not kept', () => {
    expect(calendarDayClosing({ habil: true, jornada: 'especial', hora_cierre: '14:30' })).toBe(14 * 60 + 30);
    expect(calendarDayClosing({ habil: false, jornada: 'completo', hora_cierre: null })).toBe(0);
    expect(calendarDayClosing({ habil: true, jornada: null })).toBeNull();
    expect(calendarDayClosing({ habil: 'no' })).toBeUndefined();
    expect(calendarDayClosing(null)).toBeUndefined();
  });

  it('reads the next 14 days of LC and keeps the days off and short days', async () => {
    const api = fakeApi();
    expect(await readSalesWorkCalendar(CONFIG, at('2026-12-20T10:00:00'), api.fetchImpl)).toEqual({ read: 14, failure: null });
    expect(api.asked[0]).toBe('https://calendar.test/api/v1/calendario/dia/2026-12-20?sede=LC');
    expect(api.asked.at(-1)).toContain('/dia/2027-01-02?');
    expect(salesClosings()).toEqual([['2026-12-24', 14 * 60], ['2026-12-25', 0]]);
  });

  it('a failed day keeps what was known of it; past days are forgotten', async () => {
    setSalesClosings(new Map([['2026-12-01', 0], ['2026-12-25', 0]]));
    const api = fakeApi({ '2026-12-25': { status: 503 }, '2026-12-24': { status: 200, body: '<html>' } });
    expect(await readSalesWorkCalendar(CONFIG, at('2026-12-20T10:00:00'), api.fetchImpl)).toEqual({ read: 12, failure: 'http 503' });
    expect(salesClosings()).toEqual([['2026-12-25', 0]]);
    const down = () => Promise.reject(new Error('connect ECONNREFUSED'));
    expect(await readSalesWorkCalendar(CONFIG, at('2026-12-20T10:00:00'), down)).toEqual({ read: 0, failure: 'connect ECONNREFUSED' });
    expect(salesClosings()).toEqual([['2026-12-25', 0]]);
  });

  it('service hours: closed on a day off, until the closing time on a short day; untouched without the calendar', async () => {
    expect(salesServiceWindow(at('2026-12-25T12:00:00')).open).toBe(true); // nothing read yet: the weekly hours
    await readSalesWorkCalendar(CONFIG, at('2026-12-20T10:00:00'), fakeApi().fetchImpl);
    expect(salesServiceWindow(at('2026-12-25T12:00:00'))).toEqual({ open: false, reopens: 'next_business_day' });
    expect(salesServiceWindow(at('2026-12-25T08:00:00'))).toEqual({ open: false, reopens: 'next_business_day' });
    expect(salesServiceWindow(at('2026-12-24T13:59:00'))).toEqual({ open: true, reopens: null });
    expect(salesServiceWindow(at('2026-12-24T14:00:00'))).toEqual({ open: false, reopens: 'next_business_day' });
    expect(salesServiceWindow(at('2026-12-24T08:00:00'))).toEqual({ open: false, reopens: 'today' });
    expect(salesServiceWindow(at('2026-12-23T18:59:00')).open).toBe(true);
    // A consultation on the 24th after 14:00: the next opening is Monday the 28th, so the customer's 24 h window decides
    // (25th 14:30); without the calendar it would have expired at the 25th's opening + 30 min (10:30).
    expect(salesConsultationExpiry({ now: at('2026-12-24T15:00:00').toISOString(), latestInputAt: at('2026-12-24T15:00:00').toISOString() }))
      .toBe(at('2026-12-25T14:30:00').toISOString());
  });

  it('the contact gate waits on a day off and after an early closing (sales-contact@2)', async () => {
    await readSalesWorkCalendar(CONFIG, at('2026-12-20T10:00:00'), fakeApi().fetchImpl);
    const facts = (now: Date) => ({ now, optedOut: false, humanOwned: false, sent: [], lastInboundAt: new Date(now.getTime() - 3_600_000), template: false });
    expect(SALES_CONTACT_RULES.version).toBe('sales-contact@2');
    expect(decideContact(facts(at('2026-12-25T12:00:00')), SALES_CONTACT_RULES)).toEqual({ outcome: 'wait', rule: 'hours' });
    expect(decideContact(facts(at('2026-12-24T15:00:00')), SALES_CONTACT_RULES)).toEqual({ outcome: 'wait', rule: 'hours' });
    expect(decideContact(facts(at('2026-12-24T11:00:00')), SALES_CONTACT_RULES)).toEqual({ outcome: 'send', rule: 'allowed' });
    expect(decideContact(facts(at('2026-12-26T11:00:00')), SALES_CONTACT_RULES)).toEqual({ outcome: 'send', rule: 'allowed' }); // Saturday
  });

  it('is off without its settings, and refuses half of them or a plain-http address', () => {
    expect(loadSalesWorkCalendar({})).toBeNull();
    expect(loadSalesWorkCalendar({ R4_WORK_CALENDAR_URL: 'https://x.test/api/v1/calendario/', R4_WORK_CALENDAR_KEY: ' k ' })).toEqual({ url: 'https://x.test/api/v1/calendario', key: 'k' });
    expect(() => loadSalesWorkCalendar({ R4_WORK_CALENDAR_URL: 'https://x.test' })).toThrow(/go together/);
    expect(() => loadSalesWorkCalendar({ R4_WORK_CALENDAR_URL: 'http://x.test', R4_WORK_CALENDAR_KEY: 'k' })).toThrow(/go together/);
  });
});
