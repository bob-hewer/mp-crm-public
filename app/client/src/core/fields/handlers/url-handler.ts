import { TextHandler } from './text-handler';
import { FieldInputError, type FieldContext } from '../contracts';
export function safeWebUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u0020\\]/.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}
export class UrlHandler extends TextHandler {
  override fromInput(value: string | boolean, context: FieldContext): string {
    const text = super.fromInput(value, context);
    if (!safeWebUrl(text)) throw new FieldInputError('invalidUrl');
    return text;
  }
}
