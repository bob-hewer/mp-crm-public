import { describe, expect, it } from 'vitest';
import { formatDecimal } from '@core/fields/decimal-format';
import { DecimalHandler } from '@core/fields/handlers/decimal-handler';
import {
  readRollupFilter,
  writeRollupFilter,
} from '@platform/configuration/application/rollup-filter';
import { field } from './fixtures';

describe('exact numeric presentation', () => {
  it('formats currency precision with locale separators and without trailing storage zeros', () => {
    expect(formatDecimal('1000.000000000000', undefined, 'en-US', true)).toBe('1,000.00');
    expect(formatDecimal('1000.5', 3, 'ru-RU', true)).toBe('1\u00a0000,500');
    expect(formatDecimal('1000.5', 0, 'en-US', true)).toBe('1,001');
    expect(formatDecimal('12.340000', undefined, 'en-US')).toBe('12.34');
  });
  it('preserves large exact values and rounds negative halves away from zero', () => {
    expect(formatDecimal('9007199254740993.125', 2, 'en-US')).toBe('9,007,199,254,740,993.13');
    expect(formatDecimal('-1.005', 2, 'en-US')).toBe('-1.01');
    expect(formatDecimal('-0.001', 2, 'en-US')).toBe('0.00');
  });
  it.each([
    ['USD', '-1234.5', '-$1,234.50'],
    ['USD', '0.0000', '$0.00'],
    ['EUR', '0.01', '0.01 €'],
    ['RUB', '10000', '10,000.00 ₽'],
    ['GBP', '3.5', '3.50 GBP'],
  ])('formats %s at its exact stored scale', (currency, value, expected) => {
    const descriptor = field('amount', 'currency', {
      resultType: 'currency',
      config: { currency },
    });
    expect(
      new DecimalHandler().format(value, { field: descriptor, locale: 'en-US', timeZone: 'UTC' }),
    ).toBe(expected);
  });
  it.each(['currency', 'lookup', 'rollup'])('uses projected currency settings for %s', (type) => {
    const handler = new DecimalHandler();
    const descriptor = field('total', type, {
      computed: type !== 'currency',
      resultType: 'currency',
      config: { precision: 3, currency: 'RUB' },
    });
    expect(handler.format('12.5', { field: descriptor, locale: 'en-US', timeZone: 'UTC' })).toBe(
      '12.500 ₽',
    );
    expect(handler.fromInput('12.500')).toBe('12.500');
  });
});

describe('typed rollup filter values', () => {
  it.each([
    'status == "paid"',
    'start >= dateValue("2026-09-20")',
    'at < datetimeValue("2026-09-20T09:00:00Z")',
    'duration >= durationValue(3600)',
    'labels == ["paid", "review"]',
  ])('round-trips %s', (source) => {
    const tree = readRollupFilter(source);
    expect(readRollupFilter(writeRollupFilter(tree))).toEqual(tree);
  });
});
