import type pg from 'pg';
import { CONTACT_TURN_INPUT_SOURCE, localClock, type ContactCandidate, type ContactRules, type ContactSource } from '@r4/live-ops';
import { deskSignalsOf } from '../capabilities/desk-opportunity.js';
import { chileDate, NEXT_STEP_CAPABILITY_ID, nextStepOutput, type NextStepOutput } from '../capabilities/next-step.js';
import { SALES_CONTACT_RULES } from './contact.js';
import { AFTER_SALES_CAPABILITIES, followUpMessageProblem, leadTemperature, seenProductName, SEVERAL_PRODUCTS, type InterestFollowUpRow, type LeadTemperature } from './interest-follow-up.js';

/**
 * (ADR-086) The agent's initiative on the website chat: what opens a turn of its own, and what may leave it. Every
 * message goes through the contact gate (ADR-055); the agent decides whether there is anything worth saying, and saying
 * nothing is a valid answer. Off unless R4_WEB_INITIATIVE is draft or active.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** (ADR-086 Decision 5) The owner's rules with the website's free-text window: the visitor's session, not Meta's 24 h. */
export const SALES_WEB_CONTACT_RULES: ContactRules = Object.freeze({ ...SALES_CONTACT_RULES, version: 'sales-web-contact@1', freeTextWindowMs: 7 * DAY });

export const INITIATIVE_PARTS = ['prepare', 'return', 'step', 'review'] as const;
export type InitiativePart = (typeof INITIATIVE_PARTS)[number];
export interface InitiativeConfig {
  /** draft: the agent writes, the decision is recorded and nothing goes out. */
  readonly mode: 'draft' | 'active';
  readonly parts: ReadonlySet<InitiativePart>;
  /** Percent of conversations that would be written to and are not (the control group), fixed per conversation. */
  readonly holdoutPercent: number;
  /** Turns opened per local day, all kinds: the cost ceiling of the agent's own initiative. */
  readonly dailyTurns: number;
  readonly waits: InitiativeWaits;
}

/** How long after the contact's last message each part acts: the pause it prepares in, the visit that counts as coming back, the daily review. */
export interface InitiativeWaits { readonly prepareMs: number; readonly returnMs: number; readonly reviewMs: number }
export const INITIATIVE_WAITS: InitiativeWaits = Object.freeze({ prepareMs: 45 * MINUTE, returnMs: 3 * HOUR, reviewMs: 18 * HOUR });
/** The sign that the visitor is back is fresh for a while. */
export const RETURN_FRESH_MS = 30 * MINUTE;
const REVIEW_FROM_MINUTE = 10 * 60;
/** New turns per sweep (one a minute), and none while this many are still open: the worker that runs them also answers the customers writing now. */
const TURNS_AT_ONCE = 2;
/** An open turn is resolved by the sweep long before this (CONTACT_TURN_WAIT_MS); past it, it is dropped. */
const TURN_DEADLINE_MS = HOUR;

export type InitiativeKind = 'prepara' | 'equipo' | 'vuelta' | 'dia';
const PREFIX = 'sales.initiative:';
export const initiativeSourceRef = (taskId: string, kind: InitiativeKind, key: string) => `${PREFIX}${taskId.toLowerCase()}:${kind}:${key}`;
const kindOf = (ref: string): InitiativeKind | null => (['prepara', 'equipo', 'vuelta', 'dia'] as const).find((k) => ref.includes(`:${k}:`)) ?? null;

export interface InitiativeRow extends Pick<InterestFollowUpRow, 'now' | 'taskId' | 'channel' | 'conversationKey' | 'lastInboundAt' | 'contactLastInboundAt' | 'idleWaiting' | 'observations'> {
  readonly presence: { readonly state: 'present' | 'away'; readonly at: Date } | null;
  /** The agent searched products for this contact: interest enough, even when it read no product sheet. */
  readonly searched: boolean;
  /** A person wrote from the desk, a handoff ever happened, or a consultation is still open. */
  readonly personInvolved: boolean;
  /** The team answered a consultation the agent made in a turn of its own, and nothing has gone out since. */
  readonly teamAnsweredAt: Date | null;
  /** The last message on the platform's initiative that went out to this contact. */
  readonly lastContactAt: Date | null;
  /** The initiative turn still undecided, if any. */
  readonly openTurn: { readonly ref: string; readonly openedAt: Date; readonly readCatalog: boolean } | null;
  readonly decidedRefs: readonly string[];
}

/** The agent's latest note (ADR-086 part 1), from its recorded receipt; null when it left none or it does not parse. */
export function latestNextStep(observations: InitiativeRow['observations']): NextStepOutput | null {
  const last = observations.filter((o) => o.outcome === 'succeeded' && o.source.kind === 'action' && o.source.capabilityId === NEXT_STEP_CAPABILITY_ID).at(-1);
  const parsed = nextStepOutput.safeParse((last?.payload as { result?: unknown } | undefined)?.result);
  return parsed.success ? parsed.data : null;
}

/** What makes a message worth sending. Part 5 proposes changes to this text; a person signs them. */
export const INITIATIVE_GUIDE =
  'Escribe solo si le sirve: algo nuevo para su compra (volvió el stock, encontraste un reemplazo, respondió el equipo) o el paso concreto que le faltaba. Parte por lo que le interesaba y termina con una pregunta fácil de contestar, en el tono de la conversación. No lo presiones ni digas que lo estabas esperando.';

const WHY: Readonly<Record<Exclude<InitiativeKind, 'prepara'>, string>> = {
  equipo: 'El equipo respondió la consulta que hiciste por este cliente.',
  vuelta: 'El cliente volvió a la tienda y está mirando ahora.',
  dia: 'Es tu revisión del día de esta conversación. Antes de decidir, vuelve a leer en el catálogo lo que le interesaba: puede haber llegado, agotado o cambiado.',
};

/** A second message with nothing new is pressure: the same question again, days later. */
const UNANSWERED = ' Ya le escribiste por tu cuenta después de su último mensaje y no contestó: escríbele solo si hay algo nuevo que contarle, nunca para repetir la pregunta.';

export function initiativeFrame(kind: Exclude<InitiativeKind, 'prepara'>, product: string | null, step: NextStepOutput | null, guide = INITIATIVE_GUIDE, unanswered = false): string {
  const noted = step ? ` Tu próximo paso anotado: «${step.step}».` : '';
  return `[r4:iniciativa] ${WHY[kind]} Le interesaba ${product ?? SEVERAL_PRODUCTS}.${noted}${unanswered ? UNANSWERED : ''} Decide si le escribes. Vuelve a leer en el catálogo lo que vayas a afirmar. ${guide} Si escribes, es UN solo mensaje corto, sin precios, montos, descuentos ni plazos, y sin tarjetas ni botones. Si no hay nada útil que decir, no respondas: termina el turno con wait y di por qué en reason.`;
}

export function prepareFrame(product: string | null): string {
  return `[r4:prepara] El cliente dejó de escribir después de ver ${product ?? 'varios productos'}. No le respondas: en este turno nada le llega. Haz ahora el trabajo que le falta para decidir. Si lo que quería está agotado y no encontraste reemplazo, busca con catalog.discover otras opciones disponibles que sirvan para lo mismo. Si dio su comuna y no calculaste el despacho, calcúlalo. Si quedó una duda suya que no pudiste resolver (una talla, una medida, una compatibilidad), consúltala al equipo en este turno: anotarla no le avisa a nadie. No repitas lecturas que ya hiciste. Al final anota una sola vez el próximo paso con ${NEXT_STEP_CAPABILITY_ID}, incluyendo lo que encontraste, y termina el turno con wait, sin responder.`;
}

/** Model output is untrusted: one short message, no amounts; availability only when this very turn read the catalog. */
export function acceptInitiativeReply(reply: string, readCatalog: boolean): string | null {
  const problem = followUpMessageProblem(reply);
  return problem === null || (problem === 'stock' && readCatalog) ? reply.trim() : null;
}

/** Whether a conversation belongs to the control group: fixed for the contact, from its opaque key. */
export const inHoldout = (conversationKey: string, percent: number): boolean => Number.parseInt(conversationKey.slice(0, 8), 16) % 100 < percent;

const HEAT: Readonly<Record<LeadTemperature, number>> = { caliente: 0, tibio: 1, frio: 2 };
const ORDER: Readonly<Record<InitiativeKind, number>> = { equipo: 0, vuelta: 1, dia: 2, prepara: 3 };

/** The turns due now, from the rows (pure): open ones first (the sweep resolves them), then new ones within the day's cap. */
export function planInitiative(rows: readonly InitiativeRow[], config: InitiativeConfig, openedToday: number, guide = INITIATIVE_GUIDE): ContactCandidate[] {
  const open: ContactCandidate[] = [];
  const due: { readonly candidate: ContactCandidate; readonly order: number; readonly heat: number }[] = [];
  for (const r of rows) {
    const last = r.lastInboundAt?.getTime();
    if (last === undefined) continue;
    const now = r.now.getTime();
    const product = seenProductName(r.observations);
    const step = latestNextStep(r.observations);
    const build = (kind: InitiativeKind, ref: string, deadline: Date, readCatalog: boolean): ContactCandidate => ({
      sourceRef: ref, noticeKey: ref, purpose: kind === 'prepara' ? 'preparacion' : 'seguimiento', channel: r.channel, conversationKey: r.conversationKey, taskId: r.taskId,
      lastInboundAt: r.lastInboundAt!, deadline, template: null, text: `Turno de iniciativa (${kind}) sin mensaje.`,
      agent: {
        frame: kind === 'prepara' ? prepareFrame(product) : initiativeFrame(kind, product, step, guide, (r.lastContactAt?.getTime() ?? 0) > last),
        delivery: kind === 'prepara' || config.mode === 'draft' ? 'never' : 'optional',
        accept: (reply) => acceptInitiativeReply(reply, readCatalog),
      },
      ...(kind !== 'prepara' && inHoldout(r.conversationKey, config.holdoutPercent) ? { withheld: 'control' } : {}),
    });
    if (r.openTurn) {
      const kind = kindOf(r.openTurn.ref);
      if (kind) open.push(build(kind, r.openTurn.ref, new Date(r.openTurn.openedAt.getTime() + TURN_DEADLINE_MS), r.openTurn.readCatalog));
      continue;
    }
    if (!r.idleWaiting || r.personInvolved || (r.contactLastInboundAt?.getTime() ?? last) > last || now >= last + 7 * DAY) continue;
    if (r.observations.some((o) => AFTER_SALES_CAPABILITIES.includes(o.source.capabilityId ?? ''))) continue;
    const signals = deskSignalsOf(r.observations, 'conversacion');
    const heat = leadTemperature(signals) ?? (r.searched ? 'frio' : null);
    if (!heat) continue;
    const today = chileDate(r.now);
    const local = localClock(r.now, SALES_WEB_CONTACT_RULES.timeZone);
    const inHours = SALES_WEB_CONTACT_RULES.days.includes(local.weekday) && local.minute >= SALES_WEB_CONTACT_RULES.fromMinute && local.minute < SALES_WEB_CONTACT_RULES.toMinute && !SALES_WEB_CONTACT_RULES.closed?.(r.now);
    const mayWrite = inHours && (r.lastContactAt === null || now - r.lastContactAt.getTime() >= SALES_WEB_CONTACT_RULES.minGapMs);
    const back = r.presence?.state === 'present' && r.presence.at.getTime() >= last + config.waits.returnMs && now - r.presence.at.getTime() < RETURN_FRESH_MS;
    // A noted step owns its date: until then the daily review leaves the conversation alone.
    const stepDue = step !== null && step.dueOn <= today;
    const reviewDue = step === null ? config.parts.has('review') && now >= last + config.waits.reviewMs : stepDue && config.parts.has('step');
    const wanted: readonly (readonly [InitiativeKind, boolean, string])[] = [
      ['equipo', mayWrite && config.parts.has('prepare') && r.teamAnsweredAt !== null, today],
      ['vuelta', mayWrite && config.parts.has('return') && back, today],
      ['dia', mayWrite && local.minute >= REVIEW_FROM_MINUTE && reviewDue, today],
      ['prepara', config.parts.has('prepare') && !signals.includes('cotizacion') && now >= last + config.waits.prepareMs && now < last + DAY, String(Math.floor(last / 1000))],
    ];
    const next = wanted.map(([kind, on, key]) => ({ kind, on, ref: initiativeSourceRef(r.taskId, kind, key) })).find((w) => w.on && !r.decidedRefs.includes(w.ref));
    if (next) due.push({ candidate: build(next.kind, next.ref, new Date(now + TURN_DEADLINE_MS), false), order: ORDER[next.kind], heat: HEAT[heat] });
  }
  due.sort((a, b) => a.order - b.order || a.heat - b.heat || b.candidate.lastInboundAt.getTime() - a.candidate.lastInboundAt.getTime());
  return [...open, ...due.slice(0, Math.max(0, Math.min(TURNS_AT_ONCE - open.length, config.dailyTurns - openedToday))).map((d) => d.candidate)];
}

/** What the temperature, the product, the note and the after-sales exclusion are read from. */
const READS = ['quote.preview', 'quote.create', 'sales.workspace.update', 'catalog.build_step', 'shipping.quote', 'catalog.get_product_context', 'catalog.get_products_context', NEXT_STEP_CAPABILITY_ID, ...AFTER_SALES_CAPABILITIES];

/** (ADR-086) The channel's open conversations of the last 7 days, on the temporal clock (`r4_now()`). */
export function salesInitiativeSource(pool: pg.Pool, channel: string, config: InitiativeConfig, guide: () => Promise<string> = () => Promise.resolve(INITIATIVE_GUIDE)): ContactSource {
  return {
    async due(limit) {
      const r = await pool.query<{
        now: Date; opened_today: number; task_id: string | null; channel: string; conversation_key: string; last_inbound_at: Date | null; contact_last_inbound_at: Date | null; idle_waiting: boolean;
        presence: 'present' | 'away' | null; presence_at: Date | null; searched: boolean; person_involved: boolean; team_answered_at: Date | null; last_contact_at: Date | null;
        open_ref: string | null; opened_at: Date | null; read_catalog: boolean; decided_refs: string[]; observations: { kind: string; capabilityId: string; outcome: string; payload: unknown }[];
      }>(
        // ponytail: reads every open conversation of the week on each sweep (hundreds); add a cursor if the channel grows to thousands.
        `with clock as (select r4_now() as now),
              own_turns as (select ti.task_id, ti.external_key, ti.received_at from task_inputs ti where ti.source_ref = $3 and ti.external_key like '${PREFIX}%' and ti.received_at > (select now from clock) - interval '8 days'),
              cases as (select b.* from channel_conversation_bindings b
                         where b.channel = $1 and b.autonomy = 'autonomous' and b.status = 'open' and b.last_inbound_at > (select now from clock) - interval '7 days')
         select clock.now,
                (select count(*)::int from own_turns o join channel_conversation_bindings x on x.task_id = o.task_id and x.channel = $1
                  where (o.received_at at time zone 'America/Santiago')::date = (clock.now at time zone 'America/Santiago')::date) as opened_today,
                b.task_id, b.channel, b.conversation_key, b.last_inbound_at, b.presence, b.presence_at,
                (select max(b2.last_inbound_at) from channel_conversation_bindings b2 where b2.channel = b.channel and b2.conversation_key = b.conversation_key) as contact_last_inbound_at,
                (t.status = 'waiting'
                  and exists (select 1 from task_waits w where w.task_id = t.task_id and w.status = 'waiting' and w.kind = 'WAIT_FOR_INPUT')
                  and not exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.status in ('pending', 'dispatching', 'unknown'))
                  and not exists (select 1 from action_executions e where e.task_id = t.task_id and e.status not in ('succeeded', 'rejected', 'failed'))) as idle_waiting,
                exists (select 1 from observations o where o.task_id = t.task_id and o.capability_id in ('catalog.search', 'catalog.discover') and o.outcome = 'succeeded') as searched,
                (exists (select 1 from human_requests h where h.task_id = t.task_id and (h.kind = 'handoff' or h.status = 'requested'))
                  or exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.origin = 'operator')) as person_involved,
                (select max(h.updated_at) from human_requests h
                  where h.task_id = t.task_id and h.kind = 'consultation' and h.status = 'answered'
                    and exists (select 1 from own_turns o where o.task_id = t.task_id and o.received_at <= h.created_at and o.received_at > b.last_inbound_at)
                    and not exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.created_at > h.updated_at)) as team_answered_at,
                (select max(d.decided_at) from contact_decisions d where d.channel = b.channel and d.conversation_key = b.conversation_key and d.mode = 'active' and d.outcome = 'send') as last_contact_at,
                turn.external_key as open_ref, turn.received_at as opened_at,
                exists (select 1 from observations o where o.task_id = t.task_id and o.capability_id like 'catalog.%' and o.outcome = 'succeeded' and o.observed_at >= turn.received_at) as read_catalog,
                coalesce((select jsonb_agg(d.source_ref) from contact_decisions d where d.task_id = t.task_id and d.source_ref like '${PREFIX}%'), '[]'::jsonb) as decided_refs,
                coalesce((select jsonb_agg(jsonb_build_object('kind', o.source_kind, 'capabilityId', o.capability_id, 'outcome', o.outcome, 'payload', o.payload) order by o.observed_at, o.observation_id)
                            from observations o where o.task_id = t.task_id and o.capability_id = any($2)), '[]'::jsonb) as observations
           from clock left join cases b on true left join agent_tasks t on t.task_id = b.task_id
           left join lateral (select o.external_key, o.received_at from own_turns o
                               where o.task_id = b.task_id and not exists (select 1 from contact_decisions d where d.source_ref = o.external_key)
                               order by o.received_at limit 1) turn on true`,
        [channel, READS, CONTACT_TURN_INPUT_SOURCE],
      );
      const first = r.rows[0]!;
      const rows: InitiativeRow[] = r.rows.filter((x) => x.task_id !== null).map((x) => ({
        now: x.now, taskId: x.task_id!, channel: x.channel, conversationKey: x.conversation_key, lastInboundAt: x.last_inbound_at, contactLastInboundAt: x.contact_last_inbound_at, idleWaiting: x.idle_waiting,
        presence: x.presence && x.presence_at ? { state: x.presence, at: x.presence_at } : null, searched: x.searched, personInvolved: x.person_involved, teamAnsweredAt: x.team_answered_at, lastContactAt: x.last_contact_at,
        openTurn: x.open_ref && x.opened_at ? { ref: x.open_ref, openedAt: x.opened_at, readCatalog: x.read_catalog } : null, decidedRefs: x.decided_refs,
        observations: x.observations.map((o) => ({ source: { kind: o.kind, capabilityId: o.capabilityId }, outcome: o.outcome, payload: o.payload })) as unknown as InitiativeRow['observations'],
      }));
      return { now: first.now, candidates: planInitiative(rows, config, first.opened_today, await guide()).slice(0, limit) };
    },
  };
}

export const INITIATIVE_ENV = ['R4_WEB_INITIATIVE', 'R4_WEB_INITIATIVE_PARTS', 'R4_WEB_INITIATIVE_HOLDOUT_PERCENT', 'R4_WEB_INITIATIVE_DAILY_TURNS', 'R4_WEB_INITIATIVE_WAITS_MINUTES'] as const;

/** Off unless R4_WEB_INITIATIVE is draft or active; every other value is checked and refuses to start when it is wrong. */
export function loadInitiative(env: Readonly<Record<string, string | undefined>>): InitiativeConfig | null {
  const mode = (env.R4_WEB_INITIATIVE ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'off') return null;
  if (mode !== 'draft' && mode !== 'active') throw new Error('R4_WEB_INITIATIVE must be off, draft or active');
  const parts = (env.R4_WEB_INITIATIVE_PARTS ?? INITIATIVE_PARTS.join(',')).split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !(INITIATIVE_PARTS as readonly string[]).includes(p))) throw new Error(`R4_WEB_INITIATIVE_PARTS must list some of ${INITIATIVE_PARTS.join(', ')}`);
  const waits = (env.R4_WEB_INITIATIVE_WAITS_MINUTES ?? '').trim() === '' ? [] : env.R4_WEB_INITIATIVE_WAITS_MINUTES!.split(',').map(Number);
  if (waits.length !== 0 && (waits.length !== 3 || waits.some((n) => !Number.isInteger(n) || n < 1 || n > 7 * 24 * 60))) throw new Error('R4_WEB_INITIATIVE_WAITS_MINUTES must be three whole minutes: prepare,return,review');
  const int = (name: (typeof INITIATIVE_ENV)[number], fallback: number, max: number) => {
    const raw = (env[name] ?? '').trim();
    const n = raw === '' ? fallback : Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} must be an integer from 0 to ${max}`);
    return n;
  };
  return { mode, parts: new Set(parts as InitiativePart[]), holdoutPercent: int('R4_WEB_INITIATIVE_HOLDOUT_PERCENT', 0, 90), dailyTurns: int('R4_WEB_INITIATIVE_DAILY_TURNS', 20, 1000),
    waits: waits.length === 3 ? { prepareMs: waits[0]! * MINUTE, returnMs: waits[1]! * MINUTE, reviewMs: waits[2]! * MINUTE } : INITIATIVE_WAITS };
}
