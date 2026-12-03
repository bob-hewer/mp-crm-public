import { datePattern, formatLocalDate, relativeDate } from '../temporal-format';
import { Temporal } from 'temporal-polyfill';
import { FieldInputError, type FieldContext, type FieldHandler } from '../contracts';
export function effectiveZone(zone: string): string {
  return zone === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone;
}
export class TemporalHandler implements FieldHandler {
  constructor(private readonly mode: 'date' | 'datetime') {}
  toInput(value: unknown, context: FieldContext): string {
    if (typeof value !== 'string') return '';
    try {
      return this.mode === 'date'
        ? Temporal.PlainDate.from(value).toString()
        : Temporal.Instant.from(value)
            .toZonedDateTimeISO(effectiveZone(context.timeZone))
            .toPlainDateTime()
            .toString();
    } catch {
      throw new FieldInputError('invalidDate');
    }
  }
  fromInput(value: string | boolean, context: FieldContext): string {
    if (typeof value !== 'string' || !value) throw new FieldInputError('invalidDate');
    try {
      if (this.mode === 'date') return Temporal.PlainDate.from(value).toString();
      const local = Temporal.PlainDateTime.from(value);
      return local
        .toZonedDateTime(effectiveZone(context.timeZone), { disambiguation: 'reject' })
        .toInstant()
        .toString();
    } catch {
      throw new FieldInputError('invalidDate');
    }
  }
  format(value: unknown, context: FieldContext): string {
    if (typeof value !== 'string') return '';
    try {
      if (context.field.config['relativeDisplay'] === true)
        return relativeDate(
          value,
          this.mode === 'date',
          context.locale,
          effectiveZone(context.timeZone),
        );
      return formatLocalDate(
        context.allDay ? this.toInput(value, context).slice(0, 10) : this.toInput(value, context),
        datePattern(context.field.config, this.mode === 'date' || context.allDay === true),
        context.locale,
      );
    } catch {
      return value;
    }
  }
}
