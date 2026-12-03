import { describe, expect, it } from 'vitest';
import { taskRowDates } from '@core/records/task-row-dates';

const formatAt = (stamp: string, dayStart?: string) =>
  taskRowDates({
    locale: 'en-GB',
    timeZone: 'Europe/Moscow',
    dayStart,
    now: Date.parse(stamp),
  });

describe('Task row dates', () => {
  it('shows one all-day date when the end is the next midnight', () => {
    const format = formatAt('2026-11-20T10:00:00+03:00');
    expect(
      format({
        startAt: '2026-11-19T21:00:00Z',
        scheduledEndAt: '2026-11-20T21:00:00Z',
        allDay: true,
      }),
    ).toEqual({ text: '20 Nov', tone: 'today' });
  });

  it('formats all-day ranges inclusively and timed tasks with local hours', () => {
    const format = formatAt('2026-11-20T10:00:00+03:00');
    const range = format({
      startAt: '2026-11-21T21:00:00Z',
      scheduledEndAt: '2026-11-23T21:00:00Z',
      allDay: true,
    });
    expect(range?.text).toMatch(/22.*23 Nov/);
    expect(range?.tone).toBe('default');
    const timed = format({
      startAt: '2026-11-20T07:00:00Z',
      scheduledEndAt: '2026-11-20T08:30:00Z',
    });
    expect(timed?.text).toMatch(/^20 Nov, 10:00.*11:30$/);
    expect(timed?.tone).toBe('today');
  });

  it('marks overdue at the next day start and treats completed tasks normally', () => {
    const due = { scheduledEndAt: '2026-11-19T12:00:00+03:00' };
    expect(formatAt('2026-11-20T08:59:59+03:00')(due)?.tone).toBe('today');
    const format = formatAt('2026-11-20T09:00:00+03:00');
    expect(format(due)?.tone).toBe('overdue');
    expect(format({ ...due, completed: true })?.tone).toBe('default');
    expect(formatAt('2026-11-20T08:25:00+03:00', '08:25')(due)?.tone).toBe('overdue');
  });
});

it('freezes overdue, today and upcoming at completion even when the viewer opens the list later', () => {
  const draw = formatAt('2026-12-01T12:00:00+03:00');
  const dueAt = '2026-11-20T15:00:00+03:00';
  for (const [completedAt, tone] of [
    ['2026-11-19T13:00:00+03:00', 'default'],
    ['2026-11-21T08:59:00+03:00', 'today'],
    ['2026-11-21T09:00:00+03:00', 'overdue'],
  ])
    expect(draw({ scheduledEndAt: dueAt, completed: true, completedAt })?.tone).toBe(tone);
});

it('uses the plan for color even when the deadline is later or is the only date', () => {
  const format = formatAt('2026-11-20T12:00:00+03:00');
  const startAt = '2026-11-19T10:00:00+03:00';
  const scheduledEndAt = '2026-11-19T11:00:00+03:00';
  expect(format({ startAt, scheduledEndAt, dueAt: '2026-11-24T12:00:00Z' })?.tone).toBe('overdue');
  expect(format({ dueAt: scheduledEndAt })?.tone).toBe('default');
  expect(format({})).toBeUndefined();
});
