import { describe, expect, it, vi, afterEach } from 'vitest';
import { datePattern, formatLocalDate, relativeDate } from '@core/fields/temporal-format';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { DurationHandler } from '@core/fields/handlers/duration-handler';
import { Temporal } from 'temporal-polyfill';
import { field } from './fixtures';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe('field date presentation', () => {
  it.each([
    ['dd.mm.yyyy, HH:mm', '20.09.2026, 22:37'],
    ['dd mmm yyyy, HH:mm', '20 сент. 2026, 22:37'],
    ['dd mmmm yyyy, HH:mm', '20 сентября 2026, 22:37'],
    ['yyyy-mm-dd HH:mm', '2026-09-20 22:37'],
  ])('displays the configured field format %s', (displayFormat, expected) => {
    const handler = new TemporalHandler('datetime');
    const context = {
      field: field('start', 'datetime', { config: { displayFormat } }),
      timeZone: 'UTC',
      locale: 'ru',
    };
    expect(handler.format('2026-09-20T22:37:00Z', context)).toBe(expected);
  });
  it('uses minutes, never the month, in the time segment', () => {
    expect(formatLocalDate('2026-09-20T22:37:45', datePattern({}, false), 'ru')).toBe(
      '20.09.2026, 22:37',
    );
    expect(formatLocalDate('2026-09-20', 'dd mmmm yyyy', 'ru')).toBe('20 сентября 2026');
  });
  it('uses the date portion of a configured datetime format for all-day values', () => {
    const handler = new TemporalHandler('datetime');
    const context = {
      field: field('start', 'datetime', { config: { displayFormat: 'yyyy/mmmm/dd - HH.mm' } }),
      timeZone: 'America/New_York',
      locale: 'ru',
      allDay: true,
    };
    expect(handler.format('2026-09-20T01:00:00Z', context)).toBe('2026/сентября/19');
    expect(handler.format('2026-09-20T01:00:00Z', { ...context, allDay: false })).toBe(
      '2026/сентября/19 - 21.00',
    );
  });
  it('rejects invalid calendar date input', () => {
    const handler = new TemporalHandler('date');
    const context = { field: field('date', 'date'), timeZone: 'UTC', locale: 'ru' };
    expect(() => handler.fromInput('2026-02-31', context)).toThrow('invalidDate');
  });
  it('keeps seconds in the untouched draft and only uses relative text for read mode', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-27T10:00:00Z'));
    vi.spyOn(Temporal.Now, 'zonedDateTimeISO').mockImplementation((zone) =>
      Temporal.Instant.fromEpochMilliseconds(Date.now()).toZonedDateTimeISO(zone ?? 'UTC'),
    );
    const handler = new TemporalHandler('datetime');
    const context = {
      field: field('start', 'datetime', { config: { relativeDisplay: true } }),
      timeZone: 'UTC',
      locale: 'ru',
    };
    const saved = '2026-09-27T09:55:00Z';
    expect(handler.format(saved, context)).toBe('5 минут назад');
    const input = handler.toInput('2026-09-27T09:55:43Z', context);
    expect(handler.fromInput(input, context)).toBe('2026-09-27T09:55:43Z');
    expect(relativeDate('2026-09-30T16:00:00Z', false, 'ru', 'UTC')).toBe('через 3 дня 6 часов');
    expect(relativeDate('2026-09-24T04:00:00Z', false, 'ru', 'UTC')).toBe('3 дня 6 часов назад');
    expect(relativeDate('2026-09-24T04:00:00Z', false, 'en', 'UTC')).toBe('3 days 6 hours ago');
    expect(relativeDate('2026-09-26', true, 'ru', 'UTC')).toBe('вчера');
  });
  it('keeps empty ghost fields blank while preserving zero as a duration', () => {
    expect(new DurationHandler().format(null)).toBe('');
    expect(new DurationHandler().format(0)).toBe('0 д, 0 ч, 0 м');
    expect(
      new TemporalHandler('date').format(null, {
        field: field('date', 'date'),
        timeZone: 'UTC',
        locale: 'ru',
      }),
    ).toBe('');
  });
  it('shows duration in days, hours and minutes', () => {
    expect(new DurationHandler().format(93643)).toBe('1 д, 2 ч, 0 м');
    expect(new DurationHandler().format(0)).toBe('0 д, 0 ч, 0 м');
  });
});
