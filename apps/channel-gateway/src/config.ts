import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const configSchema = z.object({
  R4_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection string'),
  R4_GATEWAY_HOST: z.string().min(1).default('127.0.0.1'),
  R4_GATEWAY_PORT: z.coerce.number().int().min(0).max(65535).default(8090),
  R4_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  R4_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(5),
  R4_GATEWAY_ID: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional(),
  /** Run the delivery dispatcher in this process (one or more gateways may; dispatch is fenced per message). */
  R4_GATEWAY_DISPATCH: z.enum(['true', 'false']).default('true'),
  /** Unsettled inbound (crash between persistence and ingestion) is resumed after this age. */
  R4_GATEWAY_RESUME_AFTER_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Working signal (read receipt + typing indicator) while an autonomous turn runs. Off unless explicitly on. */
  R4_GATEWAY_WORKING_SIGNAL: z.enum(['on', 'off']).default('off'),
  /** (ADR-070 D4) Conversation retention: off (default), dry_run (counts only) or on (anonymizes). */
  R4_RETENTION_MODE: z.enum(['off', 'dry_run', 'on']).default('off'),
  /** (ADR-070 D4) Channels the retention job covers, comma-separated; unset = every channel. */
  R4_RETENTION_CHANNELS: z.string().regex(/^\s*[a-z][a-z0-9_.-]{0,63}(\s*,\s*[a-z][a-z0-9_.-]{0,63})*\s*$/, 'must be a comma-separated list of channel ids').optional(),
});

export interface GatewayConfig {
  readonly databaseUrl: string;
  readonly host: string;
  readonly port: number;
  readonly logLevel: z.infer<typeof configSchema>['R4_LOG_LEVEL'];
  readonly dbPoolMax: number;
  readonly gatewayId: string;
  readonly dispatch: boolean;
  readonly resumeAfterMs: number;
  /** Working signal while an autonomous turn runs (absent = off). */
  readonly workingSignal?: boolean;
  /** (ADR-070) The daily conversation-retention job (absent = off). `channels` null = every channel. */
  readonly retention?: { readonly mode: 'off' | 'dry_run' | 'on'; readonly channels: readonly string[] | null };
}

/** Process configuration (no production decisions here: those come from the proven production config). */
export function loadGatewayConfig(env: Readonly<Record<string, string | undefined>>): GatewayConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) throw new Error(`invalid configuration:\n${z.prettifyError(parsed.error)}`);
  const c = parsed.data;
  return {
    databaseUrl: c.R4_DATABASE_URL,
    host: c.R4_GATEWAY_HOST,
    port: c.R4_GATEWAY_PORT,
    logLevel: c.R4_LOG_LEVEL,
    dbPoolMax: c.R4_DB_POOL_MAX,
    gatewayId: c.R4_GATEWAY_ID ?? `gateway:${hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48) || 'host'}:${process.pid}:${randomBytes(3).toString('hex')}`,
    dispatch: c.R4_GATEWAY_DISPATCH === 'true',
    resumeAfterMs: c.R4_GATEWAY_RESUME_AFTER_MS,
    workingSignal: c.R4_GATEWAY_WORKING_SIGNAL === 'on',
    retention: { mode: c.R4_RETENTION_MODE, channels: c.R4_RETENTION_CHANNELS ? c.R4_RETENTION_CHANNELS.split(',').map((x) => x.trim()) : null },
  };
}
