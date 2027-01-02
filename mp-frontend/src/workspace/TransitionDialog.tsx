import { useState, type ReactNode } from 'react'
import { RecordRequestError, type RecordProjection, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { feedbackLabels, describeIssue } from '../ui/feedback/messages'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { DraftFields } from '../ui/field-edit'
import { usePipelineLabels } from './pipeline-labels'
import { type Screen, useLabels } from './runtime'
import type { FieldInfo } from './schema'
import { RecordInput } from './RecordInput'

export function TransitionFailure({ dark, error, fallback, onClick }: {
  dark: boolean; error: unknown; fallback?: string; onClick?: () => void
}) {
  const { i18n, problem } = useLabels(dark)
  const { t } = usePipelineLabels(dark)
  if (!error) return null
  const code = error instanceof RecordRequestError ? error.code : undefined
  const issues = error instanceof RecordRequestError ? error.issues : []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const details = issues.map(issue => issue.code === 'pipeline_entry' ? t('entryFailed') :
    issue.code === 'pipeline_exit' ? t('exitFailed') : issue.code === 'task_parent' ? t('taskParentFailed') :
      describeIssue(issue, labels))
  const taskFailure = issues.findIndex(issue => issue.code === 'task_parent' || issue.code === 'task_open_subtasks')
  const transition = issues.findIndex(issue => /^(pipeline|kanban)_(entry|exit|transition)$/.test(issue.code))
  const knownFailure = error instanceof TypeError || error instanceof RecordRequestError &&
    (error.status === 409 || error.status >= 500)
  const title = code === 'PIPELINE_CAPACITY' ? t('capacity') : code === 'PIPELINE_MODEL_CONFLICT' ? t('stale') :
    code === 'TRANSITION_INPUT_UNAVAILABLE' ? t('inputUnavailable') :
    details[taskFailure] ?? details[transition] ?? (knownFailure ? problem(error) : fallback ?? details[0] ?? problem(error))
  return <Alert tone="error" dark={dark} title={title} titleLink onClick={onClick}
    description={[...new Set(details)].filter(detail => detail !== title).join(' ')} />
}

type Props = Screen & {
  row: RecordProjection
  required: string[]
  draftRevision?: number
  onDraftChange?: (values: RecordValues) => void
  title: string
  pending: boolean
  locked?: boolean
  denied?: boolean
  notice?: ReactNode
  fieldFor?: (key: string) => FieldInfo
  confirmLabel?: string
  error: unknown
  close: () => void
  clear: () => void
  submit: (values: RecordValues) => void
}

// Match the server's document text check. Empty paragraphs and hard
// breaks are part of the editor's normal empty state.
function hasDocumentText(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  if ('type' in node && node.type === 'mention') return true
  if ('text' in node && typeof node.text === 'string' && node.text.trim()) return true
  return 'content' in node && Array.isArray(node.content) && node.content.some(hasDocumentText)
}

export function missingInput(field: FieldInfo | undefined, key: string, values: RecordValues) {
  const attributes = field?.multiple ? [key] : field?.attributes.filter(attr => !field.relation || attr.role === 'id').map(attr => attr.key)
  return !attributes?.some(attr => {
    const value = values[attr]
    if ((field?.component ?? field?.type) === 'rich_text') {
      return value && typeof value === 'object' && 'doc' in value && hasDocumentText(value.doc)
    }
    return typeof value === 'string' ? !!value.trim() : Array.isArray(value) ? !!value.length : value != null
  })
}

export function TransitionDialog({ draftRevision, onDraftChange, dark, schema, csrfToken, row, required, title, pending, locked, denied, notice, fieldFor, confirmLabel, error, close, clear, submit }: Props) {
  const { t, i18n, primary } = useLabels(dark)
  const { t: pipeline } = usePipelineLabels(dark)
  const [values, setValues] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  // The caller clears its request when editing resumes. Keep the original
  // codes for untouched fields until the next submission.
  const [remaining, setRemaining] = useState<RecordRequestError['issues']>([])
  const validation = error instanceof RecordRequestError && [400, 422].includes(error.status) ? error : undefined
  const issues = validation?.issues ?? (error ? [] : remaining)
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const fieldIssues = new Map<string, Set<string>>()
  // Keep the operation alert for reasons that do not belong to an input.
  let explained = !!validation && issues.length > 0 && !validation.diagnostic?.truncated &&
    (!validation.diagnostic || validation.diagnostic.reasons.length === issues.length)
  for (const issue of issues) {
    const key = issue.field
    if (!key || !required.includes(key) || !schema.fields[key] || issue.id && issue.id !== row.id ||
      issue.object && issue.object !== schema.object ||
      ['pipeline_entry', 'pipeline_exit', 'task_parent', 'task_open_subtasks'].includes(issue.code)) {
      explained = false
      continue
    }
    const reasons = fieldIssues.get(key) ?? new Set<string>()
    reasons.add(describeIssue(issue, labels))
    fieldIssues.set(key, reasons)
  }
  const entered = draftRevision ? { ...row.values, ...values } : values
  const incomplete = required.some(key => missingInput(schema.fields[key], key, entered))
  return <Modal open onClose={() => { if (!pending) close() }} title={title}>
    <DraftFields><FieldSet usage="admin" layout="tile"><div className="flex min-h-0 w-96 max-w-full flex-col gap-3 p-3">
      <h2 className="font-semibold">{title}</h2>
      <div className="grid min-h-0 gap-3 overflow-y-auto">
      {denied ? <Alert dark={dark} tone="warning" title={pipeline('inputUnavailable')} /> : <fieldset className="grid min-w-0 gap-3" disabled={pending}>
        {required.map(key => {
          const reasons = fieldIssues.get(key)
          return schema.fields[key] && <RecordInput key={key} name={key} mode={draftRevision ? 'create' : 'transition'} revision={draftRevision}
            row={{ ...row, ruleStates: { ...row.ruleStates, [key]: { ...row.ruleStates?.[key], required: true } }, values: { ...row.values, ...values } }}
            issue={invalid[key] ?? (reasons && [...reasons].join(' '))}
            field={fieldFor?.(key) ?? schema.fields[key]} disabled={pending} csrfToken={csrfToken} dark={dark}
            onChange={patch => {
              setRemaining(issues.filter(issue => issue.field && issue.field !== key))
              clear()
              onDraftChange?.(patch)
              setValues(prev => ({ ...prev, ...patch }))
            }}
            onInvalid={(k, v) => setInvalid(prev => ({ ...prev, [k]: v }))} />
        })}
      </fieldset>}
      {!denied && (notice ?? (!explained && <TransitionFailure dark={dark} error={error} />))}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={pending} onClick={close} />
        <ButtonControl label={confirmLabel ?? t('move')} appearance={{ ...primary, size: 'md' }}
          disabled={pending || locked || denied || incomplete || Object.values(invalid).some(Boolean)}
          onClick={() => { setRemaining([]); submit(values) }} />
      </div>
    </div></FieldSet></DraftFields>
  </Modal>
}
