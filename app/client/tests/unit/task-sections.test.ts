import { describe, expect, it } from 'vitest';
import { Temporal } from 'temporal-polyfill';
import { taskSectionFilters } from '@core/records/task-sections';
import { matchesFieldRule } from '@core/filters/field-rules';

describe('task time sections', () => {
  const date = Temporal.PlainDate.from('2026-03-28');
  const zone = 'Europe/Berlin';

  it('selects my assigned tasks independently of list membership', () => {
    expect(taskSectionFilters('mine', zone, date)).toEqual([
      { field: 'assignee', op: 'eq', value: { $context: 'current_user' } },
    ]);
  });

  it('uses seven local calendar days from today across a daylight saving change', () => {
    const filters = JSON.stringify(taskSectionFilters('week', zone, date));
    expect(filters).toContain('2026-03-28T00:00:00+01:00');
    expect(filters).toContain('2026-04-04T00:00:00+02:00');
    expect(filters).not.toContain('dueAt');
  });

  it('uses the following local date for tomorrow and keeps All unfiltered', () => {
    const filters = JSON.stringify(taskSectionFilters('tomorrow', zone, date));
    expect(filters).toContain('2026-03-29T00:00:00+01:00');
    expect(filters).toContain('2026-03-30T00:00:00+02:00');
    expect(filters).not.toContain('dueAt');
    expect(taskSectionFilters('all', zone, date)).toEqual([]);
  });

  it.each([
    [
      'planned today without a deadline',
      '2026-03-28T10:00:00+01:00',
      '2026-03-28T12:00:00+01:00',
      null,
      true,
    ],
    ['deadline alone', null, null, '2026-03-28T12:00:00+01:00', false],
    ['a plan spanning today', '2026-03-27T10:00:00+01:00', '2026-03-29T12:00:00+02:00', null, true],
    [
      'a plan ending at today midnight',
      '2026-03-27T10:00:00+01:00',
      '2026-03-28T00:00:00+01:00',
      null,
      false,
    ],
    [
      'a plan starting tomorrow',
      '2026-03-29T00:00:00+01:00',
      '2026-03-29T12:00:00+02:00',
      null,
      false,
    ],
    ['a start-only plan today', '2026-03-28T12:00:00+01:00', null, null, true],
    ['a start-only plan yesterday', '2026-03-27T12:00:00+01:00', null, null, false],
    [
      'a plan today with a later deadline',
      '2026-03-28T10:00:00+01:00',
      '2026-03-28T12:00:00+01:00',
      '2026-04-01T12:00:00+02:00',
      true,
    ],
  ])('selects %s by the planned interval', (_name, startAt, scheduledEndAt, dueAt, expected) => {
    const fields = ['startAt', 'scheduledEndAt', 'dueAt'].map((key) => ({
      key,
      type: 'datetime',
    }));
    expect(
      matchesFieldRule(
        taskSectionFilters('today', zone, date),
        {
          startAt,
          scheduledEndAt,
          dueAt,
        },
        fields,
      ),
    ).toBe(expected);
  });
});
