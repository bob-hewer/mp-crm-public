import { Temporal } from 'temporal-polyfill';

export type GanttScale = 'hour' | 'day';

export function ganttDate(value: string, zone: string, scale: GanttScale) {
  const local = Temporal.Instant.from(value).toZonedDateTimeISO(zone);
  return scale === 'day'
    ? local.toPlainDate().toString()
    : local.toPlainDateTime().toString({ smallestUnit: 'minute' }).replace('T', ' ');
}

// Compute a move in calendar wall-clock minutes across a UTC offset change.
function wallTime(value: string | Date) {
  return value instanceof Date
    ? new Temporal.PlainDateTime(
        value.getFullYear(),
        value.getMonth() + 1,
        value.getDate(),
        value.getHours(),
        value.getMinutes(),
        value.getSeconds(),
        value.getMilliseconds(),
      )
    : Temporal.PlainDateTime.from(value);
}

export function ganttMinutes(from: string | Date, to: string | Date) {
  return wallTime(from).until(wallTime(to)).total('minutes');
}

export function shiftGanttDate(value: string, delta: number, zone: string) {
  const local = Temporal.Instant.from(value).toZonedDateTimeISO(zone);
  return local
    .toPlainDateTime()
    .add({ minutes: delta })
    .toZonedDateTime(zone)
    .toInstant()
    .toString();
}
