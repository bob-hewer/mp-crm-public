import { useLingui } from '@lingui/react'
import type { RecordRequestError, RecordRow, RecordValues } from '../records'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { Alert } from '../ui/feedback/Feedback'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { RecordDetails } from '../ui/records/RecordCard'
import { useFieldDisplay } from './field-display'
import { label, options, type FieldInfo, type Schema } from './schema'
import { useTagCatalog } from './tag-catalog'
import { taskName, type TaskChange } from './task-model'

export type TaskPreview = { changes: TaskChange[]; rows: RecordRow[]; key: string }
const taskIssues = ['task_schedule', 'task_cycle', 'task_parent', 'task_dependency', 'task_destination',
  'task_assignment', 'task_outcome', 'task_wip', 'task_performer_wip', 'task_recurrence', 'task_stage', 'task_booking_busy', 'task_rebook']

export function taskIssueText(issues: RecordRequestError['issues'], i18n: ReturnType<typeof useLingui>['i18n']) {
  const feedback = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  return issues.map(issue => taskIssues.includes(issue.code) ? i18n._('tasks.' + issue.code) : describeIssue(issue, feedback)).join(' ')
}

export function taskField(name: string, field: FieldInfo, text: (key: string) => string): FieldInfo {
  const settings = { ...field.settings, label: field.settings?.label || text('field.' + name) }
  const labels = options(field)
  if (labels.length) Object.assign(settings, { options: labels.map(option =>
    ({ ...option, label: option.key === option.label ? text(option.key) : option.label })) })
  return { ...field, settings }
}

export function TaskBookingConflict({ dark, disabled, keep, inline }: {
  dark: boolean; disabled: boolean; keep: () => void; inline?: boolean
}) {
  const { i18n } = useLingui()
  return <Alert inline={inline} dark={dark} tone="warning" title={i18n._('tasks.task_booking_busy')}
    description={<ButtonControl appearance={dialogSecondary(dark)} label={i18n._('tasks.keepBookingBacklog')}
      disabled={disabled} onClick={keep} />} />
}

export function TaskPlanReview({ schema, preview, source }: {
  schema: Schema; preview: TaskPreview; source: (id: string) => RecordValues | undefined
}) {
  const display = useFieldDisplay()
  const { i18n } = useLingui()
  const text = (key: string) => i18n._('tasks.' + key)
  const { tagField } = schema
  // Creating a tag updates the shared options without changing the schema revision.
  const tags = useTagCatalog(!!tagField && preview.changes.some(change => Object.hasOwn(change.values, tagField)))
  return <>
    <h3 className="text-sm font-semibold">{text('proposal')}</h3>
    {preview.rows.map((row, i) => {
      const change = preview.changes[i].values
      const previous = source(row.id)
      const fields = Object.entries(schema.fields).flatMap(([name, field]) => {
        if (!Object.hasOwn(change, name) && !field.attributes.some(item => Object.hasOwn(change, item.key))) return []
        const localized = name !== tagField ? taskField(name, field, text) :
          tags.data ? { ...field, settings: { ...field.settings, options: tags.data.items } } : field
        const before = previous && display(localized, previous, name)
        const after = display(localized, row.values, name)
        return [{ key: name, label: label(name, localized), value: (before ? before + ' → ' : '') + (after || text('cleared')) }]
      })
      return <section key={row.id} className="grid gap-1">
        <strong>{taskName(row)}</strong>
        {preview.changes[i].bookingBacklog && <span>{text('withoutBooking')}</span>}
        <RecordDetails fields={fields} />
      </section>
    })}
  </>
}
