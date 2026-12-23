import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AgentRegistry } from '@r4/agent-registry';
import { qaReads } from '@r4/api';
import { skillInstructions, systemClock } from '@r4/contracts';
import { FakeModelProvider, type ModelRequest } from '@r4/model-gateway';
import { createSilentLogger } from '@r4/observability';
import { PostgresAgentDefinitionStore, PostgresArtifacts, PostgresObservationStore, PostgresProductionStore, type Pool } from '@r4/persistence-postgres';
import { FixtureCatalog, FixtureQuoteV2Service, FixtureShipping, type CatalogPort, type QuoteV2Service, type ShippingService } from '@r4-adapters/domains';
import type { CatalogDiscoverPort } from '@r4-adapters/catalog-http';
import { migrateSales } from '@r4-sales/agent';
import {
  SALES_F1_CANARY_LIMITS, TRIAL_BOTS, TRIAL_VERSION_FROM, TrialBench, assertTrialGround, buildTrialApp, composeSalesProductionWorker, loadSalesWebSkills, trialBot, trialMetaSet, trialPieceOwner,
  type TrialBenchOptions, type TrialConversation,
} from '@r4-sales/agent/production';
import { createMigratedTestDatabase, openPool, type TestDatabase } from '../support/database.js';

/**
 * ADR-089 over PostgreSQL: the console's trial chat. One process, every bot loaded when someone writes to it, the real
 * gateway and worker compositions with a scripted model; no channel provider is ever called (nothing here listens).
 */
const TOKEN = 't'.repeat(48);
const http = <T extends object>(port: T) => Object.assign(port, { bindingKind: 'http' });
const discover: CatalogDiscoverPort = { discoverConfigured: true, discover: () => Promise.reject(new Error('unused')) };
const webSet = loadSalesWebSkills();

let db: TestDatabase;
let pool: Pool;
const requests: ModelRequest[] = [];
const instructionsOf = (r: ModelRequest | undefined) => (r!.context!.sections.agent[0]!.content as { instructions: string }).instructions;
/** What the model answers next, before going back to its greeting. */
const script: object[] = [];
/** Held: the model does not answer until released (a bot that is answering). */
let gate: Promise<void> = Promise.resolve();
const hold = () => {
  let release = () => undefined as void;
  gate = new Promise((resolve) => (release = () => resolve()));
  return () => release();
};

const open: { bench: TrialBench; app: FastifyInstance }[] = [];
const start = (options: Partial<TrialBenchOptions> = {}) => {
  const logger = createSilentLogger();
  const model = new FakeModelProvider(async (request: ModelRequest) => {
    requests.push(request);
    await gate;
    const step = script.shift();
    if (step) return { type: 'structured' as const, data: step };
    return { type: 'structured' as const, data: { type: 'respond', content: 'Hola, ¿qué estás entrenando?' } };
  });
  const bench = new TrialBench({
    pool, logger, library: new PostgresArtifacts(pool), controls: new PostgresProductionStore(pool), register: (definition) => new AgentRegistry({ store: new PostgresAgentDefinitionStore(pool), clock: systemClock, logger }).sync([definition]),
    model: 'scripted', knowledge: () => Promise.resolve([]), skillSet: (name) => Promise.resolve(name === 'sales-web' ? webSet : null), budget: { capUsd: 2, inputUsdPerM: 0.1, outputUsdPerM: 0.5 },
    env: {
      R4_DATABASE_URL: db.url, R4_LOG_LEVEL: 'silent', R4_PROD_IDENTITY_HASH_KEY: 'k'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false', R4_EXEC_MAX_WRITE_ACTIONS: '5',
      // Not valid on purpose: the web agent would not start if a switch of the real channels reached a trial bot.
      R4_WEB_INITIATIVE: 'not-a-mode',
    },
    composeWorker: (production, skills) =>
      composeSalesProductionWorker({
        pool, store: new PostgresProductionStore(pool), production, modelProvider: model, logger, ...skills,
        catalog: http(new FixtureCatalog() as CatalogPort), catalogDiscover: discover, shipping: http(new FixtureShipping() as ShippingService),
        quotes: http(new FixtureQuoteV2Service() as QuoteV2Service), autonomousQuoteLimits: SALES_F1_CANARY_LIMITS,
        deskIngest: { url: 'http://127.0.0.1:9/desk', key: 'k'.repeat(40), fetch: () => Promise.resolve(new Response('{}', { status: 201 })) },
        taskObservations: new PostgresObservationStore(pool), storeKnowledge: () => Promise.resolve([]), storeGraph: { get: () => ({ products: {}, view: {}, labels: {} }) },
        incoming: { master: { current: () => Promise.reject(new Error('unused')) }, presale: null, presaleStoreUrl: null } as never,
      }).bindings,
    ...options,
  });
  const app = buildTrialApp({ bench, reads: qaReads(pool, systemClock, logger), tokenSha256: createHash('sha256').update(TOKEN).digest('hex'), logger });
  open.push({ bench, app });
  const call = async (method: 'GET' | 'POST', url: string, payload?: object, token = TOKEN) => {
    const r = await app.inject({ method, url, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${token}` } });
    return { status: r.statusCode, body: r.json<TrialConversation & { error: { code: string } }>() };
  };
  const says = (bot: string, text: string, more: object = {}) => call('POST', '/v1/trial/messages', { bot, text, ...more });
  /** Polls like the console until the bot is done. */
  const settled = (conversation: string) =>
    vi.waitFor(async () => {
      const { body } = await call('GET', `/v1/trial/conversations/${conversation}`);
      expect(body.state).not.toBe('answering');
      return body;
    }, { timeout: 15_000, interval: 100 });
  return { bench, call, says, settled };
};

beforeAll(async () => {
  db = await createMigratedTestDatabase();
  pool = openPool(db.url);
  await migrateSales(pool);
  await new PostgresProductionStore(pool).setControl({ scope: 'global', autonomyEnabled: true, reason: 'test', changedBy: 'test', correlationId: 'test' });
}, 90_000);

afterEach(async () => {
  gate = Promise.resolve();
  for (const { app, bench } of open.splice(0)) {
    await app.close();
    await bench.close();
  }
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await db?.drop().catch(() => undefined);
});

describe('ADR-089: the trial chat', () => {
  it('loads each bot when someone writes to it, each with its own text, and shows the whole conversation', async () => {
    const { bench, call, says, settled } = start();
    const listed = (await call('GET', '/v1/trial/bots')).body as unknown as { bots: { id: string; autonomy: boolean }[] };
    expect(listed.bots.map((b) => b.id)).toEqual(TRIAL_BOTS.map((b) => b.id));
    expect(listed.bots.every((b) => b.autonomy)).toBe(true);
    expect(bench.loaded).toEqual([]);

    const first = await says('hwm-instagram', 'hola');
    expect(first).toMatchObject({ status: 200, body: { bot: 'hwm-instagram', state: 'answering', messages: [{ who: 'customer', parts: ['hola'] }] } });
    expect(first.body.version).toBeGreaterThanOrEqual(TRIAL_VERSION_FROM);
    const answered = await settled(first.body.conversation);
    expect(answered).toMatchObject({ state: 'waiting', messages: [{ who: 'customer' }, { who: 'agent', parts: ['Hola, ¿qué estás entrenando?'] }] });
    const hwm = trialMetaSet(trialBot('hwm-instagram'));
    expect(instructionsOf(requests.at(-1))).toBe(skillInstructions(hwm));

    // The same conversation goes on: same task, and the agent reads what was said before.
    const second = await says('hwm-instagram', 'busco unas mancuernas', { conversation: first.body.conversation });
    expect(second.body.taskId).toBe(first.body.taskId);
    expect((await settled(first.body.conversation)).messages).toHaveLength(4);
    expect(JSON.stringify(requests.at(-1)!.context!.sections)).toContain('¿qué estás entrenando?');

    // What it read and decided, for the console's conversation page.
    const read = async <T>(path: string) => (await call('GET', `/v1/trial/${path}`)).body as unknown as T;
    const { runs } = await read<{ runs: { runId: string }[] }>(`tasks/${first.body.taskId}`);
    expect((await read<{ steps: { decisionType: string }[] }>(`runs/${runs[0]!.runId}/steps`)).steps[0]).toMatchObject({ decisionType: 'respond' });
    expect(await read(`runs/${runs[0]!.runId}`)).toMatchObject({ runId: runs[0]!.runId });
    expect((await read<{ entries: unknown[] }>(`tasks/${first.body.taskId}/thread`)).entries.length).toBeGreaterThan(0);
    expect((await read<{ outbound: unknown[] }>(`tasks/${first.body.taskId}/outbound`)).outbound).toHaveLength(2);
    expect((await call('GET', '/v1/trial/tasks/nada')).status).toBe(400);

    // Another brand and the web agent, in the same process, each with its own rules.
    const [obelix, web] = await Promise.all([says('obelix-facebook', 'hola'), says('pesas-chile-web', 'hola')]);
    await Promise.all([settled(obelix.body.conversation), settled(web.body.conversation)]);
    const texts = new Set(requests.slice(-2).map(instructionsOf));
    expect(texts).toEqual(new Set([skillInstructions(trialMetaSet(trialBot('obelix-facebook'))), skillInstructions(webSet)]));
    expect(bench.loaded).toHaveLength(3);
    // Nobody else's worker serves these tasks: the version is the text's own.
    const versions = (await pool.query<{ v: number }>('select distinct agent_version as v from agent_tasks')).rows;
    expect(versions.every((r) => r.v >= TRIAL_VERSION_FROM)).toBe(true);
    // No trial worker is announced as a production one (QA's readiness never counts it).
    expect((await pool.query("select 1 from worker_presence where execution_mode = 'production'")).rowCount).toBe(0);
  }, 60_000);

  it('a product card of the web chat comes with the names the bot read: the card only carries a key', async () => {
    const { says, settled } = start();
    script.push({ type: 'read_capability', capabilityId: 'catalog.get_product_context', arguments: { productKey: 'RACK-PR200' } }, { type: 'respond', content: 'Este te sirve:\n\n[[P1651]]' });
    const { conversation } = (await says('pesas-chile-web', 'hola')).body;
    const answered = await settled(conversation);
    expect(answered.messages.at(-1)).toMatchObject({ who: 'agent', parts: ['Este te sirve:\n\n[[P1651]]'] });
    expect(answered.products['RACK-PR200']).toMatch(/rack/i);
  }, 30_000);

  it('a text changed by hand answers at once with that text, in a conversation of its own', async () => {
    const { says, settled } = start();
    const voice = trialMetaSet(trialBot('promachine-instagram')).skills.find((s) => trialPieceOwner(s) === 'voice')!;
    const plain = await says('promachine-instagram', 'hola');
    await settled(plain.body.conversation);
    const changes = { [voice.id]: 'Eres Promachine y saludas con «Buenas».' };

    const mixed = await says('promachine-instagram', 'sigamos', { conversation: plain.body.conversation, changes });
    expect(mixed).toMatchObject({ status: 409, body: { error: { code: 'trial_text_changed' } } });

    const changed = await says('promachine-instagram', 'hola', { changes });
    expect(changed.body.version).not.toBe(plain.body.version);
    await settled(changed.body.conversation);
    expect(instructionsOf(requests.at(-1))).toContain('saludas con «Buenas»');
    expect(instructionsOf(requests.at(-1))).not.toContain(voice.text);
    expect((await says('promachine-instagram', 'sigamos', { conversation: changed.body.conversation, changes })).status).toBe(200);
    await settled(changed.body.conversation);

    // The web agent's pieces too: its set is given to its worker, never signed nor stored as the agent's.
    const piece = webSet.skills.find((s) => s.load === 'always')!;
    const web = await says('pesas-chile-web', 'hola', { changes: { [piece.id]: 'Texto de prueba del chat web.' } });
    await settled(web.body.conversation);
    expect(instructionsOf(requests.at(-1))).toContain('Texto de prueba del chat web.');
    expect((await says('hwm-facebook', 'hola', { changes: { 'no-existe': 'x' } })).body.error.code).toBe('trial_piece_unknown');
  }, 60_000);

  it('never unloads a bot that is answering; the one used longest ago leaves when it is free, and an unused one by itself', async () => {
    const { bench, says, settled } = start({ maxLive: 1, idleMs: 700 });
    const release = hold();
    const asked = requests.length;
    const slow = await says('hwm-facebook', 'hola');
    await vi.waitFor(() => expect(requests.length).toBe(asked + 1), { timeout: 10_000 });
    const refused = await says('obelix-instagram', 'hola');
    expect(refused).toMatchObject({ status: 503, body: { error: { code: 'trial_busy' } } });
    release();
    await settled(slow.body.conversation);
    const next = await says('obelix-instagram', 'hola');
    expect(next.status).toBe(200);
    expect(bench.loaded).toEqual([`obelix-instagram.${String(next.body.version)}`]);
    await settled(next.body.conversation);
    await vi.waitFor(() => expect(bench.loaded).toEqual([]), { timeout: 10_000, interval: 100 });
    // Loaded again by the next message, with its conversation intact.
    await says('hwm-facebook', 'sigo aquí', { conversation: slow.body.conversation });
    expect((await settled(slow.body.conversation)).messages.map((m) => m.who)).toEqual(['customer', 'agent', 'customer', 'agent']);
  }, 60_000);

  it('a restart in the middle of an answer loses nothing: the next message resumes it', async () => {
    const before = start();
    const release = hold();
    const asked = requests.length;
    const { body } = await before.says('obelix-instagram', 'hola');
    await vi.waitFor(() => expect(requests.length).toBe(asked + 1), { timeout: 10_000 });
    const closing = before.bench.close();
    release();
    await closing;
    const after = start();
    expect((await after.call('GET', `/v1/trial/conversations/${body.conversation}`)).body.state).toBe('stopped');
    await after.says('obelix-instagram', '¿estás?', { conversation: body.conversation });
    const resumed = await after.settled(body.conversation);
    expect(resumed.state).toBe('waiting');
    expect(resumed.messages.at(-1)!.who).toBe('agent');
  }, 60_000);

  it('refuses without the bearer, over the daily cap, and with a request it does not know', async () => {
    const { call, says } = start({ budget: { capUsd: 0, inputUsdPerM: 0.1, outputUsdPerM: 0.5 } });
    expect((await call('GET', '/v1/trial/bots', undefined, 'x'.repeat(48))).status).toBe(401);
    expect(await says('hwm-instagram', 'hola')).toMatchObject({ status: 422, body: { error: { code: 'trial_budget_spent' } } });
    expect((await says('otra-marca', 'hola')).status).toBe(404);
    expect((await says('hwm-instagram', '   ')).status).toBe(400);
    expect((await says('hwm-instagram', 'hola', { approve: true })).status).toBe(400);
    expect((await call('GET', '/v1/trial/conversations/hwm-instagram.1000000001.123456789012345')).status).toBe(404);
    expect((await call('GET', '/v1/trial/conversations/nada')).status).toBe(400);
    const detail = (await call('GET', '/v1/trial/bots/hwm-instagram')).body as unknown as { pieces: { owner: string; text: string }[]; tools: string[]; alwaysChars: number };
    expect(new Set(detail.pieces.map((p) => p.owner))).toEqual(new Set(['voice', 'account', 'shared']));
    expect(detail.alwaysChars).toBe(skillInstructions(trialMetaSet(trialBot('hwm-instagram'))).length);
    expect(detail.tools).toContain('catalog.search');
  }, 30_000);

  it('(ADR-090) a shared skill is created and assigned here, enters only the conversations that need it, and is taken away the same way', async () => {
    const { call, says, settled } = start();
    const get = async <T>(path: string) => (await call('GET', `/v1/trial/${path}`)).body as unknown as T;
    const content = { schemaVersion: 1, title: 'Tallas', when: 'Pregunta por su talla.', words: ['talla'], capabilities: [], text: 'Tallas\n- Pide la medida.', agents: ['brand-hwm'] };
    const save = (id: string, baseVersion: number | null, change: object = {}) => call('POST', `/v1/trial/skills/${id}`, { content: { ...content, ...change }, baseVersion, note: null, by: 'oidc:owner' });
    const sharedOf = async (bot: string) => (await get<{ pieces: { id: string; shared: number | null }[] }>(`bots/${bot}`)).pieces.filter((p) => p.shared !== null).map((p) => [p.id, p.shared]);
    const loadedIn = (r: ModelRequest | undefined) => r!.context!.sections.agent.slice(1).map((i) => i.itemId);

    expect(await save('tallas', null)).toMatchObject({ status: 200, body: { id: 'tallas', version: 1, by: 'oidc:owner' } });
    // Its two networks are one agent; nobody else has it.
    expect(await Promise.all(['hwm-instagram', 'hwm-facebook', 'obelix-instagram', 'pesas-chile-web'].map(sharedOf))).toEqual([[['tallas', 1]], [['tallas', 1]], [], []]);

    // Not needed yet: only its line in the index. Then the agent asks for it by itself.
    const { conversation } = (await says('hwm-instagram', 'hola')).body;
    expect((await settled(conversation)).skills).toEqual([]);
    expect(instructionsOf(requests.at(-1))).toContain('- tallas: Pregunta por su talla.');
    expect(instructionsOf(requests.at(-1))).not.toContain('Pide la medida');
    script.push({ type: 'read_capability', capabilityId: 'skills.load', arguments: { skill: 'tallas' } }, { type: 'respond', content: '¿Cuánto mides de cintura?' });
    await says('hwm-instagram', 'busco un cinturón', { conversation });
    expect((await settled(conversation)).skills).toEqual(['tallas']);
    expect(requests.slice(-2).map(loadedIn)).toEqual([[], ['skill:brand-hwm.tallas']]);
    // What the customer writes brings it before the first call.
    const asked = (await says('hwm-facebook', '¿qué talla uso?')).body.conversation;
    expect((await settled(asked)).skills).toEqual(['tallas']);
    expect(loadedIn(requests.at(-1))).toEqual(['skill:brand-hwm.tallas']);

    // Two people never write over each other, and it is assigned only to an agent that can use skills.
    expect(await save('tallas', null, { text: 'Otra cosa.' })).toMatchObject({ status: 409, body: { error: { code: 'artifact_version_changed' } } });
    expect(await save('tallas', 1, { agents: ['sales'] })).toMatchObject({ status: 400, body: { error: { code: 'skill_agent_unknown' } } });
    expect((await save('Con Espacios', null)).status).toBe(400);
    expect((await save('sin-cuando', null, { when: ' ' })).status).toBe(400);

    // One with the id of the agent's own takes its place.
    const own = webSet.skills.find((s) => s.load === 'on_demand')!;
    await save(own.id, null, { agents: ['sales-web'] });
    const web = await get<{ pieces: { id: string; text: string; shared: number | null }[] }>('bots/pesas-chile-web');
    expect(web.pieces.filter((p) => p.id === own.id)).toEqual([expect.objectContaining({ text: content.text, shared: 1 })]);

    // The bot says the version its conversations go on with: giving the skill to another agent too does not change it.
    const versionOf = async () => (await get<{ version: number }>('bots/hwm-instagram')).version;
    const { version } = await settled(conversation);
    expect((await save('tallas', 1, { agents: ['brand-hwm', 'brand-obelix'] })).body.version).toBe(2);
    expect(await versionOf()).toBe(version);

    // Taken away: a new version without the agent. The conversation that had it is of another text.
    expect((await save('tallas', 2, { agents: [] })).body.version).toBe(3);
    expect(await versionOf()).not.toBe(version);
    expect(await sharedOf('hwm-instagram')).toEqual([]);
    expect((await says('hwm-instagram', 'sigamos', { conversation })).body.error.code).toBe('trial_text_changed');
    const old = await get<{ version: number; agents: string[]; versions: { version: number }[] }>('skills/tallas?version=1');
    expect([old.version, old.agents, old.versions.map((v) => v.version)]).toEqual([1, ['brand-hwm'], [3, 2, 1]]);
    expect((await call('GET', '/v1/trial/skills/nada')).status).toBe(404);

    const library = await get<{ agents: { id: string; bots: string[]; own: { id: string }[] }[]; skills: { id: string; version: number; agents: string[] }[] }>('skills');
    expect(library.agents.map((a) => [a.id, a.bots.length])).toEqual([['sales-instagram', 1], ['sales-facebook', 1], ['sales-web', 1], ['brand-hwm', 2], ['brand-obelix', 2], ['brand-promachine', 2]]);
    expect(library.agents.find((a) => a.id === 'sales-web')!.own.map((s) => s.id)).toContain(own.id);
    expect(library.skills.map((s) => [s.id, s.version, s.agents])).toEqual([[own.id, 1, ['sales-web']], ['tallas', 3, []]]);
  }, 60_000);

  it('starts only on the database it names and against the simulated quote service and desk', async () => {
    const name = new URL(db.url).pathname.slice(1);
    const env = { R4_TRIAL_DATABASE: name, R4_TRIAL_SIMULATED_ORIGIN: 'http://127.0.0.1:3299', R4_QUOTE_BASE_URL: 'http://127.0.0.1:3299/', R4_DESK_INGEST_URL: 'http://127.0.0.1:3299/ingest' };
    await expect(assertTrialGround(env, pool)).resolves.toBeUndefined();
    await expect(assertTrialGround({ ...env, R4_TRIAL_DATABASE: 'r4_production' }, pool)).rejects.toThrow(/R4_TRIAL_DATABASE/);
    // The real desk listens on this same host, on another port.
    await expect(assertTrialGround({ ...env, R4_DESK_INGEST_URL: 'http://127.0.0.1:3201/ingest' }, pool)).rejects.toThrow(/R4_DESK_INGEST_URL/);
    await expect(assertTrialGround({}, pool)).rejects.toThrow(/R4_QUOTE_BASE_URL/);
  });
});
