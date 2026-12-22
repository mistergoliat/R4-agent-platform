import { z } from 'zod';
import type { WriteCapabilityRegistration } from '@r4/capability-runtime';

/**
 * (ADR-086 part 1) sales.next_step.set@1: the agent notes what this conversation still needs and in how many days it is
 * worth coming back. It schedules nothing by itself and sends nothing: the initiative source reads the latest note from
 * the task's recorded observations and, when it is due, opens a turn through the contact gate (ADR-055).
 */
export const NEXT_STEP_CAPABILITY_ID = 'sales.next_step.set';
export const NEXT_STEP_SCOPE = 'sales.next_step.write';
export const NEXT_STEP_MAX_DAYS = 6;
/** What the step waits for, from a closed list; data for the agent's next turn, no behavior hangs on it. */
export const NEXT_STEP_WAITS_FOR = ['cliente', 'stock', 'equipo', 'fecha'] as const;

export const nextStepInput = z.strictObject({
  step: z.string().trim().min(5).max(200),
  inDays: z.int().min(1).max(NEXT_STEP_MAX_DAYS),
  waitsFor: z.enum(NEXT_STEP_WAITS_FOR),
});
export type NextStepInput = z.infer<typeof nextStepInput>;
export const nextStepOutput = z.strictObject({ step: z.string(), dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), waitsFor: z.enum(NEXT_STEP_WAITS_FOR) });
export type NextStepOutput = z.infer<typeof nextStepOutput>;

/** The local date (YYYY-MM-DD) of an instant in Chile. */
export const chileDate = (at: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

/** The local date `days` after `at`: calendar arithmetic, so a daylight-saving change never moves it. */
export function chileDateIn(at: Date, days: number): string {
  const d = new Date(`${chileDate(at)}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function nextStepCapability(deps: { readonly now?: () => Date } = {}): WriteCapabilityRegistration<NextStepInput, NextStepOutput> {
  const now = deps.now ?? (() => new Date());
  // One note per turn: with a second one the model only rewords the first, a call each. Per process, for its last turns:
  // forgetting costs one more note, never a wrong one.
  const noted = new Map<string, string>();
  return {
    definition: {
      capabilityId: NEXT_STEP_CAPABILITY_ID,
      version: 1,
      description:
        'Notes what this conversation still needs before the customer can decide and in how many days it is worth coming back (internal; the customer never sees it and nothing is sent). step: one concrete action in a few words, without personal data; inDays 1 to 6; waitsFor: cliente (they decide), stock (a sold-out product), equipo (the team answers), fecha (a date the customer gave). A new note replaces the previous one. It promises nothing: never tell the customer you will write.',
      owner: 'sales-workspace',
      riskClass: 'REVERSIBLE_WRITE',
      requiredScopes: [NEXT_STEP_SCOPE],
      identityRequirement: 'none',
      confirmationPolicy: 'none',
      approvalPolicy: 'none',
      idempotency: 'key_required',
      retryPolicy: { maxAttempts: 1, initialBackoffMs: 0 },
      timeoutMs: 5_000,
      freshnessTtlMs: null,
      auditLevel: 'full',
    },
    recovery: 'idempotent_replay',
    input: nextStepInput,
    output: nextStepOutput,
    // The note lives in the action's own durable receipt and observation: there is no other effect to repeat.
    execute: (input, context) => {
      const { runId } = context.execution;
      if ((noted.get(runId) ?? context.executionKey) !== context.executionKey) return Promise.resolve({ status: 'rejected', code: 'already_noted', message: 'The next step of this turn is already noted. Do not note it again: end the turn.' });
      noted.set(runId, context.executionKey);
      if (noted.size > 100) noted.delete(noted.keys().next().value!);
      return Promise.resolve({ status: 'applied', result: { step: input.step, dueOn: chileDateIn(now(), input.inDays), waitsFor: input.waitsFor }, resourceRef: `next-step:${context.execution.taskId}`, replayed: false });
    },
  };
}
