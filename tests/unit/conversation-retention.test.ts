import { describe, expect, it } from 'vitest';
import { loadGatewayConfig } from '@r4/channel-gateway';
import { CORE_REDACTED_COLUMNS, RETENTION_MONTHS } from '@r4/persistence-postgres';
import { SALES_RETENTION, parseControlCommand } from '@r4-sales/agent/production';

/** (ADR-070) Conversation retention: configuration, operator commands and the declared redaction surface. */
const T = '00000000-0000-7000-8000-000000000001';
const base = { R4_DATABASE_URL: 'postgres://x' };

describe('retention configuration (ADR-070 D4)', () => {
  it('is off unless R4_RETENTION_MODE says dry_run or on; every channel unless R4_RETENTION_CHANNELS lists some', () => {
    expect(loadGatewayConfig(base).retention).toEqual({ mode: 'off', channels: null });
    expect(loadGatewayConfig({ ...base, R4_RETENTION_MODE: 'dry_run' }).retention).toEqual({ mode: 'dry_run', channels: null });
    expect(loadGatewayConfig({ ...base, R4_RETENTION_MODE: 'on', R4_RETENTION_CHANNELS: 'web, whatsapp' }).retention).toEqual({ mode: 'on', channels: ['web', 'whatsapp'] });
    expect(() => loadGatewayConfig({ ...base, R4_RETENTION_MODE: 'yes' })).toThrow();
    expect(() => loadGatewayConfig({ ...base, R4_RETENTION_CHANNELS: 'web;drop' })).toThrow();
    expect(() => loadGatewayConfig({ ...base, R4_RETENTION_CHANNELS: '' })).toThrow();
  });

  it('is 12 months', () => {
    expect(RETENTION_MONTHS).toBe(12);
  });
});

describe('holder requests (ADR-070 D5)', () => {
  it('export, preview and redact take exactly one task', () => {
    expect(parseControlCommand(['retention', 'export', '--task', T])).toEqual({ kind: 'retention-export', taskId: T });
    expect(parseControlCommand(['retention', 'preview', '--task', T])).toEqual({ kind: 'retention-redact', taskId: T, dryRun: true });
    expect(parseControlCommand(['retention', 'redact', '--task', T])).toEqual({ kind: 'retention-redact', taskId: T, dryRun: false });
    expect(() => parseControlCommand(['retention', 'redact'])).toThrow(/--task is required/);
    expect(() => parseControlCommand(['retention', 'redact', '--channel', 'web'])).toThrow(/unexpected argument/);
    expect(() => parseControlCommand(['retention', 'purge', '--task', T])).toThrow(/unknown command/);
  });
});

describe('redaction surface (ADR-070 D2)', () => {
  it('never rewrites an id, a time other than the purge mark, a status, a hash, a token count or a cost', () => {
    const columns = [...Object.values(CORE_REDACTED_COLUMNS), ...Object.values(SALES_RETENTION.columns)].flat();
    // The only times rewritten are the purge marks themselves, and the time of the notice address, cleared with it.
    expect(columns.filter((c) => c.endsWith('_at')).sort()).toEqual(['notice_address_at', 'purged_at', 'redacted_at']);
    for (const c of columns.filter((x) => !x.endsWith('_at'))) expect(c, c).not.toMatch(/(^|_)(id|status|outcome|sha256|hash|tokens|version|key|calls|value)$/);
  });
});
