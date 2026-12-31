import { installationMessage } from '../../i18n'
import type { LocaleContext, MessageArg } from '../../message-ref'
import en from '../../../resources/i18n/en/feedback.json'
import ru from '../../../resources/i18n/ru/feedback.json'
import type { RecordRequestError } from '../../records'

export const messages = { en, ru: ru satisfies typeof en }
type Key = keyof typeof en
type Reason = { kind: 'message'; key: Key; params?: Record<string, string | number> }
export type FeedbackLabels = (key: Key, params?: Record<string, MessageArg>, label?: LocaleContext['label']) => string

export function feedbackLabels(locale: keyof typeof messages): FeedbackLabels {
  return (key, params, label) => installationMessage(locale, { key: 'feedback.' + key, params }, label)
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
  'unknown_property', 'invalid_package_value', 'invalid_catalog_name', 'invalid_catalog_key',
  'invalid_catalog_names', 'invalid_catalog_options', 'incompatible_mapping',
  'invalid_type', 'invalid_choice', 'invalid_metadata_change', 'unknown_setting', 'invalid_bound', 'inverted_range',
  'invalid_webhook', 'duplicate_member', 'migration_required', 'archive_dependency',
  'required', 'not_nullable', 'invalid_value', 'invalid_integer', 'integer_range', 'invalid_decimal',
  'incomplete_value', 'invalid_currency', 'duration_range', 'invalid_email', 'invalid_phone', 'invalid_url',
  'invalid_boolean', 'invalid_text', 'expected_array', 'missing_attribute', 'unknown_option', 'option_unavailable',
  'duplicate_option', 'duplicate_attachment',
  'not_editable', 'relation_filtered', 'resource_category_wip', 'resource_category_kind', 'task_performer_wip',
  'task_pipeline_reopen', 'task_open_subtasks', ...columnCodes,
] as const

// Display only the specific parameter authorized by the diagnostic code. Never
// render the command's top-level error message, which can include record IDs.
type Issue = Pick<RecordRequestError['issues'][number], 'code' | 'params'>
function issueReason(issue: Issue): Reason | string {
  const t = (key: Key, params?: Reason['params']): Reason => ({ kind: 'message', key, params })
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

export function describeIssue(issue: Issue, t: FeedbackLabels) {
  const reason = issueReason(issue)
  return typeof reason === 'string' ? reason : t(reason.key, reason.params)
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
    const reason = issueReason(item)
    const text = direct ? (typeof reason === 'string' ? reason : t(reason.key, reason.params)) : t('relatedIssue', {
      field: { kind: 'label', target: { scope: 'record', objectKey: item.object, id: item.id, path: item.field ? [item.field] : [] } },
      reason: typeof reason === 'string' ? reason : { ...reason, key: 'feedback.' + reason.key },
    }, target => (sameRecord(item) && target.path[0] && address.fieldLabel?.(target.path[0])) || t('relatedCheck'))
    if ((item.severity ?? defaultSeverity) === 'warning') warnings.push(text)
    else errors.push(text)
  }
  return { issue: errors.join(' ') || undefined, warning: warnings.join(' ') || undefined }
}
