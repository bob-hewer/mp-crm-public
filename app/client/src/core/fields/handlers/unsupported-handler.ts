import { FieldInputError, type FieldHandler } from '../contracts';
export class UnsupportedHandler implements FieldHandler {
  toInput(): string {
    return '';
  }
  fromInput(): never {
    throw new FieldInputError('unsupportedType');
  }
  format(value: unknown): string {
    return value === null || value === undefined ? '' : JSON.stringify(value);
  }
}
