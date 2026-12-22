import { z } from 'zod';
import type { WebOutboundAdapter } from '@r4-adapters/web';
import { followUpMessageProblem } from './interest-follow-up.js';

/**
 * (ADR-086 part 4) One invitation per product for the store's chat button, written in advance by a model, checked by
 * fixed rules and kept as a signed Artifact. The edge serves them; a product without one keeps the module's own text.
 */
export const SALES_INVITATIONS_KIND = 'sales-invitations';
export const INVITATION_MIN = 10;
export const INVITATION_MAX = 90;
export const INVITATIONS_MAX = 3000;
/** The phone's button writes one line of this many characters; a longer invitation shows only on a computer. */
export const INVITATION_PHONE_MAX = 30;

const productKey = z.string().regex(/^P[1-9]\d{0,8}$/u);
export const invitationsSchema = z.strictObject({ schemaVersion: z.literal(1), items: z.record(productKey, z.string().refine((t) => t === t.trim() && invitationProblem(t) === null, 'not a usable invitation')) });
export type Invitations = z.infer<typeof invitationsSchema>;

/** Model output is untrusted: one short question, no amount, stock, discount, link or markup. */
export function invitationProblem(text: string): string | null {
  const t = text.trim();
  if (t.length < INVITATION_MIN) return 'too_short';
  if (t.length > INVITATION_MAX) return 'too_long';
  if (/[\p{Cc}<>[\]{}]|https?:|www\./iu.test(t)) return 'markup';
  if (!t.startsWith('¿') && !t.includes('¿')) return 'not_a_question';
  if (!t.endsWith('?')) return 'not_a_question';
  return followUpMessageProblem(t);
}

export interface InvitationProduct { readonly key: string; readonly name: string; readonly kind: string | null }

/** What the model is asked for one batch. Only public store data goes in. */
export function invitationsPrompt(products: readonly InvitationProduct[]): string {
  return [
    'Escribes invitaciones para el botón de chat de una tienda chilena de equipamiento de gimnasio. Para cada producto escribe UNA pregunta muy corta (máximo 5 palabras y 30 caracteres: así cabe en el teléfono) que alguien indeciso frente a ese producto se haría de verdad: talla, espacio, compatibilidad, para qué ejercicio sirve o cuál elegir.',
    'Reglas: español de Chile, trato de tú; termina en signo de pregunta; no repitas el nombre completo; no menciones precio, stock, descuentos, despacho ni plazos; no afirmes nada del producto; sin emojis.',
    'Ejemplos: «¿Qué talla te queda?», «¿Cabe en tu espacio?», «¿Qué peso te conviene?», «¿Sirve para tu rack?».',
    'Responde solo JSON: {"items":[{"key":"P1","text":"¿…?"}]}, con las mismas key.',
    JSON.stringify(products.map((p) => ({ key: p.key, nombre: p.name, tipo: p.kind }))),
  ].join('\n');
}

const answerSchema = z.object({ items: z.array(z.object({ key: productKey, text: z.string() })) });

/** The usable invitations of one answer, for the products asked only; the rest are counted by reason. */
export function readInvitations(answer: unknown, products: readonly InvitationProduct[]): { readonly items: Record<string, string>; readonly refused: Record<string, number> } {
  const asked = new Set(products.map((p) => p.key));
  const items: Record<string, string> = {};
  const refused: Record<string, number> = {};
  const parsed = answerSchema.safeParse(answer);
  if (!parsed.success) return { items, refused: { unreadable_answer: products.length } };
  for (const i of parsed.data.items) {
    const text = i.text.replace(/\s+/g, ' ').trim();
    const problem = !asked.has(i.key) || items[i.key] ? 'unknown_product' : invitationProblem(text);
    if (problem) refused[problem] = (refused[problem] ?? 0) + 1;
    else items[i.key] = text;
  }
  return { items, refused };
}

/** off; `signed`: what a person signed last; `latest`: the newest version, signed or not (QA only). */
export type ArtifactReadMode = 'off' | 'signed' | 'latest';
export function artifactReadMode(env: Readonly<Record<string, string | undefined>>, name: string): ArtifactReadMode {
  const v = (env[name] ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return 'off';
  if (v !== 'signed' && v !== 'latest') throw new Error(`${name} must be off, signed or latest`);
  return v;
}

export interface ArtifactReader {
  current(kind: string): Promise<{ readonly version: number; readonly content: unknown } | null>;
  versions(kind: string): Promise<readonly { readonly version: number }[]>;
  version(kind: string, version: number): Promise<{ readonly version: number; readonly content: unknown } | null>;
}
export async function readArtifact(artifacts: ArtifactReader, kind: string, mode: ArtifactReadMode): Promise<{ readonly version: number; readonly content: unknown } | null> {
  if (mode === 'off') return null;
  if (mode === 'signed') return artifacts.current(kind);
  const newest = (await artifacts.versions(kind))[0];
  return newest ? artifacts.version(kind, newest.version) : null;
}

const CHECK_MS = 5 * 60_000;
const RESEND_MS = 60 * 60_000;

/** Tells the edge the current set when it changes, and once an hour in case the edge lost it. Best effort; returns stop(). */
export function startInvitationsPublisher(options: {
  readonly artifacts: ArtifactReader; readonly mode: ArtifactReadMode; readonly adapter: Pick<WebOutboundAdapter, 'publishInvitations'>; readonly accountRef: string;
  readonly log: (event: string, fields: Record<string, unknown>) => void; readonly intervalMs?: number; readonly now?: () => Date;
}): { readonly stop: () => void; readonly tick: () => Promise<void> } {
  const now = options.now ?? (() => new Date());
  let sent: { version: number; at: number } | null = null;
  const tick = async () => {
    try {
      const found = await readArtifact(options.artifacts, SALES_INVITATIONS_KIND, options.mode);
      if (!found || (sent?.version === found.version && now().getTime() - sent.at < RESEND_MS)) return;
      const items = Object.entries(invitationsSchema.parse(found.content).items).slice(0, INVITATIONS_MAX).map(([key, text]) => ({ productId: Number(key.slice(1)), text }));
      const delivered = await options.adapter.publishInvitations({ accountRef: options.accountRef, version: found.version, items }, { timeoutMs: 10_000 });
      options.log(delivered ? 'web.invitations.published' : 'web.invitations.publish_failed', { version: found.version, items: items.length });
      if (delivered) sent = { version: found.version, at: now().getTime() };
    } catch (error) {
      options.log('web.invitations.read_failed', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), options.intervalMs ?? CHECK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer), tick };
}
