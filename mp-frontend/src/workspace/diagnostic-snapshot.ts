import type { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import type { DiagnosticEvent } from '../diagnostics'
import settings from '../../resources/i18n/en/settings.json'
import { describeIssue, feedbackLabels, limits, messages } from '../ui/feedback/messages'
import { localizedFieldCaption, type Schema } from './schema'

export const outcomes = new Set([
  ...Object.keys(limits),
  'denied', 'conflict', 'unknown', 'failed', 'invalid', 'unavailable', 'httpBatchChanged', 'httpRecordTooLarge',
  'httpRejected', 'httpUnknown', 'skipped', 'handler_failed', 'permanent_failure', 'retry_exhausted', 'repair_pending', 'lease_expired',
])

const storedReason = z.object({
  row: z.int().positive().optional(), code: z.string(),
  environment: z.boolean().optional(),
  labels: z.object({ en: z.string(), ru: z.string() }).optional(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
})
const report = z.object({
  eventId: z.guid(), truncated: z.boolean().optional(), additional: z.int().nonnegative().optional(),
  reasons: storedReason.array(),
})
export const history = report.array().max(50)
export type Report = z.infer<typeof report>
export function explainReason({ code, params, environment }: Report['reasons'][number], locale: 'en' | 'ru', translate: (id: string) => string) {
  if (environment) return translate('environment.' + code)
  if (outcomes.has(code) && !params) return translate('operations.reason.' + code)
  return describeIssue({ code, params }, feedbackLabels(locale))
}

type Reason = DiagnosticEvent['reasons'][number]

// Snapshot only public constraints for this reason. Do not copy the target,
// submitted data or arbitrary message arguments into the history.
function parameters({ code, message: { params } }: Reason): z.infer<typeof storedReason>['params'] {
  if (!params) return
  if (code === 'invalid_when' && typeof params.message === 'string') return { message: params.message }
  if (code === 'invalid_phone' && typeof params.reason === 'string' &&
      ['INVALID_COUNTRY', 'TOO_SHORT', 'TOO_LONG', 'INVALID_LENGTH'].includes(params.reason)) return { reason: params.reason }
  if (code === 'value_out_of_range' || code === 'length_out_of_range') {
    return Object.fromEntries(Object.entries(params).filter((item): item is [string, number] =>
      ['min', 'max'].includes(item[0]) && typeof item[1] === 'number'))
  }
  if (!Object.hasOwn(limits, code)) return
  const key = limits[code as keyof typeof limits]
  const value = params[key]
  if (typeof value === 'number' || typeof value === 'string' &&
      (code === 'currency' ? /^[A-Z]{3}$/.test(value) : /^-?\d+(\.\d+)?$/.test(value))) return { [key]: value }
}

function captions(reason: Reason, client: QueryClient | undefined, subject?: string) {
  if (reason.label) return { en: reason.label, ru: reason.label }
  const { scope, objectKey, path: [key] } = reason.target
  if (scope !== 'record' || !objectKey || !key || !subject) return
  const schema = client?.getQueryData<Schema>(['crm', 'schema', subject, objectKey])
  if (!schema || !Object.hasOwn(schema.fields, key)) return
  const settings = schema.fields[key].settings
  const translations = settings?.translations
  const label = settings?.label
  const caption = (locale: string) => {
    const translated = translations && typeof translations === 'object' && !Array.isArray(translations) ? translations[locale] : undefined
    return localizedFieldCaption(objectKey, key, locale, label, translated, key === schema?.tagField) ??
      (typeof label === 'string' && label !== key ? label : '')
  }
  return { en: caption('en'), ru: caption('ru') }
}

export function snapshot(event: DiagnosticEvent, client: QueryClient | undefined, subject?: string): Report {
  return {
    eventId: event.eventId, truncated: event.truncated, additional: event.additional,
    reasons: event.reasons.map(reason => {
      const { code, row } = reason
      const environment = reason.target.scope === 'environment' && Object.hasOwn(settings, 'environment.' + code)
      return {
        environment: environment || undefined, row, labels: captions(reason, client, subject), params: parameters(reason),
        code: environment || outcomes.has(code) || code === 'invalid_when' || Object.hasOwn(messages.en, code) ? code : 'invalid_value',
      }
    }),
  }
}
