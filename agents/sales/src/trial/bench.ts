import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Logger } from 'pino';
import { createGatewayPlatform, loadGatewayConfig, type GatewayPlatform } from '@r4/channel-gateway';
import type { SkillSetReader } from '@r4/context-compiler';
import { PlatformError, SHARED_SKILL_KIND_PREFIX, sharedSkillSchema, skillInstructions, type AgentDefinition, type SharedSkill, type SkillSet } from '@r4/contracts';
import { autonomyEnabledFor, availableCapabilities, conversationKey, loadProductionConfig, profileLabel, type ProductionStore } from '@r4/live-ops';
import { createWorkerPlatform, loadWorkerConfig, type WorkerBindings, type WorkerPlatform } from '@r4/worker';
import { splitForSurface } from '@r4-adapters/meta';
import { composeSalesMetaGateway, composeSalesWebGateway, salesConversationTaskFactory } from '../production/composition.js';
import { assignedSkills, withSkills } from '../production/skill-set.js';
import { webSpendTodayUsd, type WebBudgetConfig } from '../production/web-budget.js';
import type { StoreKnowledgeRead } from '../workspace/store-knowledge-source.js';
import { TRIAL_BOTS, TRIAL_VERSION_FROM, trialBase, trialBot, trialMetaSet, trialPieceOwner, trialText, type TrialBot, type TrialText } from './bots.js';

type Env = Readonly<Record<string, string | undefined>>;

interface StoredSkill { readonly kind: string; readonly version: number; readonly note: string | null; readonly createdBy: string; readonly createdAt: string }
/** (ADR-090) The shared skills, as Artifacts (ADR-058) of the trial's own database: the newest version is the one being tried. */
export interface SkillLibrary {
  newest(prefix: string): Promise<readonly (StoredSkill & { readonly content: unknown })[]>;
  versions(kind: string): Promise<readonly StoredSkill[]>;
  version(kind: string, version: number): Promise<{ readonly content: unknown } | null>;
  createVersion(input: { kind: string; content: SharedSkill; createdBy: string; note: string | null; baseVersion?: number; newest: number | null }): Promise<{ readonly version: StoredSkill }>;
}

export interface TrialBenchOptions {
  /** The trial chat's own database (`assertTrialGround`). Every bot uses this pool: a loaded one opens no connections of its own. */
  readonly pool: pg.Pool;
  readonly env: Env;
  readonly logger: Logger;
  /** The kill switches: a trial bot obeys the ones of its database, like any other. */
  readonly controls: Pick<ProductionStore, 'readControls'>;
  /** Registers a text as its own immutable definition, before its bot is loaded. */
  readonly register: (definition: AgentDefinition) => Promise<unknown>;
  /** What this deployment's worker composes for the declared profile, with the set of the text being tried. */
  readonly composeWorker: (production: ReturnType<typeof loadProductionConfig>, skills: { readonly skillSets: SkillSetReader }) => WorkerBindings;
  /** The skill set in force for a definition that names one (ADR-085). */
  readonly skillSet: (name: string) => Promise<SkillSet | null>;
  readonly library: SkillLibrary;
  /** The signed store knowledge every bot reads. */
  readonly knowledge: StoreKnowledgeRead;
  readonly model: string;
  readonly budget: WebBudgetConfig;
  /** Bots loaded at once, and how long one stays loaded after its last use. */
  readonly maxLive?: number;
  readonly idleMs?: number;
}

export interface TrialMessage {
  readonly bot: string;
  /** Absent: a new conversation. */
  readonly conversation?: string | undefined;
  readonly text: string;
  /** Piece id → its whole text, for the pieces being tried; the rest as they are. */
  readonly changes?: Readonly<Record<string, string>> | undefined;
}

export interface TrialConversation {
  readonly conversation: string;
  readonly bot: string;
  readonly version: number;
  /** The task that answers now: its trace is the one of any QA conversation. */
  readonly taskId: string;
  /** `stopped`: the process restarted while the bot was answering; the next message resumes it. */
  readonly state: 'answering' | 'waiting' | 'person' | 'ended' | 'stopped';
  readonly reason: string | null;
  readonly messages: readonly { readonly who: 'customer' | 'agent' | 'operator' | 'platform'; readonly at: string; readonly parts: readonly string[] }[];
  /** Product key → name, for the web chat's cards (they only carry the key): what the bot read in this conversation. */
  readonly products: Readonly<Record<string, string>>;
  /** The skills that entered this conversation (ADR-085: only the ones it needed). */
  readonly skills: readonly string[];
}

interface Live {
  readonly agent: { readonly agentId: string; readonly version: number };
  readonly platforms: Promise<{ readonly gateway: GatewayPlatform; readonly worker: WorkerPlatform }>;
  usedAt: number;
  /** Messages being delivered to it now. */
  using: number;
}

/** Written and not sent yet, or not even handed to the delivery owner (a hold is not «about to be sent»). */
const UNSENT = `(exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.status in ('pending', 'dispatching') and o.hold_reason is null)
  or exists (select 1 from agent_run_steps s where s.task_id = t.task_id and s.decision_type = 'respond' and s.outcome = 'recorded'
              and not exists (select 1 from outbound_messages o where o.response_step_id = s.step_id)))`;
// A run lasts minutes: an older one is not running anymore (nothing of it keeps a bot loaded).
const BUSY_SQL = `select exists (select 1 from agent_tasks t where t.agent_id = $1 and t.agent_version = $2 and t.updated_at > now() - interval '20 minutes' and (t.status in ('pending', 'running') or ${UNSENT})) as busy`;
const TASKS_SQL = `select t.task_id, t.status, t.status_reason, (t.status in ('pending', 'running') or ${UNSENT}) as answering
  from channel_conversation_bindings b join agent_tasks t on t.task_id = b.task_id where b.channel = $1 and b.conversation_key = $2 order by b.created_at`;
/** What the customer wrote and what was sent, notices included; never the platform's own inputs. */
const SAID_SQL = `select i.received_at as at, 'customer' as who, m.content->>'text' as text
    from task_inputs i join memory_entries m on m.entry_id = i.memory_entry_id where i.task_id = any($1::uuid[]) and i.actor_kind = 'user'
  union all
  select o.created_at, o.origin, coalesce(o.body, s.decision->>'content')
    from outbound_messages o left join agent_run_steps s on s.step_id = o.response_step_id where o.task_id = any($1::uuid[]) and o.status in ('accepted', 'delivered', 'read')
  order by 1`;
const PRODUCTS_SQL = `select distinct on (key) p->>'productKey' as key, coalesce(p->>'name', p#>>'{facts,name}') as name
  from observations o, jsonb_path_query(o.payload, 'strict $.** ? (exists(@.productKey))') p
  where o.task_id = any($1::uuid[]) and coalesce(p->>'name', p#>>'{facts,name}') is not null order by key, o.observed_at desc`;
/** `skill:<agent>.<id>`, as the trace of each call names them. */
const SKILLS_SQL = `select distinct split_part(i.item_id, '.', 2) as id from context_snapshots s join context_snapshot_items i using (snapshot_id)
  where s.task_id = any($1::uuid[]) and i.decision = 'included' and starts_with(i.item_id, 'skill:') order by 1`;

/** What this process's environment gives a trial bot. Anything not named is off: a new switch never reaches a trial by itself. */
const KEPT_ENV = /^R4_(DATABASE_URL|LOG_LEVEL|BUILD_REF|TURN_GUARD|PROD_ALLOW_NETWORK|PROD_IDENTITY_HASH_KEY|(EXEC|CONTEXT|MODEL)_[A-Z_]+)$/;
/** The provider of every trial channel: it accepts each message and sends nothing anywhere. */
const accepted = () => {
  const id = `trial-${randomUUID()}`;
  return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify({ message_id: id, messageId: id })) });
};

const CONVERSATION = /^([a-z][a-z-]{2,63})\.(\d{10})\.(\d{15})$/;
/** Each text of a bot has its own account, so its gateway never takes another's messages (Meta's ids are numeric). */
const accountOf = (bot: TrialBot, version: number): string => (bot.channel === 'web' ? `r4-trial-${version}` : `9${version}`);

/**
 * (ADR-089) The trial chat: a real conversation with any bot, by brand and channel. One process serves them all and loads
 * each one when someone writes to it, with the texts being tried: the same gateway and worker composition its customers
 * would get, on the trial database. Only the channel's provider is simulated (`accepted`).
 */
export class TrialBench {
  readonly #o: TrialBenchOptions;
  readonly #live = new Map<string, Live>();
  readonly #sweep: NodeJS.Timeout;

  constructor(options: TrialBenchOptions) {
    this.#o = options;
    const idleMs = options.idleMs ?? 5 * 60_000;
    this.#sweep = setInterval(() => void this.#closeIdle(idleMs).catch((error: unknown) => options.logger.warn({ err: String(error) }, 'trial bots: idle sweep failed')), Math.min(idleMs, 60_000));
    this.#sweep.unref();
  }

  async bots() {
    const [{ state }, spentTodayUsd] = await Promise.all([this.#o.controls.readControls(), this.#spent()]);
    return {
      model: this.#o.model, spentTodayUsd, capUsd: this.#o.budget.capUsd,
      bots: TRIAL_BOTS.map((b) => ({ id: b.id, brand: b.brand, channel: b.channel, profile: profileLabel(b.profile), autonomy: autonomyEnabledFor(state, b.channel).enabled })),
    };
  }

  /** Everything a bot is made of, piece by piece, with its real text. */
  async bot(id: string) {
    const b = trialBot(id);
    const [set, knowledge, shared] = await Promise.all([this.#set(b), this.#o.knowledge(), this.#shared()]);
    const assigned = new Map(shared.filter((s) => s.skill.agents.includes(b.agentId)).map((s) => [s.id, s.version]));
    return {
      id: b.id, brand: b.brand, channel: b.channel, profile: profileLabel(b.profile), agent: b.agentId, model: this.#o.model,
      // Of its text and skills as they are now: a conversation goes on only with the version it started with.
      version: trialText(b, set).definition.version,
      // `shared`: the version of the shared skill it is (ADR-090); null for a piece of the agent's own.
      pieces: set.skills.map((s) => ({ id: s.id, title: s.title, load: s.load, when: s.when, text: s.text, owner: trialPieceOwner(s), shared: assigned.get(s.id) ?? null })),
      alwaysChars: skillInstructions(set).length,
      tools: availableCapabilities(b.profile),
      knowledge: knowledge.map((k) => ({ topic: k.topic, statement: k.statement })),
    };
  }

  /** (ADR-090) Every shared skill as it is now, and the agents one can be assigned to, each with the on_demand skills of its own. */
  async skills() {
    const agents = [...AGENTS].map((id) => ({ id, bots: TRIAL_BOTS.filter((b) => b.agentId === id) }));
    const [shared, own] = await Promise.all([this.#shared(), Promise.all(agents.map((a) => this.#own(a.bots[0]!)))]);
    return {
      agents: agents.map((a, i) => ({ id: a.id, bots: a.bots.map((b) => b.id), own: own[i]!.skills.filter((s) => s.load === 'on_demand').map((s) => ({ id: s.id, title: s.title })) })),
      skills: shared.map(({ skill, ...s }) => ({ ...s, ...skill })),
    };
  }

  /** One shared skill as it was in `version` (absent: as it is now), and every version it has had, newest first. */
  async skill(id: string, version?: number) {
    const kind = SHARED_SKILL_KIND_PREFIX + id;
    const versions = await this.#o.library.versions(kind);
    const wanted = version ?? versions[0]?.version;
    const found = wanted === undefined ? null : await this.#o.library.version(kind, wanted);
    if (!found) throw new PlatformError('not_found', 'skill_not_found', `there is no skill "${id}"${version ? ` v${version}` : ''}`);
    return { id, version: wanted!, ...sharedSkillSchema.parse(found.content), versions: versions.map(stored) };
  }

  /** Writes the next version of a shared skill: assigning it to an agent, or taking it away, is one more. `baseVersion`: the one the person was looking at (null: a new skill). */
  async saveSkill(id: string, change: { readonly content: SharedSkill; readonly baseVersion: number | null; readonly note: string | null; readonly by: string }) {
    const unknown = change.content.agents.filter((a) => !AGENTS.has(a));
    if (unknown.length > 0) throw new PlatformError('validation', 'skill_agent_unknown', `no agent "${unknown.join('", "')}" can use skills`);
    const { version } = await this.#o.library.createVersion({ kind: SHARED_SKILL_KIND_PREFIX + id, content: change.content, createdBy: change.by, note: change.note, newest: change.baseVersion, ...(change.baseVersion === null ? {} : { baseVersion: change.baseVersion }) });
    this.#o.logger.info({ event: 'trial.skill.saved', skill: id, version: version.version, agents: change.content.agents }, 'shared skill saved');
    return { id, ...stored(version) };
  }

  async message(m: TrialMessage): Promise<TrialConversation> {
    const bot = trialBot(m.bot);
    const text = trialText(bot, await this.#set(bot), m.changes);
    const { version } = text.definition;
    const id = m.conversation ?? `${bot.id}.${version}.${randomInt(1e14, 3e14)}`;
    const at = parseConversation(id);
    if (at.bot !== bot || at.version !== version) throw new PlatformError('conflict', 'trial_text_changed', 'this conversation belongs to another bot or to another text of it: start a new one');
    // ponytail: a run counts when it ends, so the day can pass the cap by the few runs going on.
    if ((await this.#spent()) >= this.#o.budget.capUsd) throw new PlatformError('precondition', 'trial_budget_spent', `the trial chat reached its daily cap of US$ ${this.#o.budget.capUsd}`);
    const live = this.#open(bot, text);
    live.using += 1;
    try {
      const { gateway } = await live.platforms;
      const outcome = await gateway.ingress.ingest(
        { channel: bot.channel, accountRef: accountOf(bot, version), conversationRef: at.ref, senderRef: at.ref, providerEventId: `trial-${randomUUID()}`, occurredAt: new Date().toISOString(), content: { kind: 'text', text: m.text }, metadata: {} },
        `trial-${randomUUID()}`,
      );
      if (outcome.kind !== 'ingested') throw new PlatformError('unavailable', 'trial_message_not_taken', `the message was not taken (${outcome.kind})`);
    } finally {
      live.using -= 1;
    }
    return this.conversation(id);
  }

  async conversation(id: string): Promise<TrialConversation> {
    const { bot, version, ref } = parseConversation(id);
    const key = conversationKey(this.#o.env.R4_PROD_IDENTITY_HASH_KEY ?? '', bot.channel, accountOf(bot, version), ref);
    const tasks = (await this.#o.pool.query<{ task_id: string; status: string; status_reason: string | null; answering: boolean }>(TASKS_SQL, [bot.channel, key])).rows;
    const last = tasks.at(-1);
    if (!last) throw new PlatformError('not_found', 'conversation_not_found', 'no trial conversation with that reference');
    const taskIds = [tasks.map((t) => t.task_id)];
    const said = (await this.#o.pool.query<{ at: Date; who: TrialConversation['messages'][number]['who']; text: string }>(SAID_SQL, taskIds)).rows;
    const cards = bot.channel === 'web' && said.some((s) => s.who === 'agent' && s.text.includes('[[P'));
    const [products, skills] = await Promise.all([cards ? this.#o.pool.query<{ key: string; name: string }>(PRODUCTS_SQL, taskIds).then((r) => r.rows) : [], this.#o.pool.query<{ id: string }>(SKILLS_SQL, taskIds).then((r) => r.rows)]);
    const live = this.#live.get(liveKey(bot, version));
    if (live) live.usedAt = Date.now();
    const state = tasks.some((t) => t.answering) ? (live ? 'answering' : 'stopped') : last.status === 'waiting' ? 'waiting' : last.status === 'blocked' || last.status === 'requires_approval' ? 'person' : 'ended';
    return {
      conversation: id, bot: bot.id, version, taskId: last.task_id, state, reason: last.status_reason,
      messages: said.map((s) => ({ who: s.who, at: s.at.toISOString(), parts: s.who === 'customer' || bot.channel === 'web' ? [s.text] : splitForSurface(s.text, bot.channel) })),
      products: Object.fromEntries(products.map((p) => [p.key, p.name])),
      skills: skills.map((s) => s.id),
    };
  }

  /** Bots loaded now (tests and the log). */
  get loaded(): readonly string[] {
    return [...this.#live.keys()];
  }

  async close(): Promise<void> {
    clearInterval(this.#sweep);
    await Promise.all([...this.#live.keys()].map((key) => this.#unload(key)));
  }

  #spent(): Promise<number> {
    return webSpendTodayUsd(this.#o.pool, null, this.#o.budget, new Date(), TRIAL_VERSION_FROM);
  }

  /** The shared skills as they are now, by name. */
  async #shared() {
    return (await this.#o.library.newest(SHARED_SKILL_KIND_PREFIX)).map((a) => ({ id: a.kind.slice(SHARED_SKILL_KIND_PREFIX.length), ...stored(a), skill: sharedSkillSchema.parse(a.content) }));
  }

  /** What a bot runs with: its own pieces and the shared skills assigned to its agent. */
  async #set(bot: TrialBot): Promise<SkillSet> {
    const [own, shared] = await Promise.all([this.#own(bot), this.#shared()]);
    return withSkills(own, assignedSkills(shared, bot.agentId));
  }

  async #own(bot: TrialBot): Promise<SkillSet> {
    if (bot.channel !== 'web') return trialMetaSet(bot);
    const [name] = trialBase(bot).skills;
    const set = name ? await this.#o.skillSet(name) : null;
    if (!set) throw new PlatformError('unavailable', 'trial_skills_missing', `${bot.id} has no skill set in this database`);
    return set;
  }

  /** The bot with this text, loaded or loading. Synchronous on purpose: two messages at once load it once. */
  #open(bot: TrialBot, text: TrialText): Live {
    const key = liveKey(bot, text.definition.version);
    const found = this.#live.get(key);
    if (found) {
      found.usedAt = Date.now();
      return found;
    }
    const { agentId, version } = text.definition;
    // It takes its place first; room is made for it, and it is loaded, from the next turn on.
    const live: Live = { agent: { agentId, version }, usedAt: Date.now(), using: 0, platforms: Promise.resolve().then(() => this.#makeRoom(key)).then(() => this.#load(bot, text)) };
    this.#live.set(key, live);
    // A bot that did not start is not loaded: the next message tries again.
    live.platforms.catch(() => {
      if (this.#live.get(key) === live) this.#live.delete(key);
    });
    return live;
  }

  async #load(bot: TrialBot, text: TrialText) {
    const { pool, logger } = this.#o;
    const { agentId, version } = text.definition;
    const env = this.#botEnv(bot, version);
    const production = loadProductionConfig(env);
    await this.#o.register(text.definition);
    const options = { pool, production, env, fetch: accepted };
    // The bot only answers: nothing the platform would start by itself (follow-ups, observed or sent) runs in a trial.
    const { contact: _contact, contactObserved: _observed, ...bindings } = (bot.channel === 'web' ? composeSalesWebGateway(options) : composeSalesMetaGateway(options)).bindings;
    const skills = { skillSets: { current: () => Promise.resolve({ version, set: text.set }) } };
    const worker = await createWorkerPlatform(
      loadWorkerConfig(env),
      // `test` presence: a trial worker never counts as the worker of a channel's customers.
      { ...this.#o.composeWorker(production, skills), presence: { executionMode: 'test', runtimeProfile: profileLabel(bot.profile) }, servedAgents: [{ agentId, version }] },
      { logger, pool },
    );
    try {
      const gateway = await createGatewayPlatform(loadGatewayConfig(env), { ...bindings, taskFactory: salesConversationTaskFactory(pool, version, agentId) }, { logger, pool });
      gateway.start();
      worker.worker.start();
      logger.info({ event: 'trial.bot.loaded', bot: bot.id, version, live: this.#live.size }, 'trial bot loaded');
      return { gateway, worker };
    } catch (error) {
      await worker.close();
      throw error;
    }
  }

  #botEnv(bot: TrialBot, version: number): Env {
    const account = accountOf(bot, version);
    const secret = randomBytes(24).toString('hex');
    return {
      ...Object.fromEntries(Object.entries(this.#o.env).filter(([name]) => KEPT_ENV.test(name))),
      R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profileLabel(bot.profile), R4_PROD_ROLLOUT_PERCENT: '100', R4_PROD_DISPATCH_POLL_MS: '500',
      R4_WORKER_ID: `trial-worker:${bot.id}:${version}`, R4_GATEWAY_ID: `trial-gateway:${bot.id}:${version}`, R4_WORKER_POLL_MS: '500',
      // Nobody uses these: the message enters after the channel's signature check and `accepted` is the only provider.
      ...(bot.channel === 'web'
        ? { R4_WEB_ACCOUNT_REF: account, R4_WEB_SHARED_SECRET: secret, R4_WEB_EDGE_URL: 'http://127.0.0.1:9' }
        : { R4_META_PAGE_ID: bot.channel === 'facebook' ? account : `${account}0`, ...(bot.channel === 'instagram' ? { R4_META_INSTAGRAM_ACCOUNT_ID: account } : {}), R4_META_PAGE_ACCESS_TOKEN: secret, R4_META_APP_SECRET: secret, R4_META_VERIFY_TOKEN: secret, R4_META_GRAPH_BASE_URL: 'http://127.0.0.1:9' }),
    };
  }

  /** Unloads the bots used longest ago until this one fits; never one that is answering. */
  async #makeRoom(key: string): Promise<void> {
    const max = this.#o.maxLive ?? 3;
    for (const [other, live] of [...this.#live].sort((a, b) => a[1].usedAt - b[1].usedAt)) {
      if (this.#live.size <= max) return;
      if (other !== key) await this.#unloadIfFree(other, live);
    }
    if (this.#live.size > max) throw new PlatformError('unavailable', 'trial_busy', `${max} trial bots are answering now: try again in a moment`);
  }

  async #closeIdle(idleMs: number): Promise<void> {
    for (const [key, live] of [...this.#live]) if (Date.now() - live.usedAt > idleMs) await this.#unloadIfFree(key, live);
  }

  async #unloadIfFree(key: string, live: Live): Promise<void> {
    const { usedAt, agent } = live;
    if (live.using > 0) return;
    const busy = (await this.#o.pool.query<{ busy: boolean }>(BUSY_SQL, [agent.agentId, agent.version])).rows[0]?.busy !== false;
    // Used while asking: it stays.
    if (busy || live.using > 0 || live.usedAt !== usedAt || this.#live.get(key) !== live) return;
    await this.#unload(key);
  }

  async #unload(key: string): Promise<void> {
    const live = this.#live.get(key);
    if (!live) return;
    this.#live.delete(key);
    const platforms = await live.platforms.catch(() => null);
    await platforms?.worker.close();
    await platforms?.gateway.close();
    this.#o.logger.info({ event: 'trial.bot.unloaded', bot: key, live: this.#live.size }, 'trial bot unloaded');
  }
}

/** The agents a shared skill can be assigned to. */
const AGENTS: ReadonlySet<string> = new Set(TRIAL_BOTS.map((b) => b.agentId));
const stored = ({ version, note, createdBy, createdAt }: StoredSkill) => ({ version, note, by: createdBy, at: createdAt });
const liveKey = (bot: TrialBot, version: number): string => `${bot.id}.${version}`;

function parseConversation(id: string): { readonly bot: TrialBot; readonly version: number; readonly ref: string } {
  const match = CONVERSATION.exec(id);
  if (!match) throw new PlatformError('validation', 'invalid_conversation', 'the conversation reference is not one of the trial chat');
  return { bot: trialBot(match[1]!), version: Number(match[2]), ref: match[3]! };
}

/**
 * A trial conversation writes tasks, asks for quotes and tells the sales desk: it only starts on the database and against
 * the stand-ins the deployment names. Loopback proves nothing here: the real services listen on the same host.
 */
export async function assertTrialGround(env: Env, pool: Pick<pg.Pool, 'query'>): Promise<void> {
  const problems: string[] = [];
  const { rows } = await pool.query<{ name: string }>('select current_database() as name');
  if (!env.R4_TRIAL_DATABASE || rows[0]?.name !== env.R4_TRIAL_DATABASE) problems.push('R4_DATABASE_URL is not the database R4_TRIAL_DATABASE names');
  const origin = (value: string | undefined): string | null => (value && URL.canParse(value) ? new URL(value).origin : null);
  const simulated = origin(env.R4_TRIAL_SIMULATED_ORIGIN);
  for (const name of ['R4_QUOTE_BASE_URL', 'R4_DESK_INGEST_URL']) if (!simulated || origin(env[name]) !== simulated) problems.push(`${name} is not at R4_TRIAL_SIMULATED_ORIGIN (the simulated quote service and desk)`);
  if (problems.length > 0) throw new PlatformError('precondition', 'trial_ground_refused', `refusing to start the trial chat:\n- ${problems.join('\n- ')}`);
}
