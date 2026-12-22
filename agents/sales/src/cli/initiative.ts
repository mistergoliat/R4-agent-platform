import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { ModelProvider } from '@r4/model-gateway';
import { createLogger } from '@r4/observability';
import { PostgresArtifacts, createPool } from '@r4/persistence-postgres';
import { z } from 'zod';
import { configuredModelProvider } from '../model.js';
import { INITIATIVE_GUIDE } from '../production/initiative.js';
import { initiativeGuideSchema, initiativeResults, initiativeTotals, LEARN_MIN_CONTACTED, learnAnswerSchema, learnPrompt, SALES_INITIATIVE_GUIDE_KIND } from '../production/initiative-learning.js';
import { INVITATION_PHONE_MAX, INVITATIONS_MAX, invitationsPrompt, invitationsSchema, readInvitations, SALES_INVITATIONS_KIND, type InvitationProduct } from '../production/invitations.js';

/**
 * (ADR-086 parts 4 and 5) `npm run initiative -- <command>`:
 *   invitations [--limit 200] [--dry-run]  writes the missing product invitations as a new version, unsigned
 *   report [--days 14] [--channel web]     what came of the initiative, by group (reads only)
 *   learn [--days 30] [--channel web]      a new version of the guide from those results, unsigned
 * Nothing it writes is in force until a person signs it (a QA deployment may read the latest version instead).
 */
const { values, positionals } = parseArgs({ allowPositionals: true, options: { limit: { type: 'string' }, days: { type: 'string' }, channel: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
const command = positionals[0];
const url = process.env.R4_DATABASE_URL;
if (!url || !['invitations', 'report', 'learn'].includes(command ?? '')) {
  process.stderr.write('usage: R4_DATABASE_URL=… initiative <invitations|report|learn> [--limit N] [--days N] [--channel web] [--dry-run]\n');
  process.exit(2);
}
const channel = values.channel ?? 'web';
const count = (raw: string | undefined, fallback: number, max: number) => Math.min(max, Math.max(1, Number(raw ?? fallback) || fallback));
const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);

/** One answer in JSON, untrusted: the caller parses it. Tokens are printed, so the cost is never a surprise. */
async function ask(provider: ModelProvider, prompt: string, maxOutputTokens: number): Promise<unknown> {
  const id = randomUUID();
  const raw = z.object({ content: z.string().nullish(), structuredData: z.unknown().optional(), usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }).partial().nullish() }).parse(await provider.invoke({
    correlation: { taskId: id, runId: id, correlationId: `initiative:${id}`, callId: id } as never,
    requirements: { reasoningLevel: 'low', latencySensitivity: 'low', costSensitivity: 'high', structuredOutput: true, toolUse: false } as never,
    messages: [{ role: 'user', content: prompt }],
    outputContract: { kind: 'json', name: 'initiative', schema: { type: 'object' } },
    limits: { timeoutMs: 120_000, maxOutputTokens },
  }, AbortSignal.timeout(120_000)));
  tokens.input += raw.usage?.inputTokens ?? 0;
  tokens.output += raw.usage?.outputTokens ?? 0;
  if (raw.structuredData !== undefined && raw.structuredData !== null) return raw.structuredData;
  try {
    return JSON.parse((raw.content ?? '').replace(/^```(?:json)?|```$/g, ''));
  } catch {
    return null;
  }
}
const tokens = { input: 0, output: 0 };
const model = () => {
  const configured = configuredModelProvider(process.env);
  if (!configured) throw new Error('no model is configured (R4_MODEL_*)');
  return configured.provider;
};

const BATCH = 20;
const PARALLEL = 4;
const pool = createPool({ connectionString: url, logger: createLogger({ service: 'sales-initiative', level: 'warn' }), applicationName: 'sales-initiative', max: 2 });
const artifacts = new PostgresArtifacts(pool);
try {
  if (command === 'report') {
    const rows = await initiativeResults(pool, channel, count(values.days, 14, 90));
    out({ channel, totals: initiativeTotals(rows), note: 'purchases are not in R4: cross them with the store module or the desk' });
  } else if (command === 'learn') {
    const rows = await initiativeResults(pool, channel, count(values.days, 30, 90));
    const contacted = initiativeTotals(rows).contactado?.conversations ?? 0;
    if (contacted < LEARN_MIN_CONTACTED) out({ proposed: false, reason: `only ${String(contacted)} conversations were written to; at least ${String(LEARN_MIN_CONTACTED)} are needed` });
    else {
      const current = await artifacts.current(SALES_INITIATIVE_GUIDE_KIND);
      const guide = current ? initiativeGuideSchema.parse(current.content).guide : INITIATIVE_GUIDE;
      const answer = learnAnswerSchema.parse(await ask(model(), learnPrompt(guide, rows), 2000));
      if (answer.guide === guide) out({ proposed: false, reason: 'the guide stays as it is', why: answer.why, tokens });
      else {
        const { version } = await artifacts.createVersion({ kind: SALES_INITIATIVE_GUIDE_KIND, content: { schemaVersion: 1, guide: answer.guide }, createdBy: 'initiative:learn', note: answer.why });
        out({ proposed: true, version: version.version, why: answer.why, tokens });
      }
    }
  } else {
    const graph = z.object({ products: z.record(z.string(), z.object({ n: z.string().nullable(), act: z.boolean().nullable(), kind: z.string().nullable().default(null) })) }).parse((await artifacts.current('product-graph'))?.content ?? { products: {} });
    const newest = (await artifacts.versions(SALES_INVITATIONS_KIND))[0];
    const before = newest ? invitationsSchema.parse((await artifacts.version(SALES_INVITATIONS_KIND, newest.version))!.content).items : {};
    const active = Object.entries(graph.products).filter(([, p]) => p.act === true && p.n);
    const kept = Object.fromEntries(Object.entries(before).filter(([key]) => graph.products[key]?.act === true));
    const missing: InvitationProduct[] = active.filter(([key]) => !kept[key]).map(([key, p]) => ({ key, name: p.n!, kind: p.kind })).slice(0, Math.min(count(values.limit, 200, INVITATIONS_MAX), INVITATIONS_MAX - Object.keys(kept).length));
    const provider = missing.length > 0 ? model() : null;
    const refused: Record<string, number> = {};
    const items: Record<string, string> = { ...kept };
    const batches = Array.from({ length: Math.ceil(missing.length / BATCH) }, (_, i) => missing.slice(i * BATCH, (i + 1) * BATCH));
    for (let i = 0; i < batches.length; i += PARALLEL) {
      const answers = await Promise.all(batches.slice(i, i + PARALLEL).map(async (batch) => readInvitations(await ask(provider!, invitationsPrompt(batch), 3000).catch(() => null), batch)));
      for (const a of answers) {
        Object.assign(items, a.items);
        for (const [reason, n] of Object.entries(a.refused)) refused[reason] = (refused[reason] ?? 0) + n;
      }
    }
    const written = Object.keys(items).length - Object.keys(kept).length;
    const summary = { active: active.length, kept: Object.keys(kept).length, written, fitPhone: Object.values(items).filter((t) => t.length <= INVITATION_PHONE_MAX).length, refused, tokens };
    if (values['dry-run'] || written === 0) out({ ...summary, version: null, sample: Object.entries(items).slice(-15) });
    else {
      const { version } = await artifacts.createVersion({ kind: SALES_INVITATIONS_KIND, content: invitationsSchema.parse({ schemaVersion: 1, items }), createdBy: 'initiative:invitations', note: `${String(written)} invitaciones nuevas` });
      out({ ...summary, version: version.version });
    }
  }
} catch (error) {
  process.stderr.write(`initiative ${command!} failed: ${error instanceof Error ? error.message.slice(0, 500) : 'unexpected_failure'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
