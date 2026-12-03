import type { FieldHandler } from '../contracts';
import { FieldInputError } from '../contracts';

export class RichTextHandler implements FieldHandler {
  toInput(value: unknown): string {
    return value == null ? '' : JSON.stringify(value);
  }
  fromInput(input: string | boolean): unknown {
    if (input === '') return null;
    try {
      const value: unknown = JSON.parse(String(input));
      if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'doc')
        throw new Error('document');
      return value;
    } catch {
      throw new FieldInputError('invalidRichText');
    }
  }
  format(value: unknown): string {
    function text(node: unknown): string {
      if (!node || typeof node !== 'object') return '';
      if ('text' in node && typeof node.text === 'string') return node.text;
      return 'content' in node && Array.isArray(node.content)
        ? node.content.map(text).join(' ')
        : '';
    }
    return text(value);
  }
}
