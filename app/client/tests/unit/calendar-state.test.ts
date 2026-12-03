import { expect, it } from 'vitest';
import {
  calendarTitle,
  allDayHeight,
  calendarContainsDate,
} from '@core/presentation/calendar/calendar-state';

it('uses the majority month at a week boundary without a range title', () => {
  expect(calendarTitle('2026-09-28', '2026-10-05', 'ru')).toBe('Октябрь 2026');
  expect(calendarTitle('2026-08-31', '2026-09-07', 'ru')).toBe('Сентябрь 2026');
  expect(calendarTitle('2026-09-01', '2026-10-01', 'ru')).toBe('Сентябрь 2026');
  expect(calendarTitle('2026-09-28', '2026-09-29', 'en')).toBe('September 2026');
});

it('keeps one event row and caps manual all-day height to a quarter of the calendar', () => {
  expect(allDayHeight(0, 800)).toBe(24);
  expect(allDayHeight(600, 800)).toBe(200);
  expect(allDayHeight(50, 800)).toBe(50);
  expect(allDayHeight(600, 400)).toBe(100);
});

it('highlights Today only within the displayed date range, including month padding', () => {
  expect(
    calendarContainsDate('2026-09-28T00:00:00+03:00', '2026-10-05T00:00:00+03:00', '2026-09-28'),
  ).toBe(true);
  expect(calendarContainsDate('2026-09-28', '2026-10-05', '2026-10-04')).toBe(true);
  expect(calendarContainsDate('2026-09-28', '2026-10-05', '2026-10-05')).toBe(false);
  expect(calendarContainsDate('2026-09-28', '2026-10-05', '2026-09-27')).toBe(false);
  expect(calendarContainsDate('2026-09-28', '2026-11-09', '2026-09-30')).toBe(true);
});
