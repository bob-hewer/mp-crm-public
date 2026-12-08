import { ApiError } from '@core/http/errors';
import { validationMessageSchema } from '@core/i18n/localized-error';
import type { TranslateUi } from '@core/i18n/message-runtime';

export function serverValidationMessages(error: unknown) {
  if (!(error instanceof ApiError)) return [];
  const parsed = validationMessageSchema.safeParse(error.details?.['validationMessage']);
  const list = validationMessageSchema.array().safeParse(error.details?.['validationMessages']);
  return parsed.success ? [parsed.data] : list.success ? list.data : [];
}

/** The server names both the rejected input and the reason. Only labels are resolved here. */
export function pageValidationIssues(
  error: unknown,
  translate: TranslateUi,
  fieldLabel: (key: string) => string = (key) => key,
) {
  if (!(error instanceof ApiError)) return [];
  const messages = serverValidationMessages(error);
  const fields: unknown = error.details?.['fields'];
  return messages.map(({ field, key, values }) => {
    const parameters = values.map((value) =>
      Array.isArray(fields) &&
      fields.every((item): item is string => typeof item === 'string') &&
      value === fields.join(', ')
        ? fields.map(fieldLabel).join(', ')
        : value,
    );
    const description = translate(key, ...parameters);
    return { field, description: description === key ? error.message : description };
  });
}

export function pageValidation(...args: Parameters<typeof pageValidationIssues>) {
  return pageValidationIssues(...args)[0];
}
