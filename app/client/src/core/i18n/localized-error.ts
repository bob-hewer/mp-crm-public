import { z } from 'zod';
import { translateUi } from './ui-text';

export const validationMessageSchema = z.object({
  key: z.string(),
  values: z.array(z.union([z.string(), z.number()])),
  row: z.number().int().nullable(),
  field: z.string().nullable(),
});

export type ValidationMessage = z.infer<typeof validationMessageSchema>;

export function formatValidationMessage(message: ValidationMessage): string {
  const text = translateUi(message.key, ...message.values);
  if (message.row === null) return text;
  return message.field === null
    ? translateUi('importErrorAtRow', message.row, text)
    : translateUi('importErrorAtField', message.row, message.field, text);
}

export class LocalizedError extends Error {
  constructor(
    readonly labelKey: string,
    readonly values: Record<string, string> = {},
  ) {
    super(labelKey);
  }

  format(translate: (key: string) => string) {
    return translate(this.labelKey).replace(
      /\{(\w+)\}/g,
      (original: string, key: string) => this.values[key] ?? original,
    );
  }
}
