import { describe, expect, it } from 'vitest';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { rescheduleValue, toCalendarEvent } from '@core/presentation/calendar/event-projection';
import { field } from './fixtures';
describe('calendar and field temporal semantics', () => {
  const codec = new TemporalHandler('datetime');
  const context = { field: field('start', 'datetime'), timeZone: 'Europe/Berlin', locale: 'en' };
  it('round-trips fractional instants without rounding', () => {
    const instant = '2026-09-16T08:00:00.123456Z';
    expect(codec.fromInput(codec.toInput(instant, context), context)).toBe(instant);
  });
  it.each(['2026-03-29T02:30', '2026-10-25T02:30'])(
    'refuses ambiguous or nonexistent wall time %s',
    (value) => expect(() => codec.fromInput(value, context)).toThrow(),
  );
  it('calendar adapter never adds a second day to already exclusive date end', () => {
    const item = toCalendarEvent({
      recordId: 'id',
      recordVersion: 2,
      title: 'Event',
      start: '2026-09-16',
      endExclusive: '2026-09-18',
      allDay: true,
    });
    expect(item.end).toBe('2026-09-18');
  });
  it('chooses readable event text for a light configured color', () => {
    const item = toCalendarEvent({
      recordId: 'id',
      recordVersion: 2,
      title: 'Event',
      start: '2026-09-16T08:00:00Z',
      endExclusive: '2026-09-16T09:00:00Z',
      allDay: false,
      color: '#fef3c7',
    });
    expect(item.textColor).toBe('#09090b');
  });
  it('converts a timed all-day drop through the selected timezone', () => {
    expect(rescheduleValue('2026-09-16', 'datetime', 'Europe/Berlin')).toBe('2026-09-15T22:00:00Z');
  });
  it('date endpoints stay calendar dates', () =>
    expect(rescheduleValue('2026-09-16', 'date', 'UTC')).toBe('2026-09-16'));
});
