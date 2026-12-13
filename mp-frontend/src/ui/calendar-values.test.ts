import { expect, it } from 'vitest'
import { calendarDay, dayString, durationSeconds, temporalIssue } from './calendar-values'

it('accepts ISO calendar days without moving local midnight to another day', () => {
  for (const date of ['0001-01-01', '2024-02-29', '9999-12-31']) {
    expect(dayString(calendarDay(date)!)).toBe(date)
    expect(temporalIssue('date', date)).toBeUndefined()
  }
  for (const date of ['0000-01-01', '2026-02-29', '2026-04-31', '2026-1-5', '2026-05-01Z']) {
    expect(temporalIssue('date', date)).toBe('calendarDateFormat')
  }
})

it('checks dates and times independently and compares both endpoints', () => {
  expect(temporalIssue('time', '00:00')).toBeUndefined()
  expect(temporalIssue('time', '24:00')).toBe('calendarTimeFormat')
  expect(temporalIssue('datetime', '2026-03-01 10:60')).toBe('calendarTimeFormat')
  expect(temporalIssue('dateRange', '2026-03-01')).toBe('calendarIncompleteRange')
  expect(temporalIssue('dateRange', '2026-03-01 – 2026-02-28')).toBe('calendarRangeOrder')
  expect(temporalIssue('datetimeRange', '2026-03-01 14:15 – 2026-03-01 14:14')).toBe('calendarRangeOrder')
  expect(temporalIssue('datetimeRange', '2026-03-01 23:59 – 2026-03-02 00:00')).toBeUndefined()
})

it('uses days, hours and minutes and enforces the duration limit in seconds', () => {
  expect(temporalIssue('duration', '')).toBeUndefined()
  expect(durationSeconds('01:02:03')).toBe(93780)
  expect(durationSeconds('3652:12:00')).toBe(315576000)
  expect(temporalIssue('duration', '3652:12:00')).toBeUndefined()
  expect(temporalIssue('duration', '3652:12:01')).toBe('calendarDurationLimit')
  for (const text of ['00:24:00', '00:00:60', '00:00', '0012']) {
    expect(temporalIssue('duration', text)).toBe('calendarDurationFormat')
  }
})
