import { FieldInputError, type FieldContext, type FieldHandler } from '../contracts';
import {
  formatPhone,
  initialPhoneDefaults,
  normalizeEmail,
  normalizePhone,
  phoneSettings,
  type PhoneDefaults,
} from '../contact-values';

export class ContactHandler implements FieldHandler {
  constructor(
    private readonly kind: 'email' | 'phone',
    private readonly multiple = false,
    private readonly defaults: () => PhoneDefaults = () => initialPhoneDefaults,
  ) {}
  toInput(value: unknown): string {
    if (this.multiple)
      return Array.isArray(value)
        ? JSON.stringify(value)
        : value == null
          ? '[]'
          : JSON.stringify([value]);
    return typeof value === 'string' ? value : '';
  }
  fromInput(value: string | boolean, context: FieldContext): string | string[] {
    if (typeof value !== 'string')
      throw new FieldInputError(this.multiple ? 'invalidArray' : 'invalidValue');
    const normalize = (input: unknown) => {
      if (typeof input !== 'string')
        throw new FieldInputError(this.multiple ? 'invalidArray' : 'invalidValue');
      const result =
        this.kind === 'email'
          ? normalizeEmail(input)
          : normalizePhone(
              input,
              phoneSettings(context.field.config, this.defaults()).defaultCountry,
            );
      const min = context.field.config['minLength'];
      const max = context.field.config['maxLength'];
      if (
        (typeof min === 'number' && result.length < min) ||
        (typeof max === 'number' && result.length > max)
      )
        throw new FieldInputError('invalidLength');
      return result;
    };
    if (!this.multiple) return normalize(value);
    let list: unknown;
    try {
      list = JSON.parse(value);
    } catch {
      throw new FieldInputError('invalidArray');
    }
    if (!Array.isArray(list)) throw new FieldInputError('invalidArray');
    const min = context.field.config['minItems'];
    const max = context.field.config['maxItems'];
    if (
      (typeof min === 'number' && list.length < min) ||
      (typeof max === 'number' && list.length > max)
    )
      throw new FieldInputError('invalidLength');
    return list.map(normalize);
  }
  format(value: unknown, context: FieldContext): string {
    const format = (item: unknown) =>
      this.kind === 'phone'
        ? formatPhone(item, phoneSettings(context.field.config, this.defaults()).displayFormat)
        : typeof item === 'string'
          ? item
          : '';
    return this.multiple && Array.isArray(value) ? value.map(format).join(', ') : format(value);
  }
}
