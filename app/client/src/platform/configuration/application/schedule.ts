import { cloneJson, type EntitySource, type FieldSource } from './contracts';
import type { CalendarSpec } from '@core/metadata/contracts';

const drivers = [
  ['startField', 'scheduleStart', 'datetime'],
  ['endField', 'scheduleEnd', 'datetime'],
  ['allDayField', 'scheduleAllDay', 'boolean'],
  ['durationField', 'scheduleDuration', 'duration'],
] as const;

export interface ScheduleSource {
  mapping: CalendarSpec;
  managed: boolean;
  deadlineManaged?: boolean;
  standalone: boolean;
  archived: boolean;
}

export function scheduleOf(entity: EntitySource): ScheduleSource | undefined {
  if (entity.ui?.schedule) return entity.ui.schedule;
  const previous = entity.ui?.recordViews?.['calendar'] as CalendarSpec | undefined;
  if (previous?.enabled)
    return { mapping: previous, managed: false, standalone: false, archived: false };
}

export function scheduleFieldLabelKey(entity: EntitySource, key: string): string | undefined {
  if (entity.persistence === 'system' || entity.serviceManaged) return;
  if (entity.ui?.taskDeadlineField === key) return 'scheduleDeadline';
  const schedule = scheduleOf(entity);
  return drivers.find(([role]) => schedule?.mapping[role] === key)?.[1];
}

export function setSchedule(entity: EntitySource, enabled: boolean) {
  const copy = cloneJson(entity);
  const ui = (copy.ui ??= {});
  const views = (ui.recordViews ??= {});
  let schedule = scheduleOf(copy);
  if (!schedule && !enabled) return entity;
  if (!schedule) {
    const mapping: CalendarSpec = { enabled: true, defaultView: 'week', startField: '' };
    for (const [role, base, type] of drivers) {
      let key: string = base;
      for (let i = 2; copy.fields[key]; i++) key = base + i;
      mapping[role] = key;
      const field: FieldSource = { type };
      if (type === 'boolean') field.defaultValue = false;
      copy.fields[key] = field;
    }
    schedule = { mapping, managed: true, standalone: false, archived: false };
  }
  const previous = views['calendar'] as CalendarSpec | undefined;
  const rootSchedule = Boolean(schedule.standalone && ui.tasksEnabled && ui.taskDeadlineField);
  if (previous?.enabled && !rootSchedule) schedule.mapping = previous;
  views['calendar'] = enabled ? { ...schedule.mapping } : { enabled: false };
  if (!enabled || ui.globalCalendar === undefined) ui.globalCalendar = false;
  schedule.standalone = rootSchedule;
  schedule.archived = !enabled && !rootSchedule;
  if (schedule.managed) {
    for (const [role] of drivers) {
      const key = schedule.mapping[role];
      if (key && copy.fields[key]) copy.fields[key].archived = schedule.archived;
    }
  }
  ui.schedule = schedule;
  return copy;
}
