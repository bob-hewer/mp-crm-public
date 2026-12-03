import { FieldInputError, type FieldContext, type FieldHandler } from '../contracts';
import currencies from '@resources/forms/FieldEditor/currencies.json';
import { formatDecimal } from '../decimal-format';
export class DecimalHandler implements FieldHandler {
  toInput(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }
  fromInput(value: string | boolean): string {
    if (typeof value !== 'string') throw new FieldInputError('invalidDecimal');
    const text = value.trim().replace(',', '.');
    if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw new FieldInputError('invalidDecimal');
    return text; // Preserve decimal text. Never route money through Number/parseFloat.
  }
  format(value: unknown, context: FieldContext): string {
    return formatDecimalField(value, context.field, context.locale);
  }
}

export function formatDecimalField(
  value: unknown,
  field: FieldContext['field'],
  locale: string,
): string {
  if (typeof value !== 'string') return '';
  const currency = field.config['currency'];
  const text = formatDecimal(
    value,
    field.config['precision'],
    locale,
    field.resultType === 'currency',
  );
  if (!text || field.resultType !== 'currency' || typeof currency !== 'string') return text;
  const unit = currencies.find((option) => option.code === currency);
  if (unit?.prefix)
    return text.startsWith('-') ? '-' + unit.symbol + text.slice(1) : unit.symbol + text;
  return text + ' ' + (unit?.symbol ?? currency);
}
