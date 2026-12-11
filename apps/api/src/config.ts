import { z } from 'zod';

const configSchema = z.object({
  R4_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection string'),
  R4_QA_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection string').optional(),
  R4_HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  R4_HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  R4_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  R4_AGENT_DEFINITIONS_DIR: z.string().min(1).default('./agents'),
  R4_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  R4_SERVICE_READER_TOKEN_SHA256: z.string().optional(),
  R4_CONTACT_ACTIVITY_TOKEN_SHA256: z.string().optional(),
  R4_CONSOLE_OPERATOR_KEY: z.string().optional(),
  R4_CONSOLE_OPERATORS_FILE: z.string().optional(),
  R4_DESK_OPERATOR_KEY: z.string().optional(),
  R4_DESK_OPERATORS_FILE: z.string().optional(),
  R4_API_ANONYMOUS_WRITES: z.enum(['enabled', 'disabled']).default('enabled'),
  R4_CUSTOMER_PROFILE_URL: z.url({ protocol: /^https?$/ }).optional(),
  R4_CUSTOMER_PROFILE_TOKEN: z.string().min(16).optional(),
});

export interface ApiConfig {
  readonly databaseUrl: string;
  /** ADR-080 D1: the QA database, read with a SELECT-only role; absent = no /v1/qa/ routes. */
  readonly qaDatabaseUrl?: string;
  readonly host: string;
  readonly port: number;
  readonly logLevel: z.infer<typeof configSchema>['R4_LOG_LEVEL'];
  readonly agentDefinitionsDir: string;
  readonly dbPoolMax: number;
  /** ADR-049: SHA-256 (hex) of the read-only service token; absent = no service reader. */
  readonly serviceReaderTokenSha256?: string;
  /** SHA-256 (hex, comma-separated) of the tokens that may read GET /v1/contact-activity (addresses); absent = no route. */
  readonly contactActivityTokenSha256?: string;
  /** ADR-050: base64url HMAC key (>= 32 bytes) of the console assertion; with the operators file, enables the adapter. */
  readonly consoleOperatorKey?: string;
  /** ADR-050: JSON array of console operators by (issuer, subject); mode 0600 on POSIX. */
  readonly consoleOperatorsFile?: string;
  /** (ADR-048 phase 2) The desk's own signer (people attending conversations): its HMAC key and operators file, scopes capped at DESK_SIGNER_SCOPES. */
  readonly deskOperatorKey?: string;
  readonly deskOperatorsFile?: string;
  /** ADR-050: 'disabled' closes the R4-B anonymous writes. Absent = 'enabled'. */
  readonly anonymousWrites?: 'enabled' | 'disabled';
  /** (Ventas customer record) Customer Profile base URL and its bearer token (scope customer.identity.resolve only); both or neither. */
  readonly customerProfile?: { readonly url: string; readonly token: string };
}

/** Configuration comes only from the environment; invalid config fails the boot. */
export function loadConfig(env: NodeJS.ProcessEnv): ApiConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  if ((c.R4_CUSTOMER_PROFILE_URL === undefined) !== (c.R4_CUSTOMER_PROFILE_TOKEN === undefined)) {
    throw new Error('invalid configuration:\nR4_CUSTOMER_PROFILE_URL and R4_CUSTOMER_PROFILE_TOKEN go together');
  }
  // The contact-activity read returns addresses: a generic reader's token must never open it.
  const generic = new Set(c.R4_SERVICE_READER_TOKEN_SHA256?.split(',') ?? []);
  if (c.R4_CONTACT_ACTIVITY_TOKEN_SHA256?.split(',').some((h) => generic.has(h))) {
    throw new Error('invalid configuration:\nR4_CONTACT_ACTIVITY_TOKEN_SHA256 must not share a token with R4_SERVICE_READER_TOKEN_SHA256');
  }
  return {
    databaseUrl: c.R4_DATABASE_URL,
    ...(c.R4_QA_DATABASE_URL ? { qaDatabaseUrl: c.R4_QA_DATABASE_URL } : {}),
    host: c.R4_HTTP_HOST,
    port: c.R4_HTTP_PORT,
    logLevel: c.R4_LOG_LEVEL,
    agentDefinitionsDir: c.R4_AGENT_DEFINITIONS_DIR,
    dbPoolMax: c.R4_DB_POOL_MAX,
    ...(c.R4_SERVICE_READER_TOKEN_SHA256 ? { serviceReaderTokenSha256: c.R4_SERVICE_READER_TOKEN_SHA256 } : {}),
    ...(c.R4_CONTACT_ACTIVITY_TOKEN_SHA256 ? { contactActivityTokenSha256: c.R4_CONTACT_ACTIVITY_TOKEN_SHA256 } : {}),
    ...(c.R4_CONSOLE_OPERATOR_KEY !== undefined ? { consoleOperatorKey: c.R4_CONSOLE_OPERATOR_KEY } : {}),
    ...(c.R4_CONSOLE_OPERATORS_FILE !== undefined ? { consoleOperatorsFile: c.R4_CONSOLE_OPERATORS_FILE } : {}),
    ...(c.R4_DESK_OPERATOR_KEY !== undefined ? { deskOperatorKey: c.R4_DESK_OPERATOR_KEY } : {}),
    ...(c.R4_DESK_OPERATORS_FILE !== undefined ? { deskOperatorsFile: c.R4_DESK_OPERATORS_FILE } : {}),
    anonymousWrites: c.R4_API_ANONYMOUS_WRITES,
    ...(c.R4_CUSTOMER_PROFILE_URL && c.R4_CUSTOMER_PROFILE_TOKEN ? { customerProfile: { url: c.R4_CUSTOMER_PROFILE_URL, token: c.R4_CUSTOMER_PROFILE_TOKEN } } : {}),
  };
}
