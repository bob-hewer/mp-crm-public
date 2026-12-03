import { expect, it, vi } from 'vitest';
import { formatDecimal } from '@core/fields/decimal-format';
import { formatLocalDate } from '@core/fields/temporal-format';

it('reuses decimal formatters without losing exact digits or locale separators', () => {
  const Native = Intl.NumberFormat;
  const number = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (...args) {
    return new Native(...args);
  });
  try {
    for (let index = 0; index < 200; index++)
      expect(formatDecimal('9007199254740993.995', 2, 'de-DE')).toBe('9.007.199.254.740.994,00');
    expect(number).toHaveBeenCalledTimes(2);
    expect(formatDecimal('-0.004', 2, 'de-DE')).toBe('0,00');
  } finally {
    number.mockRestore();
  }
});
it('prepares month names once per locale and style', () => {
  const Native = Intl.DateTimeFormat;
  const date = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (...args) {
    return new Native(...args);
  });
  try {
    for (let index = 0; index < 200; index++)
      expect(formatLocalDate('2026-10-18', 'dd mmmm yyyy', 'en-GB')).toBe('18 October 2026');
    expect(date).toHaveBeenCalledOnce();
  } finally {
    date.mockRestore();
  }
});
