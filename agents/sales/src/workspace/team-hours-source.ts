import type { ContextContributionInput } from '@r4/contracts';
import type { ContextSource, ContextSourceRequest } from '@r4/context-compiler';
import { SALES_TASK_TYPE, TEAM_HOURS_SOURCE_ID } from '../ids.js';
import { SALES_SERVICE_HOURS, salesServiceWindow } from '../production/service-hours.js';

/**
 * (owner 2026-12-18 «quiero que sea un mensaje que el pesín diga») Outside the team's service hours (work calendar
 * included), one item tells the agent that nobody answers now and when the team does, so the agent itself says it when
 * it consults the team. Inside service hours: no item (the call is unchanged). Platform data, never model output.
 */
export const TEAM_HOURS_ABOUT =
  'Team hours: our team is not answering now (outside service hours). If you consult the team, say it in that same reply with these words: «nuestro equipo está entrenando 💪 y te responderá» plus `answers`, by this same chat («por este mismo chat»).';

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** Pure: the item's content at `now`, or null while the team answers. */
export function teamHoursContent(now: Date): { about: string; answers: string } | null {
  const w = salesServiceWindow(now);
  if (w.open) return null;
  const day = w.reopens === 'today' ? 'hoy' : 'el siguiente día hábil';
  return { about: TEAM_HOURS_ABOUT, answers: `${day}, entre las ${hh(SALES_SERVICE_HOURS.opens)} y las ${hh(SALES_SERVICE_HOURS.closes)}` };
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
