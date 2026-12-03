import { expect, it } from 'vitest';
import { aggregateSupports } from '@core/presentation/aggregate';

it('accepts titles, booleans and collections for counting; orders text and dates; sums numbers', () => {
  for (const type of ['short_text', 'boolean', 'string_array', 'datetime'])
    expect(aggregateSupports('count', type)).toBe(true);
  for (const operation of ['min', 'max'] as const) {
    expect(aggregateSupports(operation, 'short_text')).toBe(true);
    expect(aggregateSupports(operation, 'date')).toBe(true);
    expect(aggregateSupports(operation, 'string_array')).toBe(false);
  }
  expect(aggregateSupports('sum', 'short_text')).toBe(false);
  expect(aggregateSupports('avg', 'date')).toBe(false);
  expect(aggregateSupports('sum', 'currency')).toBe(true);
});
