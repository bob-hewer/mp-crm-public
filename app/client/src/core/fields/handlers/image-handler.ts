import type { FieldHandler } from '../contracts';
import { FieldInputError } from '../contracts';
import { imageSchema } from '../image';
export class ImageHandler implements FieldHandler {
  toInput(value: unknown): string {
    return value == null ? '' : JSON.stringify(value);
  }
  fromInput(input: string | boolean): unknown {
    if (input === '') return null;
    try {
      return imageSchema.parse(JSON.parse(String(input)));
    } catch {
      throw new FieldInputError('invalidValue');
    }
  }
  format(): string {
    return '';
  }
}
