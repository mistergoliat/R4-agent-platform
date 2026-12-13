// R4-J5 P0 / ADR-041 mutation checks of the run-failure fallback: each mutation removes one guarantee (the
// fallback is materialized, sent although the task is human-owned, superseded by an operator, held by the kill
// switch, composed by Sales) and EVERY test listed for it must FAIL (each test is run alone, by name). Sources are
// restored byte for byte. The tests use the local PostgreSQL.
//
//   npm run test:mutation:run-failure-fallback
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const UNIT = { project: 'unit', file: 'tests/unit/live-ops/delivery.test.ts' };
const IT = { project: 'integration', file: 'tests/integration/run-failure-fallback.test.ts' };
const OUTBOUND = 'packages/live-ops/src/outbound.ts';
const GATE = 'packages/live-ops/src/delivery.ts';
const STORE = 'packages/persistence-postgres/src/production-store.ts';
const SALES = 'agents/sales/src/production/composition.ts';
const TEMPORAL_RUNTIME = 'packages/task-runtime/src/temporal-runtime.ts';
const INGRESS = 'packages/live-ops/src/ingress.ts';
// (R4 Checkout, R-4) Platform notices share the platform gate and the store claim.
const NOTICE_IT = { project: 'integration', file: 'tests/integration/platform-notice.test.ts' };

const MUTATIONS = [
  {
    name: 'RFF-M1 the delivery runtime never materializes the fallback',
    edits: [{ file: OUTBOUND, from: '    if (fallbackText !== null) created.push(', to: '    if (false) created.push(' }],
    tests: [[IT, 'two consecutive failures'], [IT, 'a non-retryable model failure hands off at once']],
  },
  {
    name: 'RFF-M2 the gate treats the fallback as agent output (a human-owned task cancels it)',
    edits: [{ file: GATE, from: "  if (f.origin === 'platform') return decidePlatformDispatch(f, policy);", to: '' }],
    tests: [[UNIT, 'is sent while its handoff is still requested'], [IT, 'two consecutive failures']],
  },
  {
    name: 'RFF-M3 the gate ignores whether the handoff is still pending',
    edits: [{ file: GATE, from: 'f.notice === true ? f.task.humanOwned : f.handoffPending !== true) return', to: 'f.notice === true ? f.task.humanOwned : false) return' }],
    tests: [[UNIT, 'is cancelled once a human took the task'], [IT, 'an operator who takes the conversation before the dispatch']],
  },
  {
    name: 'RFF-M4 the store reports every fallback handoff as pending',
    edits: [{ file: STORE, from: "  const handoffPending = outbound.origin === 'platform'", to: "  const handoffPending = outbound.origin === 'platform' ? true : outbound.origin === 'never'" }],
    tests: [[IT, 'an operator who takes the conversation before the dispatch']],
  },
  {
    name: 'RFF-M5 the fallback bypasses the kill switch',
    edits: [{ file: GATE, from: '  if (!autonomyEnabledFor(f.controls, f.channel).enabled) return { kind: \'hold\', reason: DISPATCH_HOLD_REASONS.killSwitch };\n  if (f.binding.deniedNow) return { kind: \'hold\', reason: DISPATCH_HOLD_REASONS.denied };\n  if (!f.binding.autonomous) return { kind: \'hold\', reason: DISPATCH_HOLD_REASONS.rolloutExcluded };\n  if (f.notice', to: "  if (f.binding.deniedNow) return { kind: 'hold', reason: DISPATCH_HOLD_REASONS.denied };\n  if (!f.binding.autonomous) return { kind: 'hold', reason: DISPATCH_HOLD_REASONS.rolloutExcluded };\n  if (f.notice" }],
    tests: [[UNIT, 'obeys the kill switch, deny and rollout'], [IT, 'the kill switch holds the fallback']],
  },
  {
    name: 'RFF-N1 (R-4) a platform notice ignores human ownership',
    edits: [{ file: GATE, from: 'f.notice === true ? f.task.humanOwned :', to: 'f.notice === true ? false :' }],
    tests: [[UNIT, 'is cancelled once a human owns the task']],
  },
  {
    name: 'RFF-N2 (R-4) the store claims a notice as a fallback (no handoff: never sent)',
    edits: [{ file: STORE, from: "const notice = outbound.origin === 'platform' && outbound.noticeKey !== null;", to: 'const notice = false;' }],
    tests: [[NOTICE_IT, 'is delivered once through the existing path'], [NOTICE_IT, 'is held by the kill switch like agent output']],
  },
  {
    name: 'RFF-R1 (ADR-028 amendment 2) the ingress never asks to resume after a run failure',
    edits: [{ file: INGRESS, from: "hold && !state?.humanOwned ? { hold } : resume);", to: "hold && !state?.humanOwned ? { hold } : {});" }],
    tests: [[IT, 'the contact writes again']],
  },
  {
    name: 'RFF-R2 (ADR-028 amendment 2) the resume ignores the hourly bound',
    edits: [{ file: TEMPORAL_RUNTIME, from: '    if (recent > maxPerHour) return;\n', to: '' }],
    tests: [[IT, 'a failure that keeps repeating stays with humans']],
  },
  {
    name: 'RFF-R3 (ADR-028 amendment 2) the resume takes a handoff a human accepted',
    edits: [{ file: TEMPORAL_RUNTIME, from: "    if (!handoff || handoff.status !== 'requested' || !afterRunFailure(handoff)) return;", to: '    if (!handoff || !afterRunFailure(handoff)) return;' }],
    tests: [[IT, 'a human who accepted the handoff keeps the conversation']],
  },
  {
    name: 'RFF-R4 (ADR-028 amendment 2) the resume ignores a platform hold (kill switch)',
    edits: [{ file: INGRESS, from: 'const resume = !hold && !optOut && config.runFailureResumesPerHour ?', to: 'const resume = !optOut && config.runFailureResumesPerHour ?' }],
    tests: [[IT, 'the kill switch wins']],
  },
  {
    name: 'RFF-M6 the Sales gateway composes no fallback text',
    edits: [{ file: SALES, from: '      runFailureFallback: { text: () => salesRunFailureNotice(now()) },\n', to: '' }],
    tests: [[IT, 'two consecutive failures'], [IT, 'a worker restart during recovery']],
  },
];

function vitest({ project, file }, pattern) {
  const r = spawnSync('npx', ['vitest', 'run', '--project', project, file, '-t', `"${pattern}"`], { shell: true, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const count = (word) => Number(out.match(new RegExp(`Tests\\s+[^\\n]*?(\\d+) ${word}`))?.[1] ?? 0);
  return { status: r.status, passed: count('passed'), failed: count('failed'), out };
}

const key = ([target, pattern]) => `${target.file} :: ${pattern}`;
const unique = [...new Map(MUTATIONS.flatMap((m) => m.tests).map((t) => [key(t), t])).values()];
let baseline = true;
for (const t of unique) {
  const r = vitest(...t);
  const green = r.status === 0 && r.passed > 0 && r.failed === 0;
  if (!green) process.stdout.write(r.out);
  process.stdout.write(`baseline "${key(t)}": ${green ? `green (${r.passed} passed)` : 'RED'}\n`);
  baseline &&= green;
}
if (!baseline) {
  process.exitCode = 1;
  process.exit();
}

let failures = 0;
for (const m of MUTATIONS) {
  const originals = new Map();
  for (const e of m.edits) if (!originals.has(e.file)) originals.set(e.file, readFileSync(e.file, 'utf8'));
  const missing = m.edits.filter((e) => !originals.get(e.file).replace(/\r\n/g, '\n').includes(e.from));
  if (missing.length > 0) {
    process.stdout.write(`SKIPPED (anchor not found — update the mutation): ${m.name}\n`);
    failures += 1;
    continue;
  }
  const results = [];
  try {
    const mutated = new Map(originals);
    for (const e of m.edits) {
      const text = mutated.get(e.file);
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      mutated.set(e.file, text.replace(/\r\n/g, '\n').replace(e.from, e.to).replace(/\n/g, eol));
    }
    for (const [file, content] of mutated) writeFileSync(file, content);
    for (const t of m.tests) {
      const r = vitest(...t);
      results.push(`${t[1]}: ${r.status !== 0 && r.failed > 0 ? `failed (${r.failed})` : 'PASSED'}`);
    }
  } finally {
    for (const [file, content] of originals) writeFileSync(file, content);
  }
  for (const [file, content] of originals) if (readFileSync(file, 'utf8') !== content) throw new Error(`${file} was not restored`);
  const detected = results.every((r) => !r.endsWith('PASSED'));
  if (!detected) failures += 1;
  process.stdout.write(`${detected ? 'DETECTED' : 'SURVIVED'}: ${m.name} [${results.join('; ')}]\n`);
}
process.stdout.write(`\n${MUTATIONS.length - failures}/${MUTATIONS.length} mutations detected; all sources restored\n`);
if (failures > 0) process.exitCode = 1;
