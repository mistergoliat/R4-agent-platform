import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// AT-ALT-01 (SEC-OTP decision §10; gates BA-01…BA-06): the inventory of every route and runtime call that
// writes text into a task or its context. Only E-1 (the channel webhook, through ChannelIngress) passes the
// identity-verification inspector; every other entry is NOT an equivalent protected channel input and stays
// a gate of real activation. A new route or caller fails this test until it is classified here.

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const text = (f: string) => readFileSync(join(ROOT, f), 'utf8');
function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return [];
    const path = join(dir, name);
    return statSync(join(ROOT, path)).isDirectory() ? files(path) : path.endsWith('.ts') ? [path.replace(/\\/g, '/')] : [];
  });
}

/** Every mutating route of the API, with its classification (decision §10; the SEC-S3 report updates it). */
const API_WRITE_ROUTES: Readonly<Record<string, string>> = {
  'POST /v1/tasks': 'E-3 BA-02 request.input enters the context',
  'POST /v1/tasks/:id/inputs': 'E-2 BA-01 a channel-equivalent input WITHOUT inspection',
  'POST /v1/tasks/:id/cancel': 'no text (empty body)',
  'POST /v1/tasks/:id/handoff': 'E-5 BA-04 takeover note enters the context',
  'POST /v1/human-requests/:id/respond': 'E-4 BA-03 human content enters the context',
  'POST /v1/executions/:id/reconciliation/reschedule': 'no free text (responseKey identifier only)',
  'POST /v1/production/controls': 'E-9 BA-02 procedure: operator reason, persisted in control events (not in task context)',
  'POST /v1/tasks/:id/operator-messages': 'E-6 BA-05 operator text, persisted and sent to the customer',
  'POST /v1/outbound/:id/resolve': 'E-7 BA-02 procedure: operator note',
  'POST /v1/outbound/:id/cancel': 'no text (empty body)',
  'POST /v1/incidents/triage': 'ADR-051 operator note on an incident signature, persisted in the triage tables (never in a task or its context)',
  'POST /v1/learning/knowledge': 'ADR-052 operator-curated statement, persisted in the knowledge tables; no agent reads it (never in a task or its context)',
  'POST /v1/learning/knowledge/transition': 'ADR-052 operator note on a knowledge entry transition, persisted in its history (never in a task or its context)',
  'POST /v1/agent-drafts': 'ADR-054 operator-written draft definition and note, persisted in the draft tables; never registered and never run in production (never in a task or its context)',
  'POST /v1/agent-drafts/:id/revisions': 'ADR-054 operator-written draft revision and note, persisted append-only; never registered and never run in production (never in a task or its context)',
  'POST /v1/agent-drafts/:id/discard': 'no text (empty body)',
  'POST /v1/artifacts/:kind/proposals/decide': 'ADR-058 operator decision and note on proposed artifact changes, persisted in the proposal tables; no agent reads them (never in a task or its context)',
  'POST /v1/artifacts/:kind/facts': 'ADR-058 D10 operator-answered fact (subject, field, value, note), persisted append-only in the facts table; read by the graph curator, never in a task or its context',
  'POST /v1/artifacts/:kind/versions': 'ADR-085 operator-written correction of a skill set, persisted as an unsigned artifact version; it becomes the agent\'s instructions only once signed (never in a task or its context)',
  'POST /v1/artifacts/:kind/sign': 'ADR-058 operator signature and note on an artifact version, persisted in the signature log (never in a task or its context)',
  'POST /v1/contacts/links': 'ADR-053 F2 operator reason for linking two contacts, persisted in the append-only links table (never in a task or its context)',
  'POST /v1/contacts/links/:id/revoke': 'ADR-053 F2 operator reason for revoking a link, persisted on that link (never in a task or its context)',
};

describe('AT-ALT-01: alternative inputs are inventoried and none of them is treated as a protected channel input', () => {
  it('the API exposes exactly the classified mutating routes', () => {
    const routes = [...text('apps/api/src/app.ts').matchAll(/app\.(post|put|patch|delete)\(\s*'([^']+)'/g)].map((m) => `${m[1]!.toUpperCase()} ${m[2]}`);
    expect(routes.sort()).toEqual(Object.keys(API_WRITE_ROUTES).sort());
  });

  it('the channel gateway exposes one mutating route: the webhook (E-1), whose content passes the inspector', () => {
    const routes = [...text('apps/channel-gateway/src/platform.ts').matchAll(/app\.(post|put|patch|delete)(?:<[^>]*>)?\(\s*'([^']+)'/g)].map((m) => `${m[1]!.toUpperCase()} ${m[2]}`);
    expect(routes).toEqual(['POST /v1/channels/:channel/webhook']);
    expect(text('apps/channel-gateway/src/platform.ts')).toMatch(/ingress\.receive\(request\.params\.channel, raw, headers/);
    expect(text('packages/live-ops/src/ingress.ts')).toMatch(/recordInboundInspected\(inbound, \{/);
  });

  it('runtime code that submits task inputs is exactly the known set', () => {
    const runtime = [...files('packages'), ...files('apps'), ...files('agents/sales/src'), ...files('adapters')];
    const callers = runtime.filter((f) => /\.submitInput\(/.test(text(f)) && !f.startsWith('packages/task-runtime/'));
    expect(callers.sort()).toEqual([
      // SEC-S4 resume: the platform marker "[identity verification update available]" only (no outcome, no customer text).
      'adapters/domains/identity/verification/src/dispatcher.ts',
      // E-8: the Sales harness (the shadow executor goes through it): synthetic corpus; BA-06, never fed real traffic outside the protected ingress.
      'agents/sales/src/harness/runtime.ts',
      // E-2.
      'apps/api/src/app.ts',
      // ADR-077 T4: the contact turn's frame, platform text only (no customer text), a system input (r4:contact-turn); not a protected channel input.
      'apps/channel-gateway/src/platform.ts',
      // E-1: the channel ingress, after the inspected transaction.
      'packages/live-ops/src/ingress.ts',
    ].sort());
  });
});
