import { afterEach, describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { readSalesWorkCalendar, salesClosings, salesHumanRequestNotice, salesTeamAnswers, salesWebConsultationExpiry, setSalesClosings, startSalesWorkCalendar } from '@r4-sales/agent/production';

/** (owner 2026-12-23) Nobody works from Tue 29 Dec 2026 19:00 to Mon 4 Jan 2027 10:00: the notices name the day and the question stays open. */
const CLOSED = ['2026-12-25', '2026-12-27', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'];
// Chile is UTC-3 on these dates.
const at = (local: string) => new Date(`${local}:00-03:00`);
const expiry = (local: string) => salesWebConsultationExpiry({ now: at(local).toISOString() });
const MONDAY = 'el lunes 4 de enero, entre las 10:00 y las 19:00';
const calendar = (closed = CLOSED) => setSalesClosings(new Map(closed.map((day) => [day, 0])));

afterEach(() => setSalesClosings(new Map()));

describe('the year-end closure, from the work calendar', () => {
  it.each(['2026-12-29T18:31', '2026-12-29T20:00', '2026-12-29T22:00', '2026-12-30T11:00', '2026-12-31T23:50', '2027-01-01T12:00', '2027-01-02T12:00', '2027-01-03T20:00'])('%s: the team answers on Monday 4, and the question stays open until 19:00 of that day', (now) => {
    calendar();
    expect(salesTeamAnswers(at(now))?.text).toBe(MONDAY);
    expect(expiry(now)).toBe(at('2027-01-04T19:00').toISOString());
    expect(salesHumanRequestNotice(at(now))).toContain(`Nuestro equipo está entrenando 💪 y te responderá ${MONDAY}.`);
  });

  it('switches itself off: in hours a question lasts 30 minutes and no day is named', () => {
    calendar();
    for (const now of ['2026-12-29T18:29', '2027-01-04T10:05']) expect(salesTeamAnswers(at(now)), now).toBeNull();
    expect(expiry('2026-12-29T18:29')).toBe(at('2026-12-29T18:59').toISOString());
    expect(salesTeamAnswers(at('2027-01-04T08:30'))?.text).toBe('hoy, entre las 10:00 y las 19:00');
  });

  it('a normal night, the weekend of the 25th and a short day', () => {
    calendar();
    expect(salesTeamAnswers(at('2026-12-28T20:00'))?.text).toBe('el martes 29 de diciembre, entre las 10:00 y las 19:00');
    expect(salesTeamAnswers(at('2026-12-24T20:00'))?.text).toBe('el lunes 28 de diciembre, entre las 10:00 y las 19:00');
    setSalesClosings(new Map([['2026-12-24', 14 * 60]]));
    expect(salesTeamAnswers(at('2026-12-23T20:00'))?.text).toBe('el jueves 24 de diciembre, entre las 10:00 y las 14:00');
    expect(expiry('2026-12-23T20:00')).toBe(at('2026-12-24T14:00').toISOString());
  });

  it('closed days written by hand hold until the calendar answers, and its answer for a day wins', async () => {
    startSalesWorkCalendar({ R4_WORK_CALENDAR_CLOSED_DAYS: '2026-12-29, 2026-12-30' }, createSilentLogger());
    expect(salesClosings()).toEqual([['2026-12-29', 0], ['2026-12-30', 0]]);
    const answer = (url: string) => (url.includes('2026-12-29') ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ habil: true }) }) : Promise.reject(new Error('down')));
    await readSalesWorkCalendar({ url: 'https://calendar.test', key: 'k' }, at('2026-12-28T10:00'), answer);
    expect(salesClosings()).toEqual([['2026-12-30', 0]]);
  });
});
