import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import type { Filter } from '@core/records/contracts';

/** Every source uses the existing authorized object calendar interval endpoint. */
export interface CalendarSource {
  metadata: ObjectDescriptor;
  spec: CalendarSpec;
  filters: Filter[];
  search?: string;
  mapping?: CalendarSpec;
  fields?: readonly string[];
  allDayDropStartField?: string;
}

export function calendarSourceKey(source: CalendarSource): string {
  return `${source.metadata.key}:${source.spec.startField}`;
}
export function calendarMetadata(source: CalendarSource): ObjectDescriptor {
  return {
    ...source.metadata,
    ui: {
      ...source.metadata.ui,
      recordViews: {
        ...source.metadata.ui.recordViews,
        calendar: source.spec,
      },
    },
  };
}
export function canReschedule(source: CalendarSource): boolean {
  return (
    Boolean(source.metadata.actions['update']) &&
    [
      source.spec.startField,
      source.spec.endField,
      source.spec.durationField,
      source.spec.allDayField,
    ]
      .filter((value): value is string => Boolean(value))
      .every((key) => source.metadata.fields.find((field) => field.key === key)?.uiEditable)
  );
}
