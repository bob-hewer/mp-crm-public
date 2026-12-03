import { FieldInputError, type FieldHandler, type FieldContext } from '../contracts';
import { UrlHandler } from './url-handler';
export class ArrayHandler implements FieldHandler {
  toInput(value: unknown): string {
    return Array.isArray(value) ? JSON.stringify(value) : '[]';
  }
  fromInput(value: string | boolean, context?: FieldContext): string[] {
    if (typeof value !== 'string') throw new FieldInputError('invalidArray');
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new FieldInputError('invalidArray');
    }
    if (!Array.isArray(parsed) || !parsed.every((item: unknown) => typeof item === 'string'))
      throw new FieldInputError('invalidArray');
    if (context?.field.type === 'multi_url')
      for (const item of parsed) new UrlHandler().fromInput(item, context);
    return parsed;
  }
  format(value: unknown): string {
    return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
      ? value.join(', ')
      : '';
  }
}
