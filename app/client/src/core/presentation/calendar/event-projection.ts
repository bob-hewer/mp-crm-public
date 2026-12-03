import { Temporal } from 'temporal-polyfill';
import type { CalendarEvent } from '../contracts';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { recordFieldValues } from '@core/layouts/record-layout';

/** Display newer committed fields while the authoritative interval selection refreshes. */
export function committedCalendarEvent(
  event: CalendarEvent,
  record: RecordEnvelope,
  metadata: ObjectDescriptor,
  timeZone: string,
): CalendarEvent | undefined {
  const spec = metadata.ui.recordViews.calendar;
  if (!spec.enabled || record.version <= event.recordVersion) return event;
  if (record.deletedAt) return undefined;
  const required = [spec.startField, spec.endField, spec.durationField, spec.allDayField].filter(
    (key): key is string => Boolean(key),
  );
  if (required.some((key) => !Object.hasOwn(record.values, key))) return event;
  const rawStart = record.values[spec.startField];
  const rawEnd = spec.endField ? record.values[spec.endField] : undefined;
  if (typeof rawStart !== 'string') return undefined;
  let start: string;
  let endExclusive: string | undefined;
  let allDay: boolean;
  try {
    if (metadata.fields.find((field) => field.key === spec.startField)?.resultType === 'date') {
      if (typeof rawEnd !== 'string') return undefined;
      const first = Temporal.PlainDate.from(rawStart);
      const last = Temporal.PlainDate.from(rawEnd);
      if (Temporal.PlainDate.compare(last, first) < 0) return undefined;
      start = first.toString();
      endExclusive = last.add({ days: 1 }).toString();
      allDay = true;
    } else {
      const first = Temporal.Instant.from(rawStart);
      let last = typeof rawEnd === 'string' ? Temporal.Instant.from(rawEnd) : undefined;
      allDay = Boolean(spec.allDayField && record.values[spec.allDayField] === true);
      const seconds = spec.durationField ? record.values[spec.durationField] : undefined;
      if (!last && typeof seconds === 'number' && Number.isSafeInteger(seconds)) {
        last =
          allDay && seconds % 86400 === 0
            ? first
                .toZonedDateTimeISO(effectiveZone(timeZone))
                .add({ days: seconds / 86400 })
                .toInstant()
            : first.add({ seconds });
      }
      if (last && Temporal.Instant.compare(last, first) <= 0) return undefined;
      start = first.toString();
      endExclusive = last?.toString();
    }
  } catch {
    return undefined;
  }
  const colorField = spec.colorField
    ? metadata.fields.find((field) => field.key === spec.colorField)
    : undefined;
  const color = colorField
    ? enumOptions(colorField.config).find((option) => option.key === record.values[colorField.key])
        ?.color
    : event.color;
  return {
    ...event,
    recordVersion: record.version,
    title:
      metadata.titleField && typeof record.values[metadata.titleField] === 'string'
        ? (record.values[metadata.titleField] as string)
        : event.title,
    start,
    endExclusive,
    allDay,
    color,
    values: { ...event.values, ...recordFieldValues(metadata.fields, record) },
    presentationRules: record.presentationRules,
  };
}
import { colorForeground } from '@core/ui/color-palette';
export function toCalendarEvent(event: CalendarEvent) {
  const color = event.color && /^#[a-f0-9]{6}$/i.test(event.color) ? event.color : undefined;
  return {
    id: event.recordId,
    title: event.title,
    start: event.start,
    end: event.endExclusive,
    allDay: event.allDay,
    ...(color ? { color, textColor: colorForeground(color) } : {}),
    extendedProps: {
      recordVersion: event.recordVersion,
      calendarAllDay: event.allDay,
      values: event.values,
    },
  };
}
/** FullCalendar all-day strings omit time even when the mapped backend field is datetime. */
export function rescheduleValue(value: string, type: string, timeZone: string): string {
  if (type === 'date') return Temporal.PlainDate.from(value.slice(0, 10)).toString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value))
    return Temporal.PlainDate.from(value)
      .toZonedDateTime({ timeZone: effectiveZone(timeZone), plainTime: '00:00' })
      .toInstant()
      .toString();
  return Temporal.Instant.from(value).toString();
}

export function calendarCreateValues(
  descriptor: ObjectDescriptor,
  spec: CalendarSpec,
  start: string,
  endExclusive: string | undefined,
  allDay: boolean,
  timeZone: string,
): RecordValues {
  const startType =
    descriptor.fields.find((field) => field.key === spec.startField)?.resultType ?? 'datetime';
  if (startType === 'date') {
    const first = Temporal.PlainDate.from(start.slice(0, 10));
    const exclusive = endExclusive
      ? Temporal.PlainDate.from(endExclusive.slice(0, 10))
      : first.add({ days: 1 });
    return {
      [spec.startField]: first.toString(),
      ...(spec.endField ? { [spec.endField]: exclusive.subtract({ days: 1 }).toString() } : {}),
    };
  }

  const startInstant = Temporal.Instant.from(rescheduleValue(start, startType, timeZone));
  const endInstant = endExclusive
    ? Temporal.Instant.from(rescheduleValue(endExclusive, startType, timeZone))
    : startInstant.add({ minutes: 30 });
  const values: RecordValues = { [spec.startField]: startInstant.toString() };
  if (spec.endField) values[spec.endField] = endInstant.toString();
  if (spec.durationField)
    values[spec.durationField] = Number(
      endInstant.since(startInstant, { largestUnit: 'second' }).total('second'),
    );
  if (spec.allDayField) values[spec.allDayField] = allDay;
  return calculateCalendarFields(descriptor, {}, values, timeZone);
}

/** Reversible calculations selected by the existing calendar field mappings. */
export function calendarFieldKeys(metadata: ObjectDescriptor): string[] {
  const spec = metadata.ui.schedule ?? metadata.ui.recordViews.calendar;
  return spec.enabled
    ? [spec.startField, spec.endField, spec.durationField, spec.allDayField].filter(
        (key): key is string => Boolean(key),
      )
    : [];
}

export function isAllDayCalendarField(
  metadata: ObjectDescriptor,
  fieldKey: string,
  values: RecordValues,
): boolean {
  const spec = metadata.ui.schedule ?? metadata.ui.recordViews.calendar;
  return Boolean(
    spec.enabled &&
    spec.allDayField &&
    values[spec.allDayField] === true &&
    [spec.startField, spec.endField, spec.durationField].includes(fieldKey),
  );
}

export function calculateCalendarFields(
  metadata: ObjectDescriptor,
  before: RecordValues,
  changes: RecordValues,
  timeZone: string,
): RecordValues {
  const spec = metadata.ui.schedule ?? metadata.ui.recordViews.calendar;
  if (
    !spec.enabled ||
    metadata.fields.find((field) => field.key === spec.startField)?.resultType !== 'datetime' ||
    !calendarFieldKeys(metadata).some((key) => Object.hasOwn(changes, key))
  )
    return changes;
  const values = { ...before, ...changes };
  const result = { ...changes };
  const zone = effectiveZone(timeZone);
  const readInstant = (raw: unknown) =>
    typeof raw === 'string' && raw ? Temporal.Instant.from(raw) : undefined;
  const readSeconds = (raw: unknown) =>
    typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : undefined;
  const midnight = (instant: Temporal.Instant) =>
    instant
      .toZonedDateTimeISO(zone)
      .toPlainDate()
      .toZonedDateTime({ timeZone: zone, plainTime: '00:00' });
  const elapsed = (start: Temporal.Instant, end: Temporal.Instant) =>
    end.since(start, { largestUnit: 'second' }).total('second');
  try {
    let start = readInstant(values[spec.startField]);
    if (!start) {
      if (Object.hasOwn(changes, spec.startField)) {
        if (spec.endField) result[spec.endField] = null;
        if (spec.durationField) result[spec.durationField] = null;
      }
      return result;
    }
    let end = spec.endField ? readInstant(values[spec.endField]) : undefined;
    let seconds = spec.durationField ? readSeconds(values[spec.durationField]) : undefined;
    const allDay = Boolean(spec.allDayField && values[spec.allDayField] === true);
    const wasAllDay = Boolean(spec.allDayField && before[spec.allDayField] === true);
    const dayCount = (first: Temporal.Instant, last: Temporal.Instant) =>
      midnight(last).toPlainDate().since(midnight(first).toPlainDate(), { largestUnit: 'day' })
        .days;
    if (
      wasAllDay &&
      !allDay &&
      !(spec.durationField && Object.hasOwn(changes, spec.durationField))
    ) {
      if (!Object.hasOwn(changes, spec.startField))
        start = midnight(start)
          .with({ hour: spec.startHour ?? 8 })
          .toInstant();
      seconds = 1800;
      end = start.add({ seconds });
    } else if (allDay && !wasAllDay) {
      end ??= start.add({ seconds: seconds || 1800 });
      const first = midnight(start);
      let last = midnight(end);
      if (Temporal.Instant.compare(end, last.toInstant()) > 0) last = last.add({ days: 1 });
      const days = Math.max(
        1,
        last.toPlainDate().since(first.toPlainDate(), { largestUnit: 'day' }).days,
      );
      start = first.toInstant();
      end = first.add({ days }).toInstant();
      seconds = days * 86400;
    } else {
      if (spec.endField && Object.hasOwn(changes, spec.endField)) {
        if (!end) {
          if (spec.durationField) result[spec.durationField] = null;
          return result;
        }
        seconds = allDay ? dayCount(start, end) * 86400 : elapsed(start, end);
      } else if (spec.durationField && Object.hasOwn(changes, spec.durationField)) {
        if (seconds === undefined) {
          if (spec.endField) result[spec.endField] = null;
          return result;
        }
      } else if (seconds === undefined) {
        const oldStart = readInstant(before[spec.startField]);
        const oldEnd = spec.endField ? readInstant(before[spec.endField]) : undefined;
        if (oldStart && oldEnd)
          seconds = allDay ? dayCount(oldStart, oldEnd) * 86400 : elapsed(oldStart, oldEnd);
        else if (end) seconds = allDay ? dayCount(start, end) * 86400 : elapsed(start, end);
      }
      seconds ??= allDay ? 86400 : 1800;
      if (seconds <= 0 || (allDay && seconds % 86400)) return changes;
      if (allDay) {
        const first = midnight(start);
        start = first.toInstant();
        end = first.add({ days: seconds / 86400 }).toInstant();
      } else end = start.add({ seconds });
    }
    result[spec.startField] = start.toString();
    if (spec.endField) result[spec.endField] = end?.toString() ?? null;
    if (spec.durationField) result[spec.durationField] = seconds;
    return result;
  } catch {
    // Partial/invalid input stays in its existing field draft and validation path.
    return changes;
  }
}
