import { translateUi } from '@core/i18n/ui-text';
import { Temporal } from 'temporal-polyfill';
import { normalizeCalendarRange } from '@core/presentation/calendar/calendar-query';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { defaultTaskDayStart } from '@core/preferences/contracts';
import type { TaskSection } from '@core/routing/routes';
import type { Filter } from './contracts';

export const taskSectionLabels: Record<TaskSection, string> = {
  get inbox() {
    return translateUi('recordsInbox');
  },
  get mine() {
    return translateUi('recordsMyTasks');
  },
  get all() {
    return translateUi('trashAll');
  },
  get today() {
    return translateUi('today');
  },
  get tomorrow() {
    return translateUi('recordsTomorrow');
  },
  get week() {
    return translateUi('week');
  },
  get calendar() {
    return translateUi('calendar');
  },
  get tags() {
    return translateUi('relationDisplayTags');
  },
};

export function taskSectionFilters(
  section: TaskSection,
  timeZone: string,
  today = Temporal.Now.plainDateISO(effectiveZone(timeZone)),
): Filter[] {
  if (section === 'mine')
    return [{ field: 'assignee', op: 'eq', value: { $context: 'current_user' } }];
  if (section === 'all' || section === 'inbox' || section === 'calendar' || section === 'tags')
    return [];
  const start = section === 'tomorrow' ? today.add({ days: 1 }) : today;
  const range = normalizeCalendarRange({
    start: start.toString(),
    endExclusive: start.add({ days: section === 'week' ? 7 : 1 }).toString(),
    timeZone,
  });
  return [
    { field: 'startAt', op: 'lt', value: range.endExclusive },
    {
      logic: 'or',
      filters: [
        { field: 'scheduledEndAt', op: 'gt', value: range.start },
        {
          logic: 'and',
          filters: [
            { field: 'scheduledEndAt', op: 'is_null' },
            { field: 'startAt', op: 'gte', value: range.start },
          ],
        },
      ],
    },
  ];
}

export function taskWorkDate(now: Temporal.ZonedDateTime, dayStart = defaultTaskDayStart) {
  const day = now.toPlainDate();
  const start = day.toZonedDateTime({ timeZone: now.timeZoneId, plainTime: dayStart });
  return Temporal.ZonedDateTime.compare(now, start) < 0 ? day.subtract({ days: 1 }) : day;
}

export function overdueTaskFilters(now: Temporal.ZonedDateTime, dayStart?: string): Filter[] {
  const cutoff = taskWorkDate(now, dayStart).toZonedDateTime(now.timeZoneId).toInstant().toString();
  return [
    { field: 'completed', op: 'eq', value: false },
    {
      logic: 'or',
      filters: [
        { field: 'dueAt', op: 'lt', value: cutoff },
        {
          logic: 'and',
          filters: [
            { field: 'dueAt', op: 'is_null' },
            { field: 'scheduledEndAt', op: 'lt', value: cutoff },
          ],
        },
      ],
    },
  ];
}
