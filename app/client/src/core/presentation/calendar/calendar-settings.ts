import type { CalendarSpec } from '@core/metadata/contracts';

export type CalendarSettings = Partial<Omit<CalendarSpec, 'enabled'>>;
export type CalendarMappingKey =
  'startField' | 'endField' | 'durationField' | 'allDayField' | 'colorField';
export type CalendarFieldChoices = Partial<Record<CalendarMappingKey, readonly string[]>>;
