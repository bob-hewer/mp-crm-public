import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  datePattern,
  formatLocalDate,
  parseLocalDate,
  relativeDate,
} from '@core/fields/temporal-format';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { DurationHandler } from '@core/fields/handlers/duration-handler';
import { Temporal } from 'temporal-polyfill';
import { field } from './fixtures';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe('field date presentation', () => {
  it.each(['dd.mm.yyyy, HH:mm', 'dd mmm yyyy, HH:mm', 'dd mmmm yyyy, HH:mm', 'yyyy-mm-dd HH:mm'])(
    'round-trips the configured format %s',
    (pattern) => {
      const value = '2026-09-20T22:37:00';
      const text = formatLocalDate(value, pattern, 'ru');
      expect(parseLocalDate(text, pattern, 'ru', false)).toBe(value);
    },
  );
  it('uses minutes, never the month, in the time segment', () => {
    expect(formatLocalDate('2026-09-20T22:37:45', datePattern({}, false), 'ru')).toBe(
      '20.09.2026, 22:37',
    );
    expect(formatLocalDate('2026-09-20', 'dd mmmm yyyy', 'ru')).toBe('20 сентября 2026');
    expect(() => parseLocalDate('31.02.2026', 'dd.mm.yyyy', 'ru', true)).toThrow();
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
