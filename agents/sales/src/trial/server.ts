import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { createServiceReader, toErrorResponse } from '@r4/api';
import { PlatformError } from '@r4/contracts';
import type { TrialBench } from './bench.js';

const messageBody = z.strictObject({
  bot: z.string().min(1).max(64),
  conversation: z.string().max(128).optional(),
  text: z.string().trim().min(1).max(4000),
  changes: z.record(z.string().max(64), z.string().max(20_000)).optional(),
});
const idParams = z.strictObject({ id: z.string().min(1).max(128) });

/**
 * (ADR-089) The trial chat over HTTP, for the console's server only: its own bearer (the host stores the hash). Who may
 * use it is the console's decision, as with every other screen of it.
 */
export function buildTrialApp(options: { readonly bench: TrialBench; readonly tokenSha256: string | undefined; readonly logger: Logger }): FastifyInstance {
  const allowed = createServiceReader(options.tokenSha256, 'R4_TRIAL_TOKEN_SHA256');
  if (!allowed) throw new Error('refusing the trial chat: R4_TRIAL_TOKEN_SHA256 is required');
  const { bench } = options;
  const app = Fastify({ loggerInstance: options.logger, bodyLimit: 512 * 1024, genReqId: () => `trial-${randomUUID()}`, logController: new Fastify.LogController({ disableRequestLogging: true }) }) as unknown as FastifyInstance;
  app.setErrorHandler((error, request, reply) => {
    const { status, body, internal } = toErrorResponse(error, request.id);
    if (internal) request.log.error({ err: error }, 'trial request failed');
    return reply.status(status).send(body);
  });
  app.addHook('onRequest', async (request, reply) => {
    if (request.url !== '/health' && !allowed(request)) return reply.status(401).send({ error: { code: 'unauthenticated', message: 'a valid bearer is required' } });
  });
  app.get('/health', () => ({ status: 'ok' }));
  app.get('/v1/trial/bots', () => bench.bots());
  app.get('/v1/trial/bots/:id', (request) => bench.bot(idParams.parse(request.params).id));
  app.get('/v1/trial/conversations/:id', (request) => bench.conversation(idParams.parse(request.params).id));
  app.post('/v1/trial/messages', (request) => bench.message(messageBody.parse(request.body)));
  app.setNotFoundHandler(() => {
    throw new PlatformError('not_found', 'route_not_found', 'no such route');
  });
  return app;
}
