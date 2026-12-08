import { ApiError } from '@core/http/errors';
import { validationMessageSchema } from '@core/i18n/localized-error';
import type { TranslateUi } from '@core/i18n/message-runtime';

/** The server names both the rejected input and the reason. Only labels are resolved here. */
export function pageValidation(
  error: unknown,
  translate: TranslateUi,
  fieldLabel: (key: string) => string = (key) => key,
) {
  if (!(error instanceof ApiError)) return;
  const parsed = validationMessageSchema.safeParse(error.details?.['validationMessage']);
  if (!parsed.success) return;
  const { field, key, values } = parsed.data;
  const fields: unknown = error.details?.['fields'];
  const parameters = values.map((value) =>
    Array.isArray(fields) &&
    fields.every((item): item is string => typeof item === 'string') &&
    value === fields.join(', ')
      ? fields.map(fieldLabel).join(', ')
      : value,
  );
  const description = translate(key, ...parameters);
  return { field, description: description === key ? error.message : description };
}
