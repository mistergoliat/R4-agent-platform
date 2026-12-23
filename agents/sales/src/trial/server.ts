import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { createServiceReader, toErrorResponse, type QaReads } from '@r4/api';
import { PlatformError, sharedSkillIdSchema, sharedSkillSchema, uuidSchema } from '@r4/contracts';
import type { TrialBench } from './bench.js';

const messageBody = z.strictObject({
  bot: z.string().min(1).max(64),
  conversation: z.string().max(128).optional(),
  text: z.string().trim().min(1).max(4000),
  changes: z.record(z.string().max(64), z.string().max(20_000)).optional(),
});
const idParams = z.strictObject({ id: z.string().min(1).max(128) });
const uuidParams = z.strictObject({ id: uuidSchema });
const skillParams = z.strictObject({ id: sharedSkillIdSchema });
const skillQuery = z.strictObject({ version: z.coerce.number().int().positive().optional() });
/** `by`: the console's operator; the bearer is the console's, and who may write there is its decision. */
const skillBody = z.strictObject({ content: sharedSkillSchema, baseVersion: z.number().int().positive().nullable(), note: z.string().trim().min(1).max(500).nullable(), by: z.string().trim().min(1).max(200) });

/**
 * (ADR-089) The trial chat over HTTP, for the console's server only: its own bearer (the host stores the hash). Who may
 * use it is the console's decision, as with every other screen of it.
 */
export function buildTrialApp(options: { readonly bench: TrialBench; readonly reads: Pick<QaReads, 'task' | 'thread' | 'outboundForTask' | 'run' | 'runSteps'>; readonly tokenSha256: string | undefined; readonly logger: Logger }): FastifyInstance {
  const allowed = createServiceReader(options.tokenSha256, 'R4_TRIAL_TOKEN_SHA256');
  if (!allowed) throw new Error('refusing the trial chat: R4_TRIAL_TOKEN_SHA256 is required');
  const { bench, reads } = options;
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
  // (ADR-090) The shared skills: every bot tried from now on uses the newest version of each.
  app.get('/v1/trial/skills', () => bench.skills());
  app.get('/v1/trial/skills/:id', (request) => bench.skill(skillParams.parse(request.params).id, skillQuery.parse(request.query).version));
  app.post('/v1/trial/skills/:id', (request) => bench.saveSkill(skillParams.parse(request.params).id, skillBody.parse(request.body)));
  // What the bot read and decided: the console shows it with the page it has for any QA conversation (ADR-080 D2).
  const id = (request: FastifyRequest) => uuidParams.parse(request.params).id;
  app.get('/v1/trial/tasks/:id', (request) => reads.task(id(request)));
  app.get('/v1/trial/tasks/:id/thread', (request) => reads.thread(id(request)));
  app.get('/v1/trial/tasks/:id/outbound', async (request) => ({ outbound: await reads.outboundForTask(id(request)) }));
  app.get('/v1/trial/runs/:id', (request) => reads.run(id(request)));
  app.get('/v1/trial/runs/:id/steps', (request) => reads.runSteps(id(request)));
  app.setNotFoundHandler(() => {
    throw new PlatformError('not_found', 'route_not_found', 'no such route');
  });
  return app;
}
