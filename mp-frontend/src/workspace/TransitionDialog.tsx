import { useState } from 'react'
import { RecordRequestError, type RecordProjection, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { feedbackLabels, describeIssue } from '../ui/feedback/messages'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import type { Edge } from './pipeline'
import { usePipelineLabels } from './pipeline-labels'
import { type Screen, useLabels } from './runtime'
import { RecordInput } from './RecordInput'
import { taskIssueText } from './TaskPlanReview'

export function TransitionFailure({ dark, error, fallback, onClick }: {
  dark: boolean; error: unknown; fallback?: string; onClick?: () => void
}) {
  const { i18n, problem } = useLabels(dark)
  const { t } = usePipelineLabels(dark)
  if (!error) return null
  const code = error instanceof RecordRequestError ? error.code : undefined
  const issues = error instanceof RecordRequestError ? error.issues : []
  const reason = issues.map(issue => {
    if (issue.code === 'pipeline_entry') return t('entryFailed')
    if (issue.code === 'pipeline_exit') return t('exitFailed')
    if (issue.code === 'task_parent') return t('taskParentFailed')
    return taskIssueText([issue], i18n)
  }).join(' ')
  const title = code === 'PIPELINE_CAPACITY' ? t('capacity') : code === 'PIPELINE_MODEL_CONFLICT' ? t('stale') :
    reason || fallback || problem(error)
  return <Alert tone="error" dark={dark} title={title} onClick={onClick} />
}

type Props = Screen & {
  row: RecordProjection
  edge: Edge
  title: string
  pending: boolean
  locked?: boolean
  error: unknown
  close: () => void
  clear: () => void
  submit: (values: RecordValues) => void
}

export function TransitionDialog({ dark, schema, csrfToken, row, edge, title, pending, locked, error, close, clear, submit }: Props) {
  const { t, i18n, primary } = useLabels(dark)
  const [values, setValues] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const issues = error instanceof RecordRequestError ? error.issues : []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  return <Modal open onClose={() => { if (!pending) close() }} title={title}>
    <FieldSet usage="admin"><div className="grid w-96 max-w-full gap-3 p-3">
      <h2 className="font-semibold">{title}</h2>
      <fieldset className="grid min-w-0 gap-3" disabled={pending}>
        {edge.required?.map(key => {
          const issue = issues.find(item => item.field === key && (!item.id || item.id === row.id))
          return schema.fields[key] && <RecordInput key={key} name={key} mode="transition" row={row}
            issue={invalid[key] ?? (issue && describeIssue(issue, labels))}
            field={schema.fields[key]} csrfToken={csrfToken} dark={dark}
            onChange={patch => { clear(); setValues(prev => ({ ...prev, ...patch })) }}
            onInvalid={(k, v) => setInvalid(prev => ({ ...prev, [k]: v }))} />
        })}
      </fieldset>
      <TransitionFailure dark={dark} error={error} />
      <ButtonControl label={t('move')} appearance={{ ...primary, size: 'md' }} disabled={pending || locked || Object.values(invalid).some(Boolean)}
        onClick={() => submit(values)} />
      <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={pending} onClick={close} />
    </div></FieldSet>
  </Modal>
}
