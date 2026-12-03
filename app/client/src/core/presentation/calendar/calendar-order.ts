import { Temporal } from 'temporal-polyfill';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { compareDecimals } from '@core/fields/decimal-order';
import { enumOptions } from '@core/fields/handlers/enum-handler';

/** Compile the field comparator once per sort, keeping missing values last in both directions. */
export function calendarValueOrder(field: FieldDescriptor | undefined, direction: 'asc' | 'desc') {
  const type = field?.resultType ?? field?.type;
  const options = enumOptions(field?.config ?? {}).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const ranks = new Map(options.map((option, index) => [option.key, index]));
  const normalize = (value: unknown): string | number | boolean | null => {
    if (value === undefined || value === null) return null;
    if (type === 'decimal' || type === 'currency')
      return typeof value === 'string' && value.length <= 256 && /^-?\d+(?:\.\d+)?$/.test(value)
        ? value
        : null;
    if (type === 'integer' || type === 'duration')
      return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
    if (type === 'boolean') return typeof value === 'boolean' ? value : null;
    return typeof value === 'string' ? value : null;
  };
  return (left: unknown, right: unknown): number => {
    const a = normalize(left),
      b = normalize(right);
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    let order: number;
    if (type === 'decimal' || type === 'currency') order = compareDecimals(String(a), String(b));
    else if (type === 'datetime') order = Temporal.Instant.compare(String(a), String(b));
    else if (type === 'date') order = Temporal.PlainDate.compare(String(a), String(b));
    else if (type === 'enum') {
      order = (ranks.get(String(a)) ?? options.length) - (ranks.get(String(b)) ?? options.length);
      order ||= String(a).localeCompare(String(b));
    } else order = a < b ? -1 : a > b ? 1 : 0;
    return direction === 'desc' ? -order : order;
  };
}
