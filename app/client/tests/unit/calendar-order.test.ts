import { expect, it } from 'vitest';
import { calendarValueOrder } from '@core/presentation/calendar/calendar-order';
import { field } from './fixtures';
it('orders money exactly beyond Number precision and places nulls last', () => {
  const money = field('amount', 'currency', { resultType: 'decimal' });
  const values = [
    '100.00',
    '9.00',
    '20.00',
    '9007199254740993.01',
    '9007199254740993.00',
    null,
    '-0.01',
  ];
  expect([...values].sort(calendarValueOrder(money, 'asc'))).toEqual([
    '-0.01',
    '9.00',
    '20.00',
    '100.00',
    '9007199254740993.00',
    '9007199254740993.01',
    null,
  ]);
  expect([...values].sort(calendarValueOrder(money, 'desc'))).toEqual([
    '9007199254740993.01',
    '9007199254740993.00',
    '100.00',
    '20.00',
    '9.00',
    '-0.01',
    null,
  ]);
});
it('uses enum order and compares zoned instants including microseconds', () => {
  expect(
    ['done', 'new'].sort(
      calendarValueOrder(
        field('status', 'enum', {
          resultType: 'enum',
          config: {
            options: [
              { key: 'new', label: 'New' },
              { key: 'done', label: 'Done' },
            ],
          },
        }),
        'asc',
      ),
    ),
  ).toEqual(['new', 'done']);
  const order = calendarValueOrder(field('at', 'datetime', { resultType: 'datetime' }), 'asc');
  expect(order('2026-10-01T09:00:00+03:00', '2026-10-01T07:00:00Z')).toBe(-1);
  expect(order('2026-10-01T07:00:00.000001Z', '2026-10-01T07:00:00.000002Z')).toBe(-1);
});
