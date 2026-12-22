import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { skillInstructions, skillSetKind, skillSetSchema } from '@r4/contracts';
import { createLogger } from '@r4/observability';
import { PostgresArtifacts, createPool } from '@r4/persistence-postgres';
import { allLoaded, loadSalesWebSkills, readSkillFile, skillChanges, withSkills } from '../production/skill-set.js';

/**
 * (ADR-085) `npm run skills -- <command> [--set sales-web]`:
 *   import [--all-loaded]        the pack's first set as a new version, unsigned (--all-loaded: every skill in every call)
 *   add --file <skills.json>     the current version (or the newest) with the skills of that file added or replaced, unsigned
 *   show [--version N]           each skill of a version (default: the newest) with its size
 *   versions                     every version, and which one is signed
 * Nothing it writes is in force until a person signs it (a QA deployment may read the latest version instead).
 */
const { values, positionals } = parseArgs({ allowPositionals: true, options: { set: { type: 'string', default: 'sales-web' }, file: { type: 'string' }, note: { type: 'string' }, version: { type: 'string' }, 'all-loaded': { type: 'boolean' } } });
const command = positionals[0] ?? '';
const url = process.env.R4_DATABASE_URL;
if (!url || !['import', 'add', 'show', 'versions'].includes(command) || (command === 'add' && !values.file)) {
  process.stderr.write('usage: R4_DATABASE_URL=… skills <import|add|show|versions> [--set sales-web] [--all-loaded] [--file skills.json] [--version N] [--note "…"]\n');
  process.exit(2);
}
const kind = skillSetKind(values.set);
const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const pool = createPool({ connectionString: url, logger: createLogger({ service: 'sales-skills', level: 'warn' }), applicationName: 'sales-skills', max: 1 });
const artifacts = new PostgresArtifacts(pool);
try {
  const newest = (await artifacts.versions(kind))[0] ?? null;
  if (command === 'versions') for (const v of await artifacts.versions(kind)) out({ version: v.version, signed: v.current, base: v.baseVersion, note: v.note, by: v.createdBy, at: v.createdAt });
  else if (command === 'show') {
    const version = Number(values.version ?? newest?.version ?? 0);
    const found = await artifacts.version(kind, version);
    if (!found) throw new Error(`${kind} has no version ${String(version)}`);
    const set = skillSetSchema.parse(found.content);
    for (const s of set.skills) out({ id: s.id, load: s.load, chars: s.text.length, ...(s.load === 'on_demand' ? { when: s.when, words: s.words.length, capabilities: s.capabilities } : {}) });
    out({ version, skills: set.skills.length, everyCall: skillInstructions(set).length });
  } else {
    // Built on what is in force: signing it later is refused if another version was signed meanwhile (stale_base).
    const current = await artifacts.current(kind);
    const base = current ?? (newest ? await artifacts.version(kind, newest.version) : null);
    const from = base ? skillSetSchema.parse(base.content) : null;
    let next = command === 'import' ? loadSalesWebSkills() : withSkills(from ?? loadSalesWebSkills(), readSkillFile({ schemaVersion: 1, ...(JSON.parse(readFileSync(values.file!, 'utf8')) as object) }).skills);
    if (values['all-loaded']) next = allLoaded(next);
    const { version, created } = await artifacts.createVersion({ kind, content: next, createdBy: 'skills-cli', note: values.note ?? null, ...(current ? { baseVersion: current.version } : {}) });
    out({ version: version.version, created, signed: false, everyCall: skillInstructions(next).length, ...(from ? skillChanges(from, next) : {}) });
  }
} catch (error) {
  process.stderr.write(`skills ${command} failed: ${error instanceof Error ? error.message.slice(0, 500) : 'unexpected_failure'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
