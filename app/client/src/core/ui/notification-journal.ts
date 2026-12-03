import { z } from 'zod';
import { diagnosticValidationMessages } from './notification-diagnostics';

const key = 'mp-crm.notification-diagnostics.v1';
const diagnostic = z.object({
  code: z.string().regex(/^[EW]\d{3}$/),
  validationReasons: z.array(z.string().min(1).max(512)).max(15).optional(),
  validationMessages: diagnosticValidationMessages.optional(),
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,99}$/)
    .optional(),
  httpStatus: z.number().int().min(0).max(599).optional(),
  errorType: z
    .enum([
      'Error',
      'TypeError',
      'RangeError',
      'SyntaxError',
      'ReferenceError',
      'ApiError',
      'ContractError',
      'DOMException',
    ])
    .optional(),
  version: z.string().max(100),
  timestamp: z.string().datetime(),
  requestId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,100}$/)
    .optional(),
  objectKey: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/)
    .optional(),
  recordId: z.string().uuid().optional(),
});
const item = z.object({ diagnostic, repeats: z.number().int().positive() });
export function readNotificationJournal() {
  try {
    const parsed = z
      .array(item)
      .max(100)
      .safeParse(JSON.parse(sessionStorage.getItem(key) ?? '[]'));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}
export function writeNotificationJournal(entries: { diagnostics: string; repeats: number }[]) {
  try {
    const values = entries.slice(0, 100).flatMap((entry) => {
      if (!entry.diagnostics) return [];
      const parsed = diagnostic.safeParse(JSON.parse(entry.diagnostics));
      return parsed.success ? [{ diagnostic: parsed.data, repeats: entry.repeats }] : [];
    });
    if (values.length) sessionStorage.setItem(key, JSON.stringify(values));
    else sessionStorage.removeItem(key);
  } catch {
    // Diagnostics must never prevent the original operation or error from being shown.
  }
}
