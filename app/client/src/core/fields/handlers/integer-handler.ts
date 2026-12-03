import { FieldInputError, type FieldHandler, type FieldContext } from '../contracts';
export class IntegerHandler implements FieldHandler {
  toInput(value: unknown): string {
    return typeof value === 'number' ? String(value) : '';
  }
  fromInput(value: string | boolean, context: FieldContext): number {
    if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim()))
      throw new FieldInputError('invalidInteger');
    const number = Number(value.trim());
    if (!Number.isSafeInteger(number)) throw new FieldInputError('invalidInteger');
    const { min, max } = context.field.config;
    if ((typeof min === 'number' && number < min) || (typeof max === 'number' && number > max))
      throw new FieldInputError('invalidRange');
    return number;
  }
  format(value: unknown, context: FieldContext): string {
    const integer = typeof value === 'string' && /^-?\d+$/.test(value) ? BigInt(value) : value;
    return typeof integer === 'number' || typeof integer === 'bigint'
      ? new Intl.NumberFormat(context.locale, { maximumFractionDigits: 0 }).format(integer)
      : '';
  }
}
