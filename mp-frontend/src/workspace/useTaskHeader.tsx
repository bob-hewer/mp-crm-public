import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query'
import { useContext } from 'react'
import { Temporal } from 'temporal-polyfill'
import { createRecordPatcher, RecordRequestError, recordNeedsReload, type RecordProjection, type RecordValues } from '../records'
import { rangeSeparator } from '../ui/calendar-values'
import type { TaskHeaderData } from '../ui/card/CardHeader'
import { CardPriority } from '../ui/card/CardPriority'
import { editSchedule, emptySchedule, localInstant, readSchedule, type ScheduleValue } from '../ui/card/schedule'
import { Alert } from '../ui/feedback/Feedback'
import { useRecordEditor } from '../ui/field-edit'
import type { InterfaceLocale } from '../ui/InterfaceSettings'
import { localDateTime } from './field-display'
import { PreferencesContext } from './preferences'
import { quiet, useLabels, type Screen } from './runtime'
import { catalogOnly, fieldVisible, options, priorityKey } from './schema'
import { useTaskEditor } from './TaskEditor'
import { taskCompletion, useTaskToggle } from './task-completion'
import { taskIssueText } from './TaskPlanReview'

type Props = Screen & {
  linked?: boolean
  row?: RecordProjection & { version?: number }
  draft: boolean
  disabled: boolean
  pending: boolean
  locale: InterfaceLocale
  grants: string[]
  onChange: (values: RecordValues) => void
  refresh: () => void
}

// Single-ended intervals, milestones and sub-minute starts cannot be faithfully
// re-entered through the range mask. Keep their original field placements.
function intervalValue(values: RecordValues, timeZone: string): ScheduleValue | undefined {
  const { start, end, duration } = values
  const base = { ...emptySchedule, timeZone, duration: typeof duration === 'number' ? duration : null }
  if (start == null && end == null) return readSchedule(editSchedule(base))
  if (typeof start !== 'string' || typeof end !== 'string') return
  const a = Temporal.Instant.from(start).toZonedDateTimeISO(timeZone)
  const b = Temporal.Instant.from(end).toZonedDateTimeISO(timeZone)
  const seconds = b.since(a).total('seconds')
  if (a.second || a.millisecond || a.microsecond || a.nanosecond || !Number.isInteger(seconds) || seconds <= 0) return
  const range = a.toPlainDate().toString() + rangeSeparator + b.toPlainDate().toString()
  const from = a.toPlainTime().toString({ smallestUnit: 'minute' })
  const to = b.toPlainTime().toString({ smallestUnit: b.second ? 'second' : 'minute' })
  return readSchedule(editSchedule({ ...base, range, from, to, duration: base.duration ?? seconds }))
}

function scheduleChanges(before: ScheduleValue, next: ScheduleValue) {
  const changes: RecordValues = {}
  function instant(day: string, time: string) {
    return localInstant(day, time, before.timeZone).toInstant().toString()
  }
  if (before.deadline !== next.deadline) {
    changes.deadline = next.deadline ? instant(next.deadline.slice(0, 10), next.deadline.slice(11)) : null
  }
  if (before.range !== next.range || next.range && (before.from !== next.from || before.to !== next.to)) {
    const [first, last] = next.range.split(rangeSeparator)
    changes.start = first ? instant(first, next.from) : null
    changes.end = last ? instant(last, next.to) : null
  }
  if (before.duration !== next.duration) changes.duration = next.duration
  return changes
}

export function useTaskHeader(props: Props) {
  const { schema, row, draft, disabled, locale, dark, grants } = props
  const { i18n, problem } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const record = useRecordEditor()
  const client = useQueryClient()
  const editor = useTaskEditor(props)
  const completionChange = useTaskToggle({
    schema, csrfToken: props.csrfToken, show: editor.show, track: record?.track,
    current: id => {
      if (disabled || draft || !row?.version || row.id !== id ||
        !schema.fields.status || !fieldVisible(schema.fields.status, 'inlineEditable')) return {}
      return { row: { ...row, version: row.version }, grant: { version: row.version, actions: grants } }
    },
    saved: saved => {
      // A linked CRM record and its root task have unrelated version queues.
      if (props.linked || !record || record.snapshot?.id !== saved.id) return
      record.save.observeVersion(saved.version)
      record.diagnostics(saved)
    },
    conflict: props.linked ? undefined : props.refresh,
  })
  const save = useMutation({
    ...quiet,
    mutationFn: async (changes: RecordValues) => {
      if (props.linked && row?.version && record) {
        const release = record.track()
        try {
          await createRecordPatcher({ object: 'Task', id: row.id, version: row.version, csrfToken: props.csrfToken })(changes)
        } finally {
          release()
          for (const key of ['tasks', 'task-workspace', 'workspace-calendar']) {
            void client.invalidateQueries({ queryKey: ['crm', key] })
          }
        }
        return
      }
      if (!record || !row || record.snapshot?.id !== row.id) throw new RecordRequestError(409)
      const release = record.track()
      try {
        const saved = await record.save(changes, live => Object.keys(changes).every(key =>
          live.values[key] === row.values[key] && live.ruleStates?.[key]?.editable !== false && live.ruleStates?.[key]?.visible !== false))
        if (saved) record.diagnostics(saved)
      } catch (reason) {
        record.failure(reason)
        throw reason
      } finally { release() }
    },
  })
  const fields = new Set<string>()
  if (!row) return { fields, task: undefined, feedback: null, busy: false }
  const busy = save.isPending || editor.busy || completionChange.pending.has(row.id)
  const pending = !disabled && (busy || props.pending)
  const task: TaskHeaderData = { recordKey: row.id, pending }
  const locked = pending || disabled
  const { values, ruleStates } = row
  function visible(name: string, type: string) {
    const field = schema.fields[name]
    return field?.type === type && !field.multiple && field.attributes.some(a => a.key === name && a.role === 'value') &&
      (draft || Object.hasOwn(values, name)) && ruleStates?.[name]?.visible !== false &&
      fieldVisible(field, draft ? 'create' : 'compact')
  }
  function writable(name: string) {
    const field = schema.fields[name]
    return ruleStates?.[name]?.editable !== false && (draft ? field.create :
      field.update && fieldVisible(field, 'inlineEditable') && grants.includes('update'))
  }
  function change(changes: RecordValues) {
    if (draft) {
      if (!locked && Object.keys(changes).every(writable)) props.onChange(changes)
      return
    }
    for (const [key, value] of Object.entries(changes)) {
      if (value === values[key] || (schema.object === 'Task' && (key === 'start' || key === 'end') && typeof value === 'string' &&
        typeof values[key] === 'string' && Temporal.Instant.compare(value, values[key]) === 0)) delete changes[key]
    }
    const keys = Object.keys(changes)
    if (locked || !keys.length || !keys.every(writable)) return
    save.mutate(changes)
  }
  const priority = priorityKey(schema)
  if (priority && visible(priority, 'enum')) {
    const field = schema.fields[priority]
    const state = ruleStates?.[priority]
    const allowed = state?.optionKeys
    const choices = options(field).map(item => ({ ...item, active: item.active && (!allowed || allowed.includes(item.key)) }))
    const raw = values[priority]
    // Display the default without writing it over a removed option in storage.
    const value = typeof raw === 'string' && (!catalogOnly(field) || choices.some(item => item.key === raw)) ? raw : null
    const canEdit = writable(priority) && choices.some(item => item.active)
    fields.add(priority)
    task.priority = <CardPriority options={choices} dark={dark} locale={locale} value={value}
      disabled={locked || !canEdit} pending={pending && canEdit}
      label={typeof field.settings?.label === 'string' ? field.settings.label : undefined}
      onChange={(value: string) => change({ [priority]: value })} />
  }
  const feedback = <>
    {editor.content}
    {completionChange.error && <Alert dark={dark} tone="error" title={problem(completionChange.error)}
      description={completionChange.error instanceof RecordRequestError ? taskIssueText(completionChange.error.issues, i18n) : undefined} />}
    {save.isError && (props.linked || !recordNeedsReload(save.error)) && <Alert dark={dark} tone="error" title={problem(save.error)}
      description={save.error instanceof RecordRequestError ? taskIssueText(save.error.issues, i18n) : undefined} />}
  </>
  // Only a task owns the completion command and the schedule model. Other
  // records can have unrelated fields called status, start, end or deadline.
  if (schema.object !== 'Task') return { fields, task, feedback, busy }
  const completion = taskCompletion(schema, completionChange.project(row))
  if (completion && (draft || typeof values.status === 'string')) {
    const { checked, mode, target } = completion
    const disabled = locked || !completion.available || !writable('status')
    task.completion = { checked, indicator: completion.cancelled ? 'cross' : undefined,
      label: i18n._('tasks.' + mode), disabled, onCheckedChange() {
      if (disabled) return
      if (draft) change({ status: target })
      else if (row.version) completionChange.toggle({ id: row.id, version: row.version, status: target })
    } }
  }
  const interval = visible('start', 'datetime') && visible('end', 'datetime') && visible('duration', 'integer')
    && !(visible('milestone', 'boolean') && values.milestone) ? intervalValue(values, timeZone) : undefined
  const canEditInterval = !!interval && ['start', 'end', 'duration'].every(writable)
  const deadline = visible('deadline', 'datetime')
  const canEditDeadline = deadline && writable('deadline')
  const value = { ...interval ?? emptySchedule, timeZone, deadline: deadline && typeof values.deadline === 'string'
    ? localDateTime(values.deadline, timeZone) : '' }
  if (canEditInterval || canEditDeadline || value.range || value.deadline) {
    task.recordKey = hashKey([row.id, value, canEditInterval, canEditDeadline])
    if (canEditInterval) for (const key of ['start', 'end', 'duration']) fields.add(key)
    if (canEditDeadline) fields.add('deadline')
    task.schedule = { value, disabled: locked || !canEditInterval && !canEditDeadline,
      available: { interval: canEditInterval, deadline: canEditDeadline },
      onChange: next => change(scheduleChanges(value, next)) }
  }
  return { fields, task, feedback, busy }
}
