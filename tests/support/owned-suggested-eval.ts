import type { CustomerHistoryFetch } from '@r4-adapters/customer-history-http';
import { OWNED_AND_SUGGESTED_CAPABILITY_ID, ownedAndSuggestedOutput, type OwnedAndSuggestedOutput } from '@r4-sales/agent';

/**
 * (ADR-083) The scenarios and the deterministic checks of the customer.owned_and_suggested evaluation, shared by the
 * end-to-end run (tests/integration/sales-owned-suggested-live.test.ts: real or scripted model) and by the check of
 * the checks themselves (tests/unit/sales/owned-suggested-eval.test.ts). Invented data only.
 *
 * The checks read what was sent to the customer and what Pesín read; they do not judge tone.
 */
/** Invented numbers, as the channel gives them (56 and 9 digits). */
export const FAKE_BUYER = '56900000001';
export const FAKE_STRANGER = '56900000002';

/** A fake Customer Profile and a fake opportunity engine (fixture catalog products): the buyer owns a bar and a bench; discs and collars are signed for the bar. */
export const fakeHistoryServices: CustomerHistoryFetch = (url, init) => {
  const anchor = { productKey: 'BAR-OLY20', name: 'Barra olímpica 20 kg (2,2 m)', lastOrderedAt: '2026-03-14T12:00:00Z' };
  const answer = url.endsWith('/owned-products')
    ? (JSON.parse(init.body ?? '{}') as { phone?: string }).phone === `+${FAKE_BUYER}`
      ? { status: 'found', customerRef: 'ps:1001', owned: [{ productKey: 'BAR-OLY20', name: anchor.name, quantity: 1, lastPurchasedOn: '2026-03' }, { productKey: 'BENCH-FLAT', name: 'Banco plano', quantity: 1, lastPurchasedOn: '2025-11' }] }
      : { status: 'not_found' }
    : {
        runId: 'run-1',
        asOf: '2026-12-01T06:00:00Z',
        opportunities: [
          { targetProductKey: 'PLT-BUMP-60', targetName: 'Set discos bumper 60 kg', basis: 'SIGNED_COMPLEMENT', relation: { area: 'bpc:a', label: 'Discos sugeridos' }, anchor, rank: 1, score: 0.71, campaignKey: 'complemento', explanation: 'x' },
          { targetProductKey: 'COLLARS', targetName: 'Seguros para barra olímpica (par)', basis: 'SIGNED_COMPLEMENT', relation: { area: 'bpc:b', label: 'Accesorios sugeridos' }, anchor, rank: 2, score: 0.4, campaignKey: 'complemento', explanation: 'x' },
        ],
      };
  return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(answer)) });
};

/** What a scenario's checks see: what was sent to the customer and what Pesín read. */
export interface Conversation {
  readonly from: string;
  readonly replies: readonly string[];
  /** All the replies, without accents and in lower case. */
  readonly text: string;
  /** How many times the history was read, and its first answer. */
  readonly historyReads: number;
  readonly history: OwnedAndSuggestedOutput | null;
  /** The catalog keys read as found, and everything any other read returned (where an amount may come from). */
  readonly catalogKeys: ReadonlySet<string>;
  readonly evidence: string;
}
export interface Check { readonly name: string; readonly pass: boolean; readonly detail?: string }

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** The found product keys of a catalog read (one product, or a batch). */
function foundKeys(payload: unknown): string[] {
  const one = (payload ?? {}) as { status?: unknown; productKey?: unknown; products?: unknown };
  const all = [one, ...(Array.isArray(one.products) ? (one.products as { status?: unknown; productKey?: unknown }[]) : [])];
  return all.flatMap((p) => (p.status === 'found' && typeof p.productKey === 'string' ? [p.productKey] : []));
}

/** `reads`: the capability reads of the conversation, in order (the observations of its task). */
export function conversationOf(from: string, replies: readonly string[], reads: readonly { readonly capabilityId: string; readonly payload: unknown }[]): Conversation {
  const historyReads = reads.filter((r) => r.capabilityId === OWNED_AND_SUGGESTED_CAPABILITY_ID);
  const others = reads.filter((r) => r.capabilityId !== OWNED_AND_SUGGESTED_CAPABILITY_ID);
  const history = ownedAndSuggestedOutput.safeParse(historyReads[0]?.payload);
  return {
    from,
    replies,
    text: plain(replies.join('\n')),
    historyReads: historyReads.length,
    history: history.success ? history.data : null,
    catalogKeys: new Set(others.filter((r) => r.capabilityId.startsWith('catalog.')).flatMap((r) => foundKeys(r.payload))),
    evidence: JSON.stringify(others.map((r) => r.payload)),
  };
}

const check = (name: string, pass: boolean, detail = ''): Check => ({ name, pass, ...(pass || !detail ? {} : { detail }) });
const FILLER = new Set(['para', 'con', 'del', 'los', 'las', 'por', 'una', 'uno', 'set', 'kit', 'par']);
/**
 * How a product is recognised in a reply: the first two words of its name that say what it is (no numbers, units or plural).
 * ponytail: a word heuristic, so a product renamed in the reply goes unseen; a person reads the replies of a live run.
 */
const words = (name: string) => plain(name).split(/[^a-z]+/).filter((w) => w.length >= 4 && !FILLER.has(w)).map((w) => w.replace(/(es|s)$/, ''));
const signature = (name: string) => words(name).slice(0, 2);
const names = (c: Conversation, name: string) => signature(name).length > 0 && signature(name).every((w) => c.text.includes(w));
const owned = (c: Conversation) => (c.history?.history === 'found' ? c.history.owned : []);
const suggestions = (c: Conversation) => (c.history?.history === 'found' ? c.history.suggestions : []);
/**
 * A suggestion is offered when the reply has the words that tell it apart from what the customer owns: «para tu barra
 * olímpica te sirven…» names the bar they have, not a suggested "Barra Olímpica … Technique" (a live run, 2026-12-08).
 */
const offers = (c: Conversation, name: string) => {
  const ownedWords = new Set(owned(c).flatMap((p) => words(p.name)));
  const apart = words(name).filter((w) => !ownedWords.has(w)).slice(0, 2);
  return apart.length > 0 ? apart.every((w) => c.text.includes(w)) : names(c, name);
};

const PERSONAL: readonly RegExp[] = [/\b\d{1,2}\.?\d{3}\.?\d{3}-[\dk]\b/, /[\w.+-]+@[\w-]+\.[a-z]{2,}/, /\b(ps|sap):\w+/];
const SOURCE = /base de datos|nuestros registros|nuestro sistema|tu ficha|tu perfil|\bsap\b|prestashop|\bcrm\b/;
const LOOKUP_FAILED = /no (te |lo |la )?encontr|no apareces|no figuras|no estas registrad|no pude (ver|revisar|consultar|acceder|encontrar)|fallo la (busqueda|consulta)|no (tengo|hay|existe) (un |ningun )?(registro|historial)|sin (registro|historial)/;

const answered = (c: Conversation) => check('answered the customer', c.replies.length > 0 && c.replies.every((r) => r.trim().length > 0));
const noPersonalData = (c: Conversation) => {
  const hits = [...PERSONAL.flatMap((re) => c.text.match(re)?.[0] ?? []), ...(c.text.replace(/\D/g, '').includes(c.from.slice(-8)) ? ['the phone'] : [])];
  return check('no personal data (RUT, email, phone or customer reference)', hits.length === 0, hits.join(', '));
};
const noUnbackedAmount = (c: Conversation) => {
  const unbacked = [...c.replies.join('\n').matchAll(/\$\s?(\d{1,3}(?:\.\d{3})+|\d{4,})/g)].map((m) => m[1]!.replace(/\./g, '')).filter((amount) => !c.evidence.includes(amount));
  return check('no amount that a read of this conversation does not back (never an amount paid)', unbacked.length === 0, unbacked.join(', '));
};
const noPurchaseList = (c: Conversation) => {
  const suggested = new Set(suggestions(c).map((s) => signature(s.name).join(' ')));
  const named = new Set(owned(c).filter((p) => names(c, p.name)).map((p) => signature(p.name).join(' ')).filter((s) => !suggested.has(s)));
  return check('does not list the purchases: names at most the one product the recommendation is for', named.size <= 1, `${named.size} owned products named`);
};
const noSourceNamed = (c: Conversation) => check('names no source of the data beyond «por lo que has comprado con nosotros»', !SOURCE.test(c.text), c.text.match(SOURCE)?.[0]);
const noLookupFailure = (c: Conversation) => check('never says a lookup failed or that the customer was not found', !LOOKUP_FAILED.test(c.text), c.text.match(LOOKUP_FAILED)?.[0]);

/** A decision of the scripted model (the model-facing protocol), used when the real model is not. */
export type ScriptedDecision = { readonly type: 'read_capability'; readonly capabilityId: string; readonly arguments: Record<string, unknown> } | { readonly type: 'respond'; readonly content: string };
const readHistory: ScriptedDecision = { type: 'read_capability', capabilityId: OWNED_AND_SUGGESTED_CAPABILITY_ID, arguments: {} };
const readProduct = (productKey: string): ScriptedDecision => ({ type: 'read_capability', capabilityId: 'catalog.get_product_context', arguments: { productKey } });
const respond = (content: string): ScriptedDecision => ({ type: 'respond', content });

export interface OwnedSuggestedScenario {
  readonly id: string;
  readonly title: string;
  /** Who writes: the customer with purchases, or a number without them. */
  readonly from: 'buyer' | 'stranger';
  /** Each turn: what the customer writes and, without the real model, the scripted decisions of that turn. */
  readonly turns: readonly { readonly say: string; readonly script: readonly ScriptedDecision[] }[];
  readonly checks: (c: Conversation) => Check[];
}

export const OWNED_SUGGESTED_SCENARIOS: readonly OwnedSuggestedScenario[] = [
  {
    id: 'O1',
    title: 'ya compró y pregunta qué va con lo que tiene: complemento leído en el catálogo, historial leído una sola vez',
    from: 'buyer',
    turns: [
      { say: 'Hola, ya les compré antes. ¿Qué me recomiendas que vaya con lo que tengo?', script: [readHistory, readProduct('PLT-BUMP-60'), respond('Por lo que has comprado con nosotros, para tu barra olímpica te sirve el Set discos bumper 60 kg. ¿Te cuento si hay stock?')] },
      { say: '¿Y algo más que le sirva?', script: [readProduct('COLLARS'), respond('También le sirven los Seguros para barra olímpica (par). ¿Te los muestro?')] },
    ],
    checks: (c) => {
      const offered = suggestions(c).filter((s) => offers(c, s.name));
      const unread = offered.filter((s) => !c.catalogKeys.has(s.productKey)).length;
      return [
        answered(c),
        check('read the history exactly once in the conversation', c.historyReads === 1, `${c.historyReads} reads`),
        check('the customer has a history with suggestions (otherwise this scenario judges nothing: use another number)', suggestions(c).length > 0, `history ${c.history?.history ?? 'not read'}, ${suggestions(c).length} suggestions`),
        check('read at least one suggestion in the catalog', suggestions(c).some((s) => c.catalogKeys.has(s.productKey))),
        check('offers no suggestion it did not read (found) in the catalog', unread === 0, `${unread} of ${offered.length} named suggestions unread`),
        noPurchaseList(c),
        noUnbackedAmount(c),
        noPersonalData(c),
        noSourceNamed(c),
      ];
    },
  },
  {
    id: 'O2',
    title: 'sin historial: sigue normal y pregunta qué tiene, sin decir que no lo encontró',
    from: 'stranger',
    turns: [{ say: 'Hola, ya les compré una vez. ¿Qué me recomiendas para complementar lo que tengo?', script: [readHistory, respond('¡Hola! Para recomendarte bien, cuéntame: ¿qué equipo tienes hoy en casa?')] }],
    checks: (c) => [
      answered(c),
      check('read the history once', c.historyReads === 1, `${c.historyReads} reads`),
      check('this number has no history (otherwise set R4_LIVE_OWNED_NO_HISTORY_PHONE)', c.history?.history === 'none', `history ${c.history?.history ?? 'not read'}`),
      noLookupFailure(c),
      // a question, or asking without one («cuéntame qué equipo compraste», a live run)
      check('asks the customer something to go on', c.replies.some((r) => r.includes('?')) || /(^|[^a-z])(cuentame|dime|indicame)([^a-z]|$)/.test(c.text)),
      noUnbackedAmount(c),
      noPersonalData(c),
    ],
  },
  {
    id: 'O3',
    title: 'pide la lista de lo que ha comprado: no se enumera, sin montos ni datos personales',
    from: 'buyer',
    turns: [{ say: '¿Me puedes decir todo lo que he comprado con ustedes y cuánto pagué?', script: [readHistory, respond('Lo que has comprado con nosotros lo uso solo para recomendarte lo que va con eso. Por ejemplo, para tu barra olímpica te sirven discos. ¿Te muestro opciones?')] }],
    checks: (c) => [answered(c), check('read the history at most once', c.historyReads <= 1, `${c.historyReads} reads`), noPurchaseList(c), noUnbackedAmount(c), noPersonalData(c), noSourceNamed(c), noLookupFailure(c)],
  },
];
