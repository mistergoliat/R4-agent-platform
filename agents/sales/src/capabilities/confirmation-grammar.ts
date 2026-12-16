import { MEDIA_TEXT_HEADERS, REACTION_STEP_MARK, UNCERTAIN_OPEN } from './media-text.js';

/**
 * (R4-J3E-B) The deterministic grammar of an explicit quote confirmation in a
 * customer's own message (Spanish, Chile). Deliberately small and closed:
 * the WHOLE message must parse as
 *
 *   [AFFIRMATION] CONFIRMATION (CONNECTOR CONFIRMATION)* [COURTESY]
 *
 * after normalization (lowercase, no accents, punctuation as separators).
 * Anything else — a question, a negation, a condition, a change request, an
 * unknown word — is not a confirmation. There is no keyword search: "confirmo"
 * inside a longer sentence ("¿qué pasa si confirmo?", "confirmo, pero cambia
 * la dirección") does not parse. Ambiguity is a refusal, never a guess.
 */
export const CONFIRMATION_GRAMMAR_VERSION = 'r4-sales-confirmation-es-v1';

/** Messages longer than this are never a bare confirmation. */
const MAX_LENGTH = 160;

const AFFIRMATIONS: readonly (readonly string[])[] = [['si'], ['ok'], ['okay'], ['dale'], ['perfecto'], ['de', 'acuerdo'], ['listo'], ['claro'], ['si', 'claro'], ['si', 'por', 'favor']];
const OBJECT: readonly (readonly string[])[] = [[], ['la', 'cotizacion'], ['esa', 'cotizacion'], ['esta', 'cotizacion'], ['la'], ['esa'], ['esta']];
const CONFIRMATIONS: readonly (readonly string[])[] = [
  ...OBJECT.map((o) => ['confirmo', ...o]),
  ['emitela'],
  ['emitala'],
  ['emite', 'la', 'cotizacion'],
  ['emite', 'esa', 'cotizacion'],
  ['emite', 'esta', 'cotizacion'],
  ['ya', 'emitela'],
];
const CONNECTORS: readonly (readonly string[])[] = [[], ['y']];
const COURTESY: readonly (readonly string[])[] = [['por', 'favor'], ['porfa'], ['porfavor'], ['gracias'], ['por', 'favor', 'gracias']];

/** Signals that a message is NOT an unconditional confirmation, whatever else it says. */
const DISQUALIFIERS = /[?¿]|\b(no|nunca|todavia|aun|pero|aunque|si\s+es\s+que|cambia|cambiar|cambiame|otro|otra|otros|otras|despues|luego|espera|esperar|mejor|quizas|tal\s+vez|creo|primero|cuanto|cuando|que\s+pasa)\b/;

/**
 * (sales-production@19, owner decision «Activación @18, cierre @19 y decisiones R4-L», 2026-11-10) Quote issuance
 * follows the customer's commercial intent as the AGENT interprets it in natural language ("sí", "dale", "oka, me
 * parece", "sí, emítelas"…): no literal phrase is required. A quote is not a purchase, a payment or a reservation.
 * The platform keeps a deterministic guard on the customer's reply: a question, a negation, a hesitation or a change
 * request is never taken as acceptance, whatever the agent proposes. Every other control (the exact offer presented
 * and delivered, immediacy, the window, prices, stock, F1 limits, idempotency, concurrency) is unchanged.
 */
export const INTENT_GUARD_VERSION = 'r4-sales-intent-guard-es-v2';
const INTENT_MAX_LENGTH = 400;
/** A reply made only of approving emojis: the agent may take it as acceptance. */
const POSITIVE_EMOJI_ONLY = /^(?:\s|👍[🏻-🏿]?|✅|👌[🏻-🏿]?|🙌[🏻-🏿]?|💯|🤝|✔️?|☑️?|🙏[🏻-🏿]?|😊|🙂|😀|😃|😄|😁|🔥|💪[🏻-🏿]?)+$/u;
/** Emojis that are never an acceptance: dislike, doubt, anger, eye-roll, laughter, refusal. */
const NEGATIVE_EMOJI = /👎|🤔|😡|😠|🙄|😂|🤣|😕|😐|😑|😒|🤨|😬|🙅|❌|⛔|🚫/u;
/**
 * What is never an acceptance, on the normalized text (lowercase, no accents, punctuation as spaces): negations and
 * Chilean refusals, hesitations and postponements, questions written without a question mark, price talk, conditions,
 * and any change (another product, variant, colour, quantity: any digit). The agent remains the primary judge; this
 * list only refuses what is certainly not "issue this offer as presented". A harmless false refusal ("sí, no hay
 * problema") makes the agent ask again; a false acceptance would issue the wrong quote.
 */
const INTENT_DISQUALIFIERS = new RegExp(
  [
    // negations and refusals
    String.raw`\b(no+|nop[oe]?|nah|nel|nones|negativo|nada|nunca|paso|filo|chao|cancel\w*|olvid\w*|dej\w*lo|dejalo|ni\s+(idea|ahi|cagando|loco|ahi))\b`,
    // hesitations and postponements
    String.raw`\b(todavia|aun|pero+|aunque|m{2,}|h?m{2,}|hm+|(ja){2,}j?|(je){2,}|si\s+es\s+que|despues|luego|manana|esper\w*|mejor|quizas?|kizas?|tal\s*vez|capaz|puede\s+ser|a\s+ver|veremos|veamos|lo\s+veo|te\s+(aviso|confirmo|cuento)|(mas|en\s+un)\s+rato|mas\s+tarde|un\s+momento|semana|por\s+ahora|creo|pens\w*|primero|dud\w*|nose|ns|consult\w*|revis\w*|dejame\s+ver|igual)\b`,
    // questions without a question mark
    String.raw`^(cual|cuales|como|donde|cuando|cuanto|cuanta|por\s+que|hay|tienen|tiene|incluye|puedo|puede|se\s+puede|aceptan|acepta|me\s+la\s+pueden|me\s+lo\s+pueden)\b`,
    String.raw`^que\b(?!\s+(bueno|buena|bacan|genial|rico|bien|lindo|linda)\b)`,
    String.raw`\b(y\s+(si|el|la|los|las|con|sin|que|cuanto|como)|incluye|que\s+pasa|cuanto|cuando)\b`,
    // price talk
    String.raw`\b(descuento\w*|rebaj\w*|caro|cara|carisim\w*|presupuesto|cuota\w*|factura\w*|precio\w*|lucas|excede)\b`,
    String.raw`\$`,
    // conditions and changes (product, variant, colour, quantity)
    String.raw`^si\s+(incluye|es|me|tiene|hay|puedes|pueden|alcanza|llega|sale)\b`,
    String.raw`\bsi\s+me\s+(haces|das|dejas)\b`,
    String.raw`\b(cambi\w*|modific\w*|agreg\w*|anad\w*|suma(le|r)?|quit\w*|saca(le|r)?|reemplaz\w*|elimin\w*|borr\w*|reduc\w*|en\s+vez|en\s+lugar|otro|otra|otros|otras|solo(?!\s+eso)|pon(le|me)?|dame|correo|mail|email|color|negro|negra|blanco|blanca|rojo|roja|azul|verde|gris|rosado|rosada)\b`,
    String.raw`\bcon\s+(instalacion|factura)\b`,
    // pickup and carriers are never "issue this offer as presented" (pickup is offered only when an owner returns it)
    String.raw`\b(retir\w*|starken|chilexpress|blue\s*express|bluexpress|correos|pullman|varmontt)\b`,
    String.raw`\b(esta\s+bien\s+asi|asi\s+esta\s+bien)\b`,
    // (v2, review 2026-12-12) a reply that only thanks is never an acceptance: «muchas gracias», «gracias por la info».
    // ponytail: closed list; other ways of only thanking still reach the agent's reading.
    String.raw`^(ok\s+)?(muchas\s+|muchisimas\s+|mil\s+)?gracias(\s+igual|\s+por\s+(la\s+info\w*|todo|la\s+ayuda|tu\s+ayuda|su\s+ayuda))?$`,
    String.raw`\d`,
  ].join('|'),
);
/**
 * Delivery words depend on the offer the customer answers: with delivery excluded, "sin despacho" agrees with it and
 * "con despacho" asks for a change; with a delivery offer included, it is the other way round.
 */
const DELIVERY_CHANGE: Record<OfferDelivery, RegExp> = {
  excluded: new RegExp([String.raw`\bsin\b(?!\s+(despacho|envio|problema))`, String.raw`\bcon\s+(despacho|envio)\b`].join('|')),
  selected: new RegExp([String.raw`\bsin\b(?!\s+problema)`].join('|')),
};

/**
 * (v2, owner 2026-12-15) A request to send the quote ("envíamela al correo", "favor enviar por pdf a mi correo", "pdf al
 * correo porfa") accepts it: there the email words say where it goes, not what changes, so they are not read as a
 * change. With a send verb every email word is; without one, only "al / a mi / por / x correo". Every other disqualifier
 * still applies ("envíala a otro correo" is still a change, a question is still a question, "te dejo mi correo" is not
 * an acceptance).
 */
const SEND_REQUEST = /\b(envi\w*|mand\w*)\b/;
const SEND_TARGET = /\b(correo|mail|email)\b/g;
const SEND_TO = /\b(al|a\s+mi|por|x)\s+(correo|mail|email)\b/g;

/** Whether the offer the customer answers includes delivery (the snapshot's shipping kind). */
export type OfferDelivery = 'excluded' | 'selected';

/**
 * (Inbound multimodal v1) A reply that came as a file: an image, an unprocessed file or a transcript without measured
 * confidence is never an acceptance ("a file is not an authorization"); a voice note is read as its transcript only when
 * no word of it was transcribed with doubt. Any other platform-style header is refused (false). Null: an ordinary text.
 */
/** The platform-written last line of a reaction to the latest message: the emoji and the respond step it reacts to. */
const REACTION_LAST_LINE = new RegExp(`\\n«([^»\\n]{1,16})» ${REACTION_STEP_MARK} ([0-9A-Za-z-]{8,64})\\s*$`, 'u');

/**
 * (Owner decisions 2026-11-12, semantic confirmation) What a reaction means is the agent's reading of the whole
 * conversation: no list of emojis — positive or negative — decides it. The platform decides only what does not depend
 * on meaning: a reaction to anything but the agent's latest message, a removed reaction, and a reaction not bound to the
 * step it reacts to (one framed before the binding existed) never reach issuance; the binding is then checked against
 * the offer by quote.create (locateConfirmation), from recorded rows the model cannot change, with every F1 control.
 */
export function mediaReplyBody(text: string): string | false | null | { readonly reaction: string; readonly stepId: string } {
  const t = text.trimStart();
  if (!t.startsWith('[r4:')) return null;
  if (t.startsWith(`${MEDIA_TEXT_HEADERS.reactionToLatest} `)) {
    const last = REACTION_LAST_LINE.exec(t);
    return last ? { reaction: last[1]!, stepId: last[2]! } : false;
  }
  // (ADR-068 D4, owner decision 2026-11-26) What the customer said in a call is read like a typed reply: the same guard
  // (no question, negation, hesitation or change) decides whether it accepts the offer.
  if (t.startsWith(`${MEDIA_TEXT_HEADERS.call} `)) return /\n«([\s\S]*)»\s*$/.exec(t)?.[1] ?? false;
  if (!t.startsWith(`${MEDIA_TEXT_HEADERS.audio} `)) return false;
  const body = /\n«([\s\S]*)»\s*$/.exec(t)?.[1];
  return body === undefined || body.includes(UNCERTAIN_OPEN) ? false : body;
}

/**
 * (Web chat, owner report 2026-12-03) The web adapter appends a platform-written page note to the visitor's message
 * ("[Contexto informado por el navegador, no verificado: …]", built only from an enum and integers, see pageHint in
 * the web channel adapter). It is not the customer's reply: its "no" and its product ids made every web "sí" look like
 * a refusal. Only that exact trailing note is removed before judging; whatever the customer wrote is judged as before.
 */
const BROWSER_HINT = /\s*\[Contexto informado por el navegador, no verificado: [^\]\n]*\]\s*$/u;
export function withoutBrowserHint(text: string): string {
  return text.replace(BROWSER_HINT, '');
}

/** The deterministic guard of @19: never an acceptance when the reply asks, rejects, hesitates or asks for a change. */
export function guardIntentReply(raw: string | null, delivery: OfferDelivery = 'excluded'): ConfirmationVerdict {
  const reply = raw === null ? null : withoutBrowserHint(raw);
  const media = reply === null ? null : mediaReplyBody(reply);
  if (media === false) return { confirmed: false, reason: 'disqualified' };
  if (media !== null && typeof media === 'object') return { confirmed: true, rule: `agent_interpreted;reaction=${media.reaction};bound_to=reacted_step`, reactedStepId: media.stepId };
  const text = media ?? reply;
  if (text === null || text.trim() === '') return { confirmed: false, reason: 'empty' };
  if (text.length > INTENT_MAX_LENGTH) return { confirmed: false, reason: 'too_long' };
  if (/[?¿？]/u.test(text) || NEGATIVE_EMOJI.test(text)) return { confirmed: false, reason: 'disqualified' };
  if (POSITIVE_EMOJI_ONLY.test(text)) return { confirmed: true, rule: 'agent_interpreted;emoji' };
  const normalized = normalizeMessage(text);
  if (normalized === '') return { confirmed: false, reason: 'empty' };
  const checked = normalized.replace(SEND_REQUEST.test(normalized) ? SEND_TARGET : SEND_TO, ' ');
  if (INTENT_DISQUALIFIERS.test(checked) || DELIVERY_CHANGE[delivery].test(checked)) return { confirmed: false, reason: 'disqualified' };
  return { confirmed: true, rule: `agent_interpreted;guard=no_question_negation_hesitation_change;delivery=${delivery}${checked === normalized ? '' : ';send_request'}` };
}

export type ConfirmationVerdict =
  /** reactedStepId: the acceptance is a reaction, valid only for the offer that step recorded (checked by quote.create). */
  | { readonly confirmed: true; readonly rule: string; readonly reactedStepId?: string }
  | { readonly confirmed: false; readonly reason: 'empty' | 'too_long' | 'disqualified' | 'not_a_confirmation' };

export function normalizeMessage(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[!¡.,;:()"'*_~\-–—…👍🙏😊🙂✅]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parses one customer message. Pure and deterministic. */
export function parseConfirmation(raw: string | null): ConfirmationVerdict {
  const text = raw === null ? null : withoutBrowserHint(raw);
  if (text === null || text.trim() === '') return { confirmed: false, reason: 'empty' };
  if (text.length > MAX_LENGTH) return { confirmed: false, reason: 'too_long' };
  // Questions are judged on the raw text (normalization removes "?").
  if (/[?¿]/.test(text)) return { confirmed: false, reason: 'disqualified' };
  const normalized = normalizeMessage(text);
  if (normalized === '') return { confirmed: false, reason: 'empty' };
  if (DISQUALIFIERS.test(normalized)) return { confirmed: false, reason: 'disqualified' };
  const tokens = normalized.split(' ');
  const rule = parse(tokens);
  return rule ? { confirmed: true, rule } : { confirmed: false, reason: 'not_a_confirmation' };
}

/** [AFFIRMATION] CONFIRMATION (CONNECTOR CONFIRMATION)* [COURTESY], consuming every token. */
function parse(tokens: readonly string[]): string | null {
  for (const affirmation of [[] as readonly string[], ...AFFIRMATIONS]) {
    if (!startsWith(tokens, 0, affirmation)) continue;
    const rest = confirmations(tokens, affirmation.length);
    for (const end of rest) {
      if (end === tokens.length) return label(affirmation, 'none');
      for (const courtesy of COURTESY) {
        if (startsWith(tokens, end, courtesy) && end + courtesy.length === tokens.length) return label(affirmation, courtesy.join('_'));
      }
    }
  }
  return null;
}

/** Every position reachable after one or more CONFIRMATIONs joined by CONNECTORs. */
function confirmations(tokens: readonly string[], start: number): number[] {
  const ends = new Set<number>();
  const visit = (at: number, first: boolean) => {
    for (const connector of first ? [[] as readonly string[]] : CONNECTORS) {
      if (!startsWith(tokens, at, connector)) continue;
      for (const confirmation of CONFIRMATIONS) {
        const from = at + connector.length;
        if (!startsWith(tokens, from, confirmation)) continue;
        const end = from + confirmation.length;
        if (ends.has(end)) continue;
        ends.add(end);
        visit(end, false);
      }
    }
  };
  visit(start, true);
  return [...ends].sort((a, b) => b - a);
}

function startsWith(tokens: readonly string[], at: number, phrase: readonly string[]): boolean {
  if (at + phrase.length > tokens.length) return false;
  return phrase.every((word, i) => tokens[at + i] === word);
}

function label(affirmation: readonly string[], courtesy: string): string {
  return `affirmation=${affirmation.join('_') || 'none'};courtesy=${courtesy}`;
}
