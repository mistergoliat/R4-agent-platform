import type { CompiledContext, CompiledContextItem, ContextSection } from '@r4/contracts';
import type { ModelRequest } from '@r4/model-gateway';

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

/**
 * Renders a provider-neutral ModelRequest into chat-completions messages.
 * The kernel's messages keep their roles; the CompiledContext travels as one
 * JSON document — the same structure the ContextSnapshot recorded, with only
 * default-valued fields left out (empty sections and assertions, NORMAL
 * sensitivity, a zero derivation count). Nothing is summarized, reordered
 * or truncated here, except that the 'cache' render order lays the sections
 * out in RENDER_SECTION_ORDER (R4_MODEL_RENDER_ORDER; 'compiled' is the default).
 */
export function renderMessages(request: ModelRequest, order: RenderOrder = 'compiled'): ChatMessage[] {
  const messages: ChatMessage[] = request.messages.map((m) => ({ role: m.role === 'tool' ? 'user' : m.role, content: m.content }));
  const json = request.outputContract.kind === 'json';
  if (json) {
    messages.push({ role: 'system', content: `Output: exactly one JSON document matching the "${request.outputContract.name}" JSON Schema below. ${ONE_DOCUMENT_RULE}\n${JSON.stringify(request.outputContract.schema)}` });
  }
  if (request.context && order === 'cache') {
    // (2026-11-27, measured on OpenAI gpt-6-luna) The provider's prompt cache reuses only the system part of a request:
    // a 13k-token prefix repeated in a system message came back cached (17,108 of 17,122 tokens); the same prefix at the
    // start of the user message, or in a user message of its own, never did. The agent definition and its capabilities
    // are platform content, identical for every call of a profile, so they travel in a system message. Everything that
    // comes from a customer or a capability (conversation, observations, memories, state) stays in the user message:
    // untrusted text never gains the system role.
    const { stable, rest } = splitStable(request.context);
    if (stable) messages.push({ role: 'system', content: `${STABLE_CONTEXT_PREAMBLE}\n${stable}` });
    messages.push({ role: 'user', content: `${rest}${json ? `\n${ONE_DOCUMENT_REMINDER}` : ''}` });
    return messages;
  }
  if (request.context) messages.push({ role: 'user', content: `${renderContext(request.context, order)}${json ? `\n${ONE_DOCUMENT_REMINDER}` : ''}` });
  return messages;
}

/** The context sections that are platform content and the same for every call of a profile: rendered as system. */
export const STABLE_CONTEXT_SECTIONS: readonly ContextSection[] = Object.freeze(['agent', 'capabilities'] as const satisfies readonly ContextSection[]);
export const STABLE_CONTEXT_PREAMBLE =
  'Platform context for this agent (compiled by the platform, the same on every call of this task): the agent definition and the capabilities it may use. The structured context of this call follows in the next message.';

/** (ADR-085) A skill of the agent loaded for this conversation. */
const isSkill = (item: CompiledContextItem): boolean => item.provenance.recordType === 'skill';

/**
 * 'cache' layout split in two: the stable sections (system) and the rest of the document (user), in RENDER_SECTION_ORDER.
 * The skills loaded for this conversation close the system message, after everything every conversation shares: they
 * never shorten the prefix the provider caches for all of them.
 */
function splitStable(context: CompiledContext): { stable: string | null; rest: string } {
  const pick = (names: readonly ContextSection[], render: (item: CompiledContextItem) => Record<string, unknown> = renderItem) => Object.fromEntries(names.flatMap((name) => {
    const items = (context.sections[name] ?? []).filter((item) => !isSkill(item));
    return items.length > 0 ? [[name, items.map(render)]] : [];
  }));
  const skills = context.sections.agent.filter(isSkill);
  const stableSections = { ...pick(STABLE_CONTEXT_SECTIONS, renderStableItem), ...(skills.length > 0 ? { skills: skills.map(renderStableItem) } : {}) };
  const stable = Object.keys(stableSections).length > 0 ? JSON.stringify({ schemaVersion: context.schemaVersion, sections: stableSections }) : null;
  const document = {
    schemaVersion: context.schemaVersion,
    sections: pick(RENDER_SECTION_ORDER.filter((s) => !STABLE_CONTEXT_SECTIONS.includes(s))),
    ...(context.conflicts.length > 0 ? { conflicts: context.conflicts } : {}),
    ...(Object.keys(context.omissions).length > 0 ? { omissions: context.omissions } : {}),
    asOf: context.asOf,
    iteration: context.scope.iteration,
  };
  return { stable, rest: `Structured context (compiled by the platform; authority and freshness per item). Decide the next step.\n${JSON.stringify(document)}` };
}

/**
 * R4-J4-R6 F-1: with a JSON output contract, deepseek-flash answered turns that needed several reads with two or
 * three concatenated JSON documents, or with one document followed by prose; the strict parser rejects both
 * (ADR-008, no repair). This states the one-document constraint without naming any decision type, so the adapter
 * stays agent-neutral; the reminder closes the user message, right where the model decides.
 */
export const ONE_DOCUMENT_RULE =
  'One answer carries one document, never two or more. When several pieces of information or several steps are needed, return only the first one now; its result arrives in the next turn. Write nothing before or after the document: no prose, no notes, no code fences.';
export const ONE_DOCUMENT_REMINDER = 'Answer with exactly one JSON document and nothing else. If you need several steps, return only the first one.';

/**
 * Sections from the most stable to the most variable, so consecutive calls share the longest identical prefix and
 * the provider's prompt cache serves it: the agent definition and capabilities do not change inside a task; the
 * memories, the history and the observations (the bulk of the tokens: product reads) grow at their end; the
 * conversation (short) grows by one message per turn; the working memory and the task's counters change on every
 * call. The call's asOf and iteration close the document for the same reason.
 * The conversation goes AFTER the observations (owner 2026-11-26): a new customer message then lands near the end, so
 * the first call of a turn still reuses every earlier observation, and the newest message sits next to the task, where
 * the model reads it last. A new observation inside a turn only re-sends the short conversation after it.
 * Every CompiledContext section appears exactly once (a unit test holds this list to CONTEXT_SECTIONS).
 */
export const RENDER_SECTION_ORDER: readonly ContextSection[] = Object.freeze([
  'agent', 'capabilities', 'episodicMemory', 'derivedMemory', 'history', 'observations',
  'conversation', 'workingMemory', 'authoritativeState', 'goals', 'task',
] as const satisfies readonly ContextSection[]);

/**
 * 'compiled': the sections in the compiler's order with asOf and iteration first (the layout every definition was
 * evaluated with). 'cache': RENDER_SECTION_ORDER with asOf and iteration last: the same content and a provider-cacheable
 * prefix, but the newest customer message is no longer near the end, so it ships behind a flag and a model evaluation.
 */
export type RenderOrder = 'compiled' | 'cache';

export function renderContext(context: CompiledContext, order: RenderOrder = 'compiled'): string {
  if (order === 'compiled') {
    const sections = Object.fromEntries(Object.entries(context.sections).filter(([, items]) => items.length > 0).map(([name, items]) => [name, items.map(renderItem)]));
    const document = {
      schemaVersion: context.schemaVersion,
      asOf: context.asOf,
      iteration: context.scope.iteration,
      sections,
      ...(context.conflicts.length > 0 ? { conflicts: context.conflicts } : {}),
      ...(Object.keys(context.omissions).length > 0 ? { omissions: context.omissions } : {}),
    };
    return `Structured context (compiled by the platform; authority and freshness per item). Decide the next step.\n${JSON.stringify(document)}`;
  }
  const sections = Object.fromEntries(
    RENDER_SECTION_ORDER.flatMap((name) => {
      const items = context.sections[name] ?? [];
      return items.length > 0 ? [[name, items.map(renderItem)]] : [];
    }),
  );
  const document = {
    schemaVersion: context.schemaVersion,
    sections,
    ...(context.conflicts.length > 0 ? { conflicts: context.conflicts } : {}),
    ...(Object.keys(context.omissions).length > 0 ? { omissions: context.omissions } : {}),
    asOf: context.asOf,
    iteration: context.scope.iteration,
  };
  return `Structured context (compiled by the platform; authority and freshness per item). Decide the next step.\n${JSON.stringify(document)}`;
}

/**
 * (2026-12-04, harness latency audit) A stable item without its createdAt. The definition, knowledge and capability
 * items take the task's creation time, so with it the system prefix differed between conversations and the provider
 * cache served it only from the second call of each one. The snapshot keeps the field; only this rendering drops it.
 */
function renderStableItem(item: CompiledContextItem): Record<string, unknown> {
  const { createdAt: _perTask, ...rendered } = renderItem(item);
  return rendered;
}

function renderItem(item: CompiledContextItem): Record<string, unknown> {
  const { provenance, assertions, sensitivity, ...rest } = item;
  const { derivedFromCount, ...source } = provenance;
  return {
    ...rest,
    ...(assertions.length > 0 ? { assertions } : {}),
    ...(sensitivity !== 'NORMAL' ? { sensitivity } : {}),
    provenance: derivedFromCount > 0 ? { ...source, derivedFromCount } : source,
  };
}

/**
 * Conservative size estimate for the physical envelope check (UTF-8 bytes / 3
 * rounds JSON-heavy Spanish or English text up, never down, for common
 * tokenizers). Deliberately not a vendor tokenizer: the adapter only needs to
 * refuse what cannot fit, not to bill.
 */
export function estimateTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + Math.ceil(Buffer.byteLength(m.content, 'utf8') / 3) + 4, 0);
}

/**
 * Extracts the JSON document of a structured answer. Some servers wrap it in
 * a Markdown code fence even when asked not to; that transport difference is
 * removed here. Anything else is left for the platform's strict parser.
 */
export function jsonDocumentOf(content: string | null): unknown {
  if (content === null) return undefined;
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const text = fenced ? fenced[1]! : trimmed;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
