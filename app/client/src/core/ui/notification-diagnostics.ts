import { translateUi } from '@core/i18n/ui-text';
import type { ErrorPresentation } from '@core/http/errors';
import { ApiError, ContractError } from '@core/http/errors';
import { appVersion } from '@core/runtime/app-version';
import { z } from 'zod';
import {
  formatValidationMessage,
  LocalizedError,
  type ValidationMessage,
  validationMessageSchema,
} from '@core/i18n/localized-error';

export interface DiagnosticContext {
  objectKey?: string;
  recordId?: string;
}
export function localizedValidationReason(value: unknown): string | undefined {
  if (!(value instanceof ApiError)) return;
  const message = validationMessageSchema.safeParse(value.details?.['validationMessage']);
  return message.success && translateUi(message.data.key) !== message.data.key
    ? formatValidationMessage(message.data)
    : undefined;
}

export const diagnosticValidationMessages = z
  .array(
    validationMessageSchema.extend({
      key: z.string().regex(/^apiValidation[A-Za-z]{1,60}$/),
      values: z.tuple([]),
      row: z.null(),
      field: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/)
        .nullable(),
    }),
  )
  .max(15);

function validationMessages(value: unknown): ValidationMessage[] {
  if (!(value instanceof ApiError)) return [];
  const parsed = z
    .array(validationMessageSchema)
    .max(15)
    .safeParse(value.details?.['validationMessages']);
  return parsed.success ? parsed.data : [];
}

export function localizedValidationIssues(value: unknown) {
  return validationMessages(value).map(({ field, key }) => {
    const text = translateUi(key);
    return { field, text: text === key ? translateUi('apiValidationGeneral') : text };
  });
}

export function formatDiagnosticValidation(message: ValidationMessage): string {
  const text = translateUi(message.key);
  const reason =
    text === message.key ? translateUi('apiValidationGeneral') : formatValidationMessage(message);
  return message.field && message.row === null
    ? translateUi('apiValidationAtField', message.field, reason)
    : reason;
}

export function validationReasons(value: unknown): string[] {
  const localized = localizedValidationReason(value);
  return localized ? [localized] : validationMessages(value).map(formatDiagnosticValidation);
}

/** Preserve existing diagnostic output, including for servers without localized details. */
function diagnosticValidationReasons(value: unknown): string[] {
  const reasons =
    value instanceof ApiError && value.code === 'VALIDATION_FAILED'
      ? value.details?.['validationReasons']
      : undefined;
  return Array.isArray(reasons)
    ? reasons
        .filter(
          (reason): reason is string =>
            typeof reason === 'string' && reason.length > 0 && reason.length <= 512,
        )
        .slice(0, 15)
    : [];
}

export function notificationLabel(code: string, part: 'title' | 'description'): string {
  const key = `error.${code}.${part}`;
  const label = translateUi(key);
  return label === key ? translateUi(`error.E999.${part}`) : label;
}

function humanCode(value: unknown): string {
  if (value instanceof ApiError && value.presentation) return value.presentation.humanCode;
  if (value instanceof ContractError) return 'E602';
  if (value instanceof ApiError && value.status > 0) {
    const codes: Record<number, string> = {
      400: 'W201',
      401: 'E101',
      403: 'W102',
      404: 'W401',
      409: 'W301',
      413: 'W403',
      422: 'W201',
      429: 'W103',
      500: 'E999',
      502: 'E504',
      503: 'E501',
      504: 'E505',
    };
    return codes[value.status] ?? (value.status >= 500 ? 'E999' : 'W402');
  }
  if (value instanceof ApiError && value.code === 'NETWORK_ERROR') return 'E601';
  return typeof value === 'string' || value instanceof LocalizedError ? 'W299' : 'E604';
}

export function publicErrorDescription(value: unknown): string {
  if (value instanceof LocalizedError) return value.format(translateUi);
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 2000);
  return validationReasons(value).join('\n') || notificationLabel(humanCode(value), 'description');
}

export function jobFailureDescription(code: string | null): string {
  const key = `jobFailure_${code ?? ''}`;
  const label = translateUi(key);
  return label === key ? translateUi('jobFailureGeneric') : label;
}

export function notificationPresentation(value: unknown): ErrorPresentation {
  const code = humanCode(value);
  return {
    humanCode: code,
    title: notificationLabel(code, 'title'),
    description: publicErrorDescription(value),
    severity: value instanceof ApiError ? (value.presentation?.severity ?? 'error') : 'error',
  };
}

/** Explicit allowlist: never serialize the exception, request, URL, details or values. */
export function notificationDiagnostics(
  value: unknown,
  presentation: ErrorPresentation,
  timestamp: string,
  context: DiagnosticContext,
): string {
  const reasons = diagnosticValidationReasons(value);
  const messages = diagnosticValidationMessages.safeParse(validationMessages(value)).data ?? [];
  return JSON.stringify(
    {
      code: presentation.humanCode,
      ...(reasons.length ? { validationReasons: reasons } : {}),
      ...(messages.length ? { validationMessages: messages } : {}),
      ...(value instanceof ApiError ? { errorCode: value.code } : {}),
      ...(value instanceof ApiError || value instanceof ContractError
        ? { httpStatus: value.status }
        : {}),
      ...(value instanceof Error ? { errorType: value.name } : {}),
      version: appVersion,
      timestamp,
      ...(value instanceof ApiError && value.correlationId
        ? { requestId: value.correlationId }
        : {}),
      ...(context.objectKey && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(context.objectKey)
        ? { objectKey: context.objectKey }
        : {}),
      ...(context.recordId &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(context.recordId)
        ? { recordId: context.recordId }
        : {}),
    },
    null,
    2,
  );
}
