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

export const limits = {
  system_file_size: 'uploadLimit', min_length: 'minLength', max_length: 'maxLength', min_items: 'minItems', max_items: 'maxItems',
  min: 'min', max: 'max', precision: 'precision', currency: 'currency',
} as const
const columnCodes = [
  'kanban_entry', 'kanban_exit', 'kanban_transition', 'pipeline_entry', 'pipeline_exit', 'pipeline_transition', 'invalid_condition',
] as const

const codes = [
  'division_by_zero', 'non_integral', 'duplicate_image_field', 'duplicate_option_key',
  'duplicate_reference', 'invalid_color', 'invalid_default', 'invalid_expression',
  'invalid_field', 'invalid_icon', 'invalid_index_field', 'invalid_option_key',
  'invalid_option_labels', 'invalid_option_source', 'invalid_pipeline', 'invalid_reference',
  'invalid_reference_list', 'invalid_schedule_field', 'invalid_target', 'invalid_title_field',
  'invalid_unique_member', 'invalid_unique_set', 'length_out_of_range', 'missing_member',
  'reserved_field', 'reserved_name', 'unexpected_null', 'unknown_field_type',
  'unknown_member', 'unknown_operation', 'unsupported_format', 'unsupported_shape',
  'value_out_of_range',
  'invalid_date', 'invalid_datetime', 'invalid_uuid', 'invalid_row', 'invalid_json', 'invalid_rich_text',
  'calculation_division_by_zero', 'calculation_failed', 'calculation_overflow', 'invalid_contact_kind', 'unsupported_option_source',
  'invalid_item', 'invalid_document', 'unknown_attribute', 'invalid_role_key', 'unique_conflict', 'invalid_configuration',
  'invalid_binding', 'invalid_money', 'unique',
  'unknown_property', 'invalid_package_value', 'invalid_catalog_name', 'invalid_catalog_key',
  'invalid_catalog_names', 'invalid_catalog_options', 'incompatible_mapping',
  'protected_workflow', 'system_password', 'system_incompatible', 'system_attachment', 'system_secret', 'system_dependency', 'empty_messages', 'system_schedule', 'system_timer', 'system_busy', 'system_size',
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
  if ((code === 'value_out_of_range' || code === 'length_out_of_range') && params) {
    const { min, max } = params
    if (typeof min === 'number' && typeof max === 'number') {
      return t(code === 'value_out_of_range' ? 'rangeBounds' : 'lengthBounds', { min, max })
    }
    if (typeof min === 'number') return t('min', { min })
    if (typeof max === 'number') return t('max', { max })
  }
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
    const index = item.path?.match(/^\/[^/]+\/(\d+)(?:\/|$)/)?.[1]
    const line = index === undefined ? text : t('rowMessage', { row: Number(index) + 1, message: text })
    const lines = (item.severity ?? defaultSeverity) === 'warning' ? warnings : errors
    if (!lines.includes(line)) lines.push(line)
  }
  return { issue: errors.join(' ') || undefined, warning: warnings.join(' ') || undefined }
}
