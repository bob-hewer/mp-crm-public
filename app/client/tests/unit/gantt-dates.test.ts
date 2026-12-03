import { describe, expect, it } from 'vitest';
import { ganttDate, ganttMinutes, shiftGanttDate } from '../../src/platform/tasks/gantt-dates';

describe('Jordium calendar coordinates', () => {
  it('keeps the hour and minute for interval edges and deadline markers', () => {
    const zone = 'Europe/Moscow';
    const start = '2026-11-26T09:25:17Z';
    const coordinates = ganttDate(start, zone, 'hour');
    expect(coordinates).toBe('2026-11-26 12:25');
    const delta = ganttMinutes(coordinates, '2026-11-26 13:25');
    expect(delta).toBe(60);
    expect(shiftGanttDate(start, delta, zone)).toBe('2026-11-26T10:25:17Z');
    expect(ganttMinutes(coordinates, '2026-11-26 11:25')).toBe(-60);
  });

  it('keeps the local hour when moving a day across daylight saving time', () => {
    const zone = 'America/New_York';
    const start = '2026-10-31T16:00:00Z';
    const local = ganttDate(start, zone, 'day');
    expect(shiftGanttDate(start, ganttMinutes(local, '2026-11-01'), zone)).toBe(
      '2026-11-01T17:00:00Z',
    );
  });
});
