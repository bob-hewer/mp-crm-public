import { fieldTextForLocale } from '@core/i18n/ui-text';
import { IntegerHandler } from './integer-handler';
import { FieldInputError, type FieldContext } from '../contracts';
export class DurationHandler extends IntegerHandler {
  override fromInput(value: string | boolean, context: FieldContext): number {
    const number = super.fromInput(value, context);
    if (number < 0 || number > 315576000) throw new FieldInputError('invalidRange');
    return number;
  }
  override format(value: unknown, context?: FieldContext): string {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string' || !/^\d+(?:\.\d+)?$/.test(text)) return '';
    const seconds = BigInt(text.split('.')[0]!);
    const days = seconds / 86400n;
    if (context?.allDay === true)
      return new Intl.NumberFormat(context.locale, {
        style: 'unit',
        unit: 'day',
        unitDisplay: 'short',
        useGrouping: false,
      }).format(days);
    if (context?.allDay === false)
      return new Intl.DateTimeFormat(context.locale, {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: 'UTC',
      }).format(new Date(Number(seconds % 86400n) * 1000));
    const hours = (seconds % 86400n) / 3600n;
    const minutes = (seconds % 3600n) / 60n;
    return fieldTextForLocale(
      context?.locale ?? 'ru',
      'durationDaysHoursMinutes',
      days,
      hours,
      minutes,
    );
  }
}
