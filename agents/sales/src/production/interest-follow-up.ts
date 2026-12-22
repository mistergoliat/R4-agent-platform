import type pg from 'pg';
import { CONTACT_TURN_INPUT_SOURCE, type ContactCandidate, type ContactSource } from '@r4/live-ops';
import { deskSignalsOf, type DeskSignal } from '../capabilities/desk-opportunity.js';
import { FOLLOW_UP_1_FROM_MS, FOLLOW_UP_1_UNTIL_MS, SALES_CONTACT_RULES, SALES_QUOTE_OPT_OUT_LINE } from './contact.js';

/**
 * (ADR-077) The follow-up of a conversation that showed interest and got no quote. Phase T3: this source is composed
 * as observed only (`GatewayBindings.contactObserved`) in the gateway of every channel, so the gate decides and records
 * what would go out and nothing is sent. The text recorded is the owner's reference text.
 * Phase T4 (`R4_PROD_INTEREST_FOLLOWUP_MODE=active`, off by default): on WhatsApp, Instagram and Facebook the source
 * joins the pack's contact sources under R4_PROD_CONTACT_MODE; in `active` the agent writes the message in its own turn
 * (`interestFollowUpFrame`), the platform holds it, checks it (`followUpMessageProblem`) and sends it with the opt-out
 * line, or the reference text instead (ContactSweep). Never on the website chat.
 */

export type LeadTemperature = 'caliente' | 'tibio' | 'frio';

/**
 * (ADR-077 Decision 1) How close to buying a conversation is, from its recorded signals only (the model has no say).
 * caliente: a quote, or shipping quoted to a commune for a product seen; tibio: a product seen and a proposal;
 * frio: a product seen and nothing else; null: no product seen.
 * ponytail: the two signals the ADR adds (a stated budget, a second question about the same product) do not exist
 * yet; they wait for real numbers (T2).
 * Not here on purpose: whether the conversation is post-sale. That is the classification the agent records for the
 * desk, and the pack never keys behavior on it (ADR-062 O1, tests/contract/sales-boundaries.test.ts). A post-sale case
 * that looked at a product is «frio» in this record. Before anything is sent (T4) such a case is left out by what was
 * recorded in it, never by the label: `afterSalesOrPerson`.
 */
export function leadTemperature(signals: readonly DeskSignal[]): LeadTemperature | null {
  const has = (s: DeskSignal) => signals.includes(s);
  if (has('cotizacion') || (has('despacho') && has('producto'))) return 'caliente';
  if (has('producto') && has('propuesta')) return 'tibio';
  return has('producto') ? 'frio' : null;
}

type Observations = Parameters<typeof deskSignalsOf>[0];
const field = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>((v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), value);

/**
 * The name of the one product the contact saw, as its owner (Catalog) answered it; null when they saw several, or
 * none with a name. Never a name the agent wrote.
 */
export function seenProductName(observations: Observations): string | null {
  const names = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name !== 'string') return;
    const clean = name.replace(/\s+/g, ' ').trim();
    if (clean && clean.length <= 120) names.add(clean);
  };
  for (const o of observations) {
    if (o.outcome !== 'succeeded' || o.source.kind !== 'capability') continue;
    if (o.source.capabilityId === 'catalog.get_product_context') add(field(o.payload, 'facts', 'name'));
    if (o.source.capabilityId === 'catalog.get_products_context') {
      const products = field(o.payload, 'products');
      if (Array.isArray(products)) for (const p of products) add(field(p, 'facts', 'name'));
    }
  }
  return names.size === 1 ? [...names][0]! : null;
}

/** What stands for the product when the contact saw more than one. */
export const SEVERAL_PRODUCTS = 'lo que estuvimos viendo';

/**
 * (ADR-077, texts approved by the owner on 2026-12-02) The reference text: what is recorded while the source is
 * observed, the example the agent's frame carries, and the fallback when the agent's own message fails its check.
 * No price and no stock: both may have changed since the conversation. A warm contact is offered the quote; a cold
 * one only an open door. The opt-out line goes with it: without a quote, the contact never got it.
 */
export function interestFollowUpText(temperature: LeadTemperature, product: string | null): string {
  const what = product ?? SEVERAL_PRODUCTS;
  const ask = temperature === 'frio'
    ? `Hola, ¿te quedó alguna duda sobre ${what}? Lo que necesites saber, me escribes por aquí.`
    : `Hola, ¿seguiste viendo ${what}? Si quieres, te preparo la cotización con el despacho a tu comuna y te la dejo lista.`;
  return `${ask}\n${SALES_QUOTE_OPT_OUT_LINE}`;
}

/**
 * (ADR-077 Decision 3) The input the agent receives to write the follow-up itself: what the contact saw, the one
 * thing to ask, and what it must not say. With `example` (the default, as sampled in T3) the reference text goes as the
 * example (without the opt-out line, which the platform adds); without it (T4 option, R4_PROD_INTEREST_FOLLOWUP_FRAME
 * =own_words) the agent writes in its own words. The owner picks after seeing samples.
 */
export function interestFollowUpFrame(temperature: LeadTemperature, product: string | null, example = true): string {
  const ask = temperature === 'frio' ? 'pregúntale si le quedó alguna duda' : 'ofrécele prepararle la cotización con el despacho a su comuna';
  const frame = `[r4:seguimiento] El cliente vio ${product ?? 'varios productos'} y no volvió a escribir. Escríbele UN solo mensaje, corto y en el tono de la conversación: ${ask}. No menciones precios, stock, descuentos ni plazos, y no agregues nada más.`;
  return example ? `${frame} Ejemplo: «${interestFollowUpText(temperature, product).split('\n')[0]!}»` : frame;
}

export const FOLLOW_UP_MAX_CHARS = 320;
export type FollowUpMessageProblem = 'empty' | 'too_long' | 'several_messages' | 'price' | 'stock';
const MONEY = /\$\s?\d|\b\d{1,3}(?:[.\s]\d{3})+\b|\b\d{4,}\b|\b\d+\s?(?:mil|lucas|pesos|clp)\b|%|\bdescuento|\boferta|\bgratis\b/i;
// «te queda» is about a size that fits, not about units left.
const STOCK = /\ben stock\b|(?<!\bte )\bquedan?\b|\bunidades\b|\bdisponible[s]?\b|\bagotad/i;

/**
 * (ADR-077 Decision 3, «la salida del modelo no es confiable») Why a follow-up the agent wrote must not go out as it
 * is, or null. Fixed rules: one short message, no amount or discount, no stock promise. A message with a problem is
 * replaced by the reference text, never repaired.
 */
export function followUpMessageProblem(text: string): FollowUpMessageProblem | null {
  const t = text.trim();
  if (!t) return 'empty';
  if (t.length > FOLLOW_UP_MAX_CHARS) return 'too_long';
  if (/\n\s*\n/.test(t)) return 'several_messages';
  if (MONEY.test(t)) return 'price';
  return STOCK.test(t) ? 'stock' : null;
}

/** (ADR-077 T4) What goes out of a reply the agent wrote: the reply and the platform's opt-out line, or null (the reference text goes). */
export function acceptFollowUpReply(reply: string): string | null {
  return followUpMessageProblem(reply) ? null : `${reply.trim()}\n${SALES_QUOTE_OPT_OUT_LINE}`;
}

export const interestFollowUpSourceRef = (taskId: string) => `sales.interest-followup:${taskId.toLowerCase()}`;

/**
 * (ADR-077 T4, the open point «cómo se deja fuera una conversación de postventa») Reads that, recorded in a
 * conversation, put it about an order already placed or being paid: the contact's purchase history, the identity
 * verification that opens it, a purchase started or its status. Recorded facts, never the agent's label (ADR-062 O1).
 */
export const AFTER_SALES_CAPABILITIES: readonly string[] = Object.freeze([
  'customer.get_purchase_history', 'identity.start_verification', 'identity.verify', 'identity.verification_status',
  'checkout.start_purchase', 'checkout.request_payment_link', 'checkout.purchase_status',
]);

/** What the source reads per conversation task without a quote. */
export interface InterestFollowUpRow {
  readonly now: Date;
  readonly taskId: string;
  readonly channel: string;
  readonly conversationKey: string;
  readonly bindingOpen: boolean;
  /** The contact's last message in this case, and in any case of the same contact. */
  readonly lastInboundAt: Date | null;
  readonly contactLastInboundAt: Date | null;
  /** The case waits for the contact with nothing in flight (as in the quote follow-up). */
  readonly idleWaiting: boolean;
  readonly observations: Observations;
  /** (T4) A person was ever in the case: the agent consulted the team or handed off, or a person wrote from the desk. */
  readonly personInvolved?: boolean;
  /** (T4) The agent's turn for this follow-up is already open (ContactSweep resolves it). */
  readonly turnOpen?: boolean;
}

/**
 * (ADR-077 T4) Left out of the follow-up that sends, failing closed: a person was in the case (the follow-up is that
 * person's, and an after-sales case goes to a person: ADR-078 D5), or a read of an order already placed or being paid
 * (AFTER_SALES_CAPABILITIES), whatever its outcome.
 */
export function afterSalesOrPerson(row: Pick<InterestFollowUpRow, 'personInvolved' | 'observations'>): boolean {
  return row.personInvolved === true || row.observations.some((o) => AFTER_SALES_CAPABILITIES.includes(o.source.capabilityId ?? ''));
}

/** (T4) How the source is composed to send: whether the agent's frame carries the reference text as its example. */
export interface InterestFollowUpSend {
  readonly example: boolean;
}

/**
 * The follow-ups due now, from the rows (pure). One per conversation, in the window of the quote's first step (from
 * 18 h after the contact's last message, never past 23 h 30). None when the conversation has a quote (the quote's
 * sequence owns it), when the contact wrote again, or when no product was seen. Opt-out, a person on the case,
 * frequency and hours are the gate's. With `send` (T4): none either for `afterSalesOrPerson`; the agent writes it
 * (`agent`), and a conversation whose turn is open stays a candidate until ContactSweep records its decision.
 */
export function planInterestFollowUps(rows: readonly InterestFollowUpRow[], send?: InterestFollowUpSend): ContactCandidate[] {
  const out: ContactCandidate[] = [];
  for (const r of rows) {
    const last = r.lastInboundAt?.getTime();
    if (last === undefined) continue;
    const open = send !== undefined && r.turnOpen === true;
    if (!open) {
      if ((r.contactLastInboundAt?.getTime() ?? last) > last) continue;
      const now = r.now.getTime();
      if (!r.bindingOpen || !r.idleWaiting || now < last + FOLLOW_UP_1_FROM_MS || now >= last + 24 * 3_600_000) continue;
      if (send && afterSalesOrPerson(r)) continue;
    }
    const signals = deskSignalsOf(r.observations, 'conversacion');
    if (signals.includes('cotizacion')) continue;
    const temperature = leadTemperature(signals);
    if (!temperature) continue;
    const ref = interestFollowUpSourceRef(r.taskId);
    const product = seenProductName(r.observations);
    out.push({
      sourceRef: ref, purpose: 'seguimiento', channel: r.channel, conversationKey: r.conversationKey, taskId: r.taskId, lastInboundAt: r.lastInboundAt!,
      deadline: new Date(last + FOLLOW_UP_1_UNTIL_MS), text: interestFollowUpText(temperature, product), template: null, noticeKey: ref,
      ...(send ? { agent: { frame: interestFollowUpFrame(temperature, product, send.example), accept: acceptFollowUpReply } } : {}),
    });
  }
  return out;
}

/**
 * (owner 2026-12-03: «hay que cubrir todos los canales») What every Sales gateway composes while T4 is off: the
 * follow-up without a quote of its own channel, observed only. On a channel that cannot be written to (the website
 * chat) the record says how many follow-ups would be due; delivering them there is another decision.
 */
export const salesObservedContact = (pool: pg.Pool, channel: string) => ({ rules: SALES_CONTACT_RULES, sources: [salesInterestFollowUpSource(pool, channel)] });

/** The reads `deskSignalsOf`, `seenProductName` and `afterSalesOrPerson` look at. */
const SIGNAL_CAPABILITIES = ['quote.preview', 'quote.create', 'sales.workspace.update', 'catalog.build_step', 'shipping.quote', 'catalog.get_product_context', 'catalog.get_products_context', ...AFTER_SALES_CAPABILITIES];

/**
 * (ADR-077 T3) Conversations of the channel whose contact last wrote 18 to 24 hours ago, with no quote issued and no
 * decision yet, on the temporal clock (`r4_now()`), with the observations their temperature is computed from. (T4,
 * `send`) Also those whose follow-up turn is open and undecided, whatever the time.
 */
export function salesInterestFollowUpSource(pool: pg.Pool, channel: string, send?: InterestFollowUpSend): ContactSource {
  return {
    async due(limit) {
      const r = await pool.query<{
        now: Date; task_id: string; channel: string; conversation_key: string; binding_open: boolean; last_inbound_at: Date | null; contact_last_inbound_at: Date | null;
        idle_waiting: boolean; person_involved: boolean; turn_open: boolean; observations: { kind: string; capabilityId: string; outcome: string; payload: unknown }[];
      }>(
        // ponytail: the whole payload of each read travels (a few conversations per sweep, in a six-hour window); select the fields in SQL if it ever weighs.
        `select r4_now() as now, t.task_id, b.channel, b.conversation_key, b.status = 'open' as binding_open, b.last_inbound_at,
                (select max(b2.last_inbound_at) from channel_conversation_bindings b2 where b2.channel = b.channel and b2.conversation_key = b.conversation_key) as contact_last_inbound_at,
                (t.status = 'waiting'
                  and exists (select 1 from task_waits w where w.task_id = t.task_id and w.status = 'waiting' and w.kind = 'WAIT_FOR_INPUT')
                  and not exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.status in ('pending', 'dispatching', 'unknown'))
                  and not exists (select 1 from human_requests h where h.task_id = t.task_id and h.status in ('requested', 'active'))
                  and not exists (select 1 from action_executions e where e.task_id = t.task_id and e.status not in ('succeeded', 'rejected', 'failed'))) as idle_waiting,
                (exists (select 1 from human_requests h where h.task_id = t.task_id and h.kind in ('consultation', 'handoff'))
                  or exists (select 1 from outbound_messages o where o.task_id = t.task_id and o.origin = 'operator')) as person_involved,
                exists (select 1 from task_inputs ti where ti.task_id = t.task_id and ti.source_ref = $4 and ti.external_key = 'sales.interest-followup:' || t.task_id::text) as turn_open,
                coalesce((select jsonb_agg(jsonb_build_object('kind', o.source_kind, 'capabilityId', o.capability_id, 'outcome', o.outcome, 'payload', o.payload) order by o.observed_at, o.observation_id)
                            from observations o where o.task_id = t.task_id and o.capability_id = any($2)), '[]'::jsonb) as observations
           from channel_conversation_bindings b
           join agent_tasks t on t.task_id = b.task_id
          where b.channel = $1 and b.autonomy = 'autonomous' and b.status = 'open'
            and ((b.last_inbound_at <= r4_now() - interval '18 hours' and b.last_inbound_at > r4_now() - interval '24 hours')
                 or exists (select 1 from task_inputs ti where ti.task_id = t.task_id and ti.source_ref = $4 and ti.external_key = 'sales.interest-followup:' || t.task_id::text))
            and not exists (select 1 from sales.quote_v2_issued i where i.task_id = t.task_id)
            and not exists (select 1 from contact_decisions d where d.source_ref = 'sales.interest-followup:' || t.task_id::text)
          order by b.last_inbound_at
          limit $3`,
        [channel, SIGNAL_CAPABILITIES, limit, CONTACT_TURN_INPUT_SOURCE],
      );
      const now = r.rows[0]?.now ?? (await pool.query<{ now: Date }>('select r4_now() as now')).rows[0]!.now;
      const rows: InterestFollowUpRow[] = r.rows.map((x) => ({
        now: x.now, taskId: x.task_id, channel: x.channel, conversationKey: x.conversation_key, bindingOpen: x.binding_open,
        lastInboundAt: x.last_inbound_at, contactLastInboundAt: x.contact_last_inbound_at, idleWaiting: x.idle_waiting, personInvolved: x.person_involved, turnOpen: x.turn_open,
        observations: x.observations.map((o) => ({ source: { kind: o.kind, capabilityId: o.capabilityId }, outcome: o.outcome, payload: o.payload })) as unknown as Observations,
      }));
      return { now, candidates: planInterestFollowUps(rows, send) };
    },
  };
}

/** (ADR-077 T4) The flag: `active` makes the follow-up without a quote one of the pack's contact sources; anything else keeps T3. */
export const INTEREST_FOLLOW_UP_ENV = ['R4_PROD_INTEREST_FOLLOWUP_MODE', 'R4_PROD_INTEREST_FOLLOWUP_FRAME'] as const;

/**
 * R4_PROD_INTEREST_FOLLOWUP_MODE: unset, empty, `off` or `observe` = T3 (observed only, nothing new); `active` = T4.
 * R4_PROD_INTEREST_FOLLOWUP_FRAME: unset or `example` = the frame carries the reference text as its example;
 * `own_words` = without it. Anything else refuses to start.
 */
export function loadInterestFollowUp(env: Readonly<Record<string, string | undefined>>): InterestFollowUpSend | null {
  const mode = (env.R4_PROD_INTEREST_FOLLOWUP_MODE ?? '').trim().toLowerCase();
  const frame = (env.R4_PROD_INTEREST_FOLLOWUP_FRAME ?? '').trim().toLowerCase();
  if (!['', 'off', 'observe', 'active'].includes(mode)) throw new Error('R4_PROD_INTEREST_FOLLOWUP_MODE must be off, observe or active');
  if (!['', 'example', 'own_words'].includes(frame)) throw new Error('R4_PROD_INTEREST_FOLLOWUP_FRAME must be example or own_words');
  return mode === 'active' ? { example: frame !== 'own_words' } : null;
}
