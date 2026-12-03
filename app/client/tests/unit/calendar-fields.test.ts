import { expect, it } from 'vitest';
import { calculateCalendarFields } from '@core/presentation/calendar/event-projection';
import { field, object } from './fixtures';
import { runtime } from './fixtures';
import { compileDraft } from '@core/forms/record-draft';
import { IntegerHandler } from '@core/fields/handlers/integer-handler';

const metadata = object([
  field('start', 'datetime'),
  field('end', 'datetime'),
  field('duration', 'duration'),
  field('allDay', 'boolean'),
]);
metadata.ui.recordViews.calendar = {
  enabled: true,
  startField: 'start',
  endField: 'end',
  durationField: 'duration',
  allDayField: 'allDay',
  startHour: 6,
  defaultView: 'week',
};
const timed = {
  start: '2026-09-28T07:00:00Z',
  end: '2026-09-28T08:00:00Z',
  duration: 3600,
  allDay: false,
};
const fullDay = {
  start: '2026-09-27T21:00:00Z',
  end: '2026-09-28T21:00:00Z',
  duration: 86400,
  allDay: true,
};

it('immediately calculates end from duration and duration from end', () => {
  expect(
    calculateCalendarFields(metadata, timed, { duration: 1800 }, 'Europe/Moscow'),
  ).toMatchObject({ end: '2026-09-28T07:30:00Z', duration: 1800 });
  expect(
    calculateCalendarFields(metadata, timed, { end: '2026-10-01T07:00:00Z' }, 'Europe/Moscow'),
  ).toMatchObject({ duration: 259200 });
});
it('moves the end with the start while preserving duration', () => {
  expect(
    calculateCalendarFields(metadata, timed, { start: '2026-09-29T08:00:00Z' }, 'Europe/Moscow'),
  ).toMatchObject({ end: '2026-09-29T09:00:00Z', duration: 3600 });
});
it('uses local midnight and days when switching to all-day', () => {
  expect(calculateCalendarFields(metadata, timed, { allDay: true }, 'Europe/Moscow')).toEqual(
    fullDay,
  );
});
it('uses the calendar minimum hour and thirty minutes on a manual switch', () => {
  expect(calculateCalendarFields(metadata, fullDay, { allDay: false }, 'Europe/Moscow')).toEqual({
    start: '2026-09-28T03:00:00Z',
    end: '2026-09-28T03:30:00Z',
    duration: 1800,
    allDay: false,
  });
});
it('keeps the calendar drop hour when leaving all-day', () => {
  expect(
    calculateCalendarFields(
      metadata,
      fullDay,
      { allDay: false, start: '2026-09-29T10:00:00Z', end: '2026-09-30T10:00:00Z' },
      'Europe/Moscow',
    ),
  ).toEqual({
    start: '2026-09-29T10:00:00Z',
    end: '2026-09-29T10:30:00Z',
    duration: 1800,
    allDay: false,
  });
});
it('keeps whole calendar days across daylight saving changes', () => {
  expect(
    calculateCalendarFields(
      metadata,
      { start: '2026-03-28T23:00:00Z', end: '2026-03-29T22:00:00Z', duration: 86400, allDay: true },
      { duration: 172800 },
      'Europe/Berlin',
    ),
  ).toMatchObject({ end: '2026-03-30T22:00:00Z', duration: 172800 });
});

it('retains explicit midnight when saving a timed transition back to the baseline start', () => {
  const compiled = compileDraft(
    metadata,
    {
      start: { input: fullDay.start, state: 'value' },
      end: { input: '2026-09-27T21:30:00Z', state: 'value' },
      duration: { input: '1800', state: 'value' },
      allDay: { input: false, state: 'value' },
    },
    fullDay,
    {
      resolve(field) {
        const registration = runtime.resolve(field);
        return field.type === 'duration'
          ? { ...registration, handler: new IntegerHandler() }
          : registration;
      },
    },
    'Europe/Moscow',
    'ru',
  );
  expect(compiled.issues).toEqual([]);
  expect(compiled.values).toEqual({
    start: fullDay.start,
    end: '2026-09-27T21:30:00Z',
    duration: 1800,
    allDay: false,
  });
});
