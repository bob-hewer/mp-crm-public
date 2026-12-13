import { setupI18n } from '@lingui/core'
import en from '../../../resources/i18n/en/feedback.json'
import ru from '../../../resources/i18n/ru/feedback.json'
import type { RecordRequestError } from '../../records'

export const messages = { en, ru: ru satisfies typeof en }
export type FeedbackLabels = (key: keyof typeof en, params?: Record<string, string | number>) => string

export function feedbackLabels(locale: keyof typeof messages): FeedbackLabels {
  const i18n = setupI18n({ locale, messages })
  return (key, params) => i18n._(key, params)
}

const limits = {
  min_length: 'minLength', max_length: 'maxLength', min_items: 'minItems', max_items: 'maxItems',
  min: 'min', max: 'max', precision: 'precision', currency: 'currency',
} as const
const codes = [
  'required', 'not_nullable', 'invalid_value', 'invalid_integer', 'integer_range', 'invalid_decimal',
  'incomplete_value', 'invalid_currency', 'duration_range', 'invalid_email', 'invalid_phone', 'invalid_url',
  'invalid_boolean', 'invalid_text', 'expected_array', 'missing_attribute', 'unknown_option', 'option_unavailable', 'duplicate_attachment',
  'not_editable', 'relation_filtered',
] as const

// Display only the specific parameter authorized by the diagnostic code. Never
// render the command's top-level error message, which can include record IDs.
export function describeIssue(issue: Pick<RecordRequestError['issues'][number], 'code' | 'params'>, t: FeedbackLabels) {
  const { code, params } = issue
  if (code === 'invalid_phone') {
    switch (params?.reason) {
      case 'INVALID_COUNTRY': return t('phoneUnknownCode')
      case 'TOO_SHORT': return t('phoneTooShort')
      case 'TOO_LONG': return t('phoneTooLong')
      case 'INVALID_LENGTH': return t('phoneLength')
    }
  }
  if (code === 'invalid_when' && typeof params?.message === 'string' && params.message.trim()) return params.message
  if (Object.hasOwn(limits, code)) {
    const key = code as keyof typeof limits
    const name = limits[key]
    const value = params?.[name]
    if (typeof value === 'string' || typeof value === 'number') return t(key, { [name]: value })
  }
  return t(codes.find(item => item === code) ?? 'invalid_value')
}
