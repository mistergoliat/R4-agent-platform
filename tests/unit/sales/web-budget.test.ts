import { describe, expect, it } from 'vitest';
import { loadWebBudget, startWebBudgetReporter, webBudgetState, webSpendTodayUsd } from '@r4-sales/agent/production';

/** (Owner 2026-11-30, option A) The web chat's daily spend cap: R4 measures, the edge applies. */
const PRICES = { R4_PRICE_INPUT_USD_PER_M: '0.108', R4_PRICE_OUTPUT_USD_PER_M: '0.5' };
const config = { capUsd: 10, inputUsdPerM: 0.108, outputUsdPerM: 0.5 };
const poolWith = (input: number, output: number, seen: unknown[][] = []) => ({
  query: (_sql: string, params: unknown[]) => { seen.push(params); return Promise.resolve({ rows: [{ input: String(input), output: String(output) }] }); },
}) as never;

describe('web daily spend cap', () => {
  it('is off without R4_WEB_DAILY_SPEND_CAP_USD; with it, both prices are required and the cap must be positive', () => {
    expect(loadWebBudget({})).toBeNull();
    expect(loadWebBudget({ R4_WEB_DAILY_SPEND_CAP_USD: ' ' })).toBeNull();
    expect(loadWebBudget({ R4_WEB_DAILY_SPEND_CAP_USD: '10', ...PRICES })).toEqual(config);
    expect(() => loadWebBudget({ R4_WEB_DAILY_SPEND_CAP_USD: '10' })).toThrow(/R4_PRICE_INPUT_USD_PER_M/);
    expect(() => loadWebBudget({ R4_WEB_DAILY_SPEND_CAP_USD: '0', ...PRICES })).toThrow(/> 0/);
    expect(() => loadWebBudget({ R4_WEB_DAILY_SPEND_CAP_USD: 'diez', ...PRICES })).toThrow(/> 0/);
  });

  it('open under the cap, new_closed from the cap, closed from the cap plus 20 %', () => {
    expect(webBudgetState(9.99, 10)).toBe('open');
    expect(webBudgetState(10, 10)).toBe('new_closed');
    expect(webBudgetState(11.99, 10)).toBe('new_closed');
    expect(webBudgetState(12, 10)).toBe('closed');
  });

  it("spend = today's run tokens of the web agent × the prices", async () => {
    const seen: unknown[][] = [];
    // 50 M input × 0.108 + 2 M output × 0.5 = 5.4 + 1 = 6.4
    expect(await webSpendTodayUsd(poolWith(50_000_000, 2_000_000, seen), 'sales-web', config, new Date('2026-11-30T15:00:00Z'))).toBeCloseTo(6.4, 6);
    expect(seen[0]).toEqual(['sales-web', '2026-11-30T15:00:00.000Z']);
  });

  it('reports every tick, logs only a change of state, and survives a failed read', async () => {
    const reports: string[] = [];
    const logs: string[] = [];
    let tokens = 50_000_000;
    const pool = { query: () => (tokens < 0 ? Promise.reject(new Error('db down')) : Promise.resolve({ rows: [{ input: String(tokens), output: '0' }] })) } as never;
    const adapter = { reportBudget: (r: { state: string }) => { reports.push(r.state); return Promise.resolve(true); } };
    const stop = startWebBudgetReporter({ pool, adapter, accountRef: 'shop', agentId: 'sales-web', config, log: (event, fields) => logs.push(`${event}:${typeof fields.state === 'string' ? fields.state : ''}`), intervalMs: 5 });
    const settle = () => new Promise((r) => setTimeout(r, 30));
    await settle();
    tokens = 100_000_000; // 10.8 USD: new_closed
    await settle();
    tokens = -1;
    await settle();
    stop();
    expect(reports[0]).toBe('open');
    expect(reports).toContain('new_closed');
    expect(logs.filter((l) => l.startsWith('web.budget.state'))).toEqual(['web.budget.state:open', 'web.budget.state:new_closed']);
    expect(logs).toContain('web.budget.read_failed:');
  });
});
