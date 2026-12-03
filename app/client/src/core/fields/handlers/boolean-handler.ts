import { fieldTextForLocale } from '@core/i18n/ui-text';
import { FieldInputError, type FieldHandler, type FieldContext } from '../contracts';
type BooleanSettings = { config?: Readonly<Record<string, unknown>> };
export function booleanMode(field: BooleanSettings): 'select' | 'checkbox' | 'switch' {
  const mode = field.config?.['displayMode'];
  return mode === 'checkbox' || mode === 'switch' ? mode : 'select';
}
export function booleanNullable(field: BooleanSettings): boolean {
  return booleanMode(field) === 'select' && field.config?.['nullable'] !== false;
}
export class BooleanHandler implements FieldHandler {
  toInput(value: unknown, context: FieldContext): string | boolean {
    if (typeof value === 'boolean') return value;
    return booleanNullable(context.field) ? '' : false;
  }
  fromInput(value: string | boolean, context: FieldContext): boolean | null {
    if (value === '' && booleanNullable(context.field) && !context.field.required) return null;
    if (typeof value !== 'boolean') throw new FieldInputError('invalidBoolean');
    return value;
  }
  format(value: unknown, context: FieldContext): string {
    if (typeof value !== 'boolean') return '';
    return fieldTextForLocale(context.locale, value ? 'yes' : 'no');
  }
}
