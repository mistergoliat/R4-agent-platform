import type { ContextContributionInput } from '@r4/contracts';
import type { ContextSource, ContextSourceRequest } from '@r4/context-compiler';
import { SALES_TASK_TYPE, TEAM_HOURS_SOURCE_ID } from '../ids.js';
import { salesTeamAnswers } from '../production/service-hours.js';

/**
 * (owner 2026-12-18 «quiero que sea un mensaje que el pesín diga») Outside the team's service hours (work calendar
 * included), one item tells the agent that nobody answers now and when the team does, so the agent itself says it when
 * it consults the team. Inside service hours: no item (the call is unchanged). Platform data, never model output.
 */
export const TEAM_HOURS_ABOUT =
  'Team hours: nobody of our team answers or calls now. Whenever the customer needs a person (you consult the team, give the contact, record a case or a request, or they ask to be called, to cancel, or report a problem), say in that same reply when the team answers, with these words: «nuestro equipo está entrenando 💪 y te responderá» plus `answers`, by this same chat («por este mismo chat»). For a complaint or a problem with an order leave out the joke: «nuestro equipo te responderá» plus `answers`. Never leave the day out. If they have not written their email in this chat, ask for it once in that same reply, to let them know there when the team answers; when they write it, call channel.notice_address.set with it exactly as they wrote it, before your reply.';

/** Pure: the item's content at `now`, or null while the team answers. `answers` names the day (holidays and closed days included). */
export function teamHoursContent(now: Date): { about: string; answers: string } | null {
  const answers = salesTeamAnswers(now);
  return answers && { about: TEAM_HOURS_ABOUT, answers: answers.text };
}

export class SalesTeamHoursContextSource implements ContextSource {
  readonly id = TEAM_HOURS_SOURCE_ID;

  load(request: ContextSourceRequest): Promise<readonly ContextContributionInput[]> {
    const { task } = request.execution;
    const content = task.taskType === SALES_TASK_TYPE ? teamHoursContent(request.now) : null;
    if (!content) return Promise.resolve([]);
    return Promise.resolve([
      {
        itemId: `sales_team_hours:${task.taskId}`,
        kind: 'state',
        authority: 'AUTHORITATIVE',
        temporality: 'live',
        content,
        provenance: { recordType: 'service_hours', recordId: 'sales', recordVersion: content.answers, producedBy: 'sales' },
        createdAt: request.now.toISOString(),
        taskId: task.taskId,
      },
    ]);
  }
}
