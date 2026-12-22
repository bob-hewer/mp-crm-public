import { setupI18n } from '@lingui/core'
import { compileCatalog } from '../../i18n-catalog'
import en from '../../../resources/i18n/en/feedback.json'
import ru from '../../../resources/i18n/ru/feedback.json'
import type { RecordRequestError } from '../../records'

export const messages = { en, ru: ru satisfies typeof en }
const catalogs = { en: compileCatalog(en), ru: compileCatalog(ru) }
export type FeedbackLabels = (key: keyof typeof en, params?: Record<string, string | number>) => string

export function feedbackLabels(locale: keyof typeof messages): FeedbackLabels {
  const i18n = setupI18n({ locale, messages: catalogs })
  return (key, params) => i18n._(key, params)
}

const limits = {
  min_length: 'minLength', max_length: 'maxLength', min_items: 'minItems', max_items: 'maxItems',
  min: 'min', max: 'max', precision: 'precision', currency: 'currency',
} as const
const columnCodes = [
  'kanban_entry', 'kanban_exit', 'kanban_transition', 'pipeline_entry', 'pipeline_exit', 'pipeline_transition', 'invalid_condition',
] as const
export function isColumnIssue(issue: RecordRequestError['issues'][number]) {
  return columnCodes.some(code => code === issue.code)
}

const codes = [
  'required', 'not_nullable', 'invalid_value', 'invalid_integer', 'integer_range', 'invalid_decimal',
  'incomplete_value', 'invalid_currency', 'duration_range', 'invalid_email', 'invalid_phone', 'invalid_url',
  'invalid_boolean', 'invalid_text', 'expected_array', 'missing_attribute', 'unknown_option', 'option_unavailable',
  'duplicate_option', 'duplicate_attachment',
  'not_editable', 'relation_filtered', 'resource_category_wip', 'resource_category_kind', 'task_performer_wip',
  'task_pipeline_reopen', 'task_open_subtasks', ...columnCodes,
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

export type FieldAddress = {
  object: string
  id: string
  field?: string
  attributes?: string[]
  fieldLabel?: (field: string) => string | undefined
}

// A submitted change may fail a check on a different field or record.
// Only the explicitly addressed cause connects that check to this input.
export function fieldFeedback(issues: RecordRequestError['issues'], address: FieldAddress, t: FeedbackLabels,
  defaultSeverity: 'warning' | 'error' = 'error') {
  const sameRecord = (item: { id?: string; object?: string }) =>
    (!item.id || item.id === address.id) && (!item.object || item.object === address.object)
  const matches = (item: { id?: string; object?: string; field?: string; attribute?: string }) =>
    sameRecord(item) && (!!address.field && item.field === address.field ||
      address.attributes?.some(key => key === item.field || key === item.attribute))
  const errors: string[] = []
  const warnings: string[] = []
  for (const item of issues) {
    const direct = matches(item)
    if (!direct && !item.causedBy?.some(matches)) continue
    // Never use a raw field key, a foreign ID or a private rule name as a caption.
    const caption = !direct && sameRecord(item) && item.field && address.fieldLabel?.(item.field)
    const message = describeIssue(item, t)
    const text = direct ? message : (caption || t('relatedCheck')) + ' · ' + message
    if ((item.severity ?? defaultSeverity) === 'warning') warnings.push(text)
    else errors.push(text)
  }
  return { issue: errors.join(' ') || undefined, warning: warnings.join(' ') || undefined }
}
