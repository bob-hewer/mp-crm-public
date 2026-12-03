// @vitest-environment happy-dom
import { effectScope, shallowRef } from 'vue';
import { conditionDependenciesAffected } from '@core/query/record-scopes';
import { describe, expect, it, vi } from 'vitest';
import { createConditionTypes, conditionOperatorLabel } from '@core/filters/condition-types';
import {
  liveColor,
  matchesLiveCondition,
  nextConditionChange,
  type LiveCondition,
  useLiveConditionClock,
  dynamicRefreshInterval,
  useLiveColorRecords,
} from '@core/filters/live-condition';
import { readDynamicValue } from '@core/filters/dynamic-value';

describe('shared condition type extensions', () => {
  it('permits numeric sources for text, but never text for numbers', () => {
    const types = createConditionTypes();
    expect(types.compatible('short_text', 'decimal')).toBe(true);
    expect(types.compatible('decimal', 'short_text')).toBe(false);
    expect(types.compatible('short_text', 'string_array', true)).toBe(true);
    types.register('percentage', {
      family: 'number',
      accepts: ['number'],
      operators: ['eq', 'gt'],
    });
    expect(types.compatible('percentage', 'integer')).toBe(true);
    expect(() => types.register('percentage', { family: 'number', accepts: ['number'] })).toThrow();
    expect(conditionOperatorLabel('datetime', 'lt')).toBe('Раньше');
  });
  it('rejects a third record level and retains explicit record operand scope', () => {
    expect(
      readDynamicValue({ $field: 'contact.name', $object: 'Contact', $scope: 'record' }),
    ).toBeDefined();
    expect(readDynamicValue({ $field: 'contact.company.name' })).toBeUndefined();
  });
});

it('keeps unchanged row identities while updating committed values and clock-driven colors', () => {
  vi.useFakeTimers();
  const start = Date.parse('2026-09-28T10:00:00Z');
  vi.setSystemTime(start);
  const rules = [{ color: '#112233', condition: false }];
  const first = {
    id: 'first',
    value: 'before',
    presentationColor: '#abcdef',
    presentationRules: rules,
  };
  const second = {
    id: 'second',
    value: 'unchanged',
    presentationColor: '#abcdef',
    presentationRules: rules,
  };
  const timed = {
    id: 'timed',
    value: 'clock',
    presentationColor: '#abcdef',
    presentationRules: [
      {
        color: '#112233',
        condition: {
          clock: 'current_datetime' as const,
          left: '2026-09-28T10:00:05Z',
          op: 'lte' as const,
          timeZone: 'UTC',
        },
      },
    ],
  };
  const rows = shallowRef([first, second, timed]);
  const scope = effectScope();
  try {
    const projected = scope.run(() => useLiveColorRecords(rows))!;
    const before = projected.value;
    expect(before[0]!.presentationColor).toBeUndefined();
    rows.value = [{ ...first, value: 'after' }, second, timed];
    expect(projected.value[0]!.value).toBe('after');
    expect(projected.value[0]).not.toBe(before[0]);
    expect(projected.value[1]).toBe(before[1]);
    expect(projected.value[2]).toBe(before[2]);
    vi.advanceTimersByTime(5000);
    expect(projected.value[2]!.presentationColor).toBe('#112233');
    expect(projected.value[2]).not.toBe(before[2]);
    expect(projected.value[1]).toBe(before[1]);
  } finally {
    scope.stop();
    vi.useRealTimers();
  }
});

describe('clock-driven color transitions', () => {
  const start = Date.parse('2026-09-28T10:00:00Z');
  const condition: LiveCondition = {
    clock: 'current_datetime',
    left: '2026-09-28T10:00:00Z',
    timeZone: 'Europe/Moscow',
    op: 'lt',
  };
  it('switches strictly earlier-than at the following exact second', () => {
    expect(matchesLiveCondition(condition, start)).toBe(false);
    expect(matchesLiveCondition(condition, start + 999)).toBe(false);
    expect(matchesLiveCondition(condition, start + 1000)).toBe(true);
    expect(nextConditionChange(condition, start)).toBe(start + 1000);
    expect(liveColor([{ color: '#112233', condition }], undefined, start + 1000)).toBe('#112233');
  });
  it('honors date boundaries in the configured timezone and rule precedence', () => {
    const day: LiveCondition = {
      clock: 'current_date',
      left: '2026-09-29',
      timeZone: 'Europe/Moscow',
      op: 'eq',
    };
    const midnight = Date.parse('2026-09-28T21:00:00Z');
    expect(matchesLiveCondition(day, midnight - 1)).toBe(false);
    expect(matchesLiveCondition(day, midnight)).toBe(true);
    expect(nextConditionChange(day, midnight - 1)).toBe(midnight);
    expect(
      liveColor(
        [
          { color: '#112233', condition: false },
          { color: '#445566', condition: day },
        ],
        '#abcdef',
        midnight,
      ),
    ).toBe('#445566');
    expect(
      liveColor([{ color: '#445566', condition: day }], '#abcdef', midnight - 1),
    ).toBeUndefined();
  });
});

it('updates the visible color clock at its deadline without waiting for a response', () => {
  vi.useFakeTimers();
  const base = Date.parse('2026-09-28T10:00:00Z');
  vi.setSystemTime(base);
  const scope = effectScope();
  const clock = scope.run(() =>
    useLiveConditionClock([
      {
        color: '#112233',
        condition: {
          clock: 'current_datetime',
          left: '2026-09-28T10:00:05Z',
          op: 'lte',
          timeZone: 'UTC',
        },
      },
    ]),
  )!;
  vi.advanceTimersByTime(4999);
  expect(clock.value).toBe(base);
  vi.advanceTimersByTime(1);
  expect(clock.value).toBe(base + 5000);
  scope.stop();
  vi.useRealTimers();
  expect(dynamicRefreshInterval([], [{ clockDependent: true }])).toBe(1000);
});

it('invalidates root queries when an authorized RHS object changes', () => {
  expect(
    conditionDependenciesAffected(
      [
        'records',
        'Task',
        'page',
        {
          filters: [
            { field: 'name', op: 'eq', value: { $field: 'contact.name', $object: 'Contact' } },
          ],
        },
      ],
      undefined,
      { Contact: ['id'] },
    ),
  ).toBe(true);
  expect(
    conditionDependenciesAffected(
      ['records', 'Task', 'page'],
      { items: [{ presentationRules: [{ dependencies: ['Contact'] }] }] },
      { Contact: ['id'] },
    ),
  ).toBe(true);
  expect(
    conditionDependenciesAffected(['records', 'Task', 'page'], { items: [] }, { Contact: ['id'] }),
  ).toBe(false);
});

it('switches year predicates at local midnight and refreshes related expression dependencies', () => {
  const condition = {
    clock: 'current_year' as const,
    left: '2026-12-31T21:00:00Z',
    op: 'eq' as const,
    timeZone: 'Europe/Moscow',
  };
  const boundary = Date.parse('2026-12-31T21:00:00Z');
  expect(matchesLiveCondition(condition, boundary - 1)).toBe(false);
  expect(nextConditionChange(condition, boundary - 1)).toBe(boundary);
  expect(matchesLiveCondition(condition, boundary)).toBe(true);
  expect(
    conditionDependenciesAffected(
      [
        'records',
        'Task',
        'page',
        { field: 'name', op: 'eq', value: { $expr: 'upper(currentRecord.values.contact.name)' } },
      ],
      {},
      { Contact: ['id'] },
    ),
  ).toBe(true);
});
