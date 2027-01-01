import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query'
import { useContext } from 'react'
import type { LiveRecords } from '../record-live'
import { useLiveHighlight } from '../ui/live-highlight'
import { createRecordPatcher, RecordRequestError, recordNeedsReload, type RecordProjection, type RecordValues } from '../records'
import type { TaskHeaderData } from '../ui/card/CardHeader'
import { CardPriority } from '../ui/card/CardPriority'
import { Alert } from '../ui/feedback/Feedback'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { useRecordEditor } from '../ui/field-edit'
import type { InterfaceLocale } from '../ui/InterfaceSettings'
import { cardSchedule, type ScheduleSource } from './card-schedule'
import { scheduleText } from './schedule'
import { PreferencesContext } from './preferences'
import { quiet, useLabels, type Screen } from './runtime'
import { catalogOnly, fieldVisible, label, options, priorityKey } from './schema'
import { useTaskEditor } from './TaskEditor'
import { taskCompletion, useTaskToggle } from './task-completion'
import { busyBookingTask } from './task-model'
import { TaskTransitionAlert } from './TaskTransitionAlert'
import { TaskBookingConflict, taskIssueText } from './TaskPlanReview'

type Props = Screen & {
  live?: LiveRecords
  linked?: boolean
  owner?: ScheduleSource
  row?: RecordProjection & { version?: number }
  draft: boolean
  disabled: boolean
  pending: boolean
  locale: InterfaceLocale
  grants: string[]
  onChange: (values: RecordValues) => void
  refresh: () => void
}

// Both record headers and board schedules join their record's versioned
// write queue. Only a linked CRM task owns a separate queue.
export function useHeaderSave(props: Pick<Props, 'schema' | 'csrfToken' | 'dark' | 'row' | 'linked'>) {
  const { schema, row, dark } = props
  const client = useQueryClient()
  const record = useRecordEditor()
  const { i18n, problem } = useLabels(dark)
  const { choose, dialog } = useEditConflict(dark, i18n.locale)
  const save = useMutation({
    ...quiet,
    mutationFn: async ({ changes, version, backlog, base }: {
      changes: RecordValues; version: number; backlog?: boolean; base?: RecordValues
    }) => {
      if (!row) throw new RecordRequestError(409)
      const keys = Object.keys(changes)
      const field = keys.length === 1 ? keys[0] : undefined
      const edit = { choose, field, base: base ?? Object.fromEntries(keys.map(key => [key, row.values[key]])),
        label: field && schema.fields[field] ? label(field, schema.fields[field]) : i18n._('tasks.schedule') }
      if (backlog && row?.version !== version) throw new RecordRequestError(409)
      if (props.linked && row?.version && record) {
        const release = record.track()
        try {
          const patch = createRecordPatcher({ object: 'Task', id: row.id, version: row.version, csrfToken: props.csrfToken })
          if (backlog) await patch.keepBookingBacklog(version, changes)
          else await patch(changes, edit)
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
        const saved = backlog ? await record.save.keepBookingBacklog(version, changes) : await record.save(changes, edit)
        if (saved) record.diagnostics(saved)
      } catch (reason) {
        if (!(reason instanceof EditCancelled)) record.failure(reason)
        throw reason
      } finally { release() }
    },
    onSuccess() {
      if (schema.object === 'Task') void client.invalidateQueries({ queryKey: ['crm', 'planning'] })
    },
  })
  function feedback(locked: boolean, writable: (name: string) => boolean) {
    if (dialog) return dialog
    if (save.error instanceof EditCancelled) return null
    return row && save.isError && busyBookingTask(save.error) === row.id && row.version === save.variables.version
      ? <TaskBookingConflict dark={dark} disabled={locked || !Object.keys(save.variables.changes).every(writable)}
        keep={() => save.mutate({ ...save.variables, backlog: true })} />
      : save.isError && (props.linked || !recordNeedsReload(save.error)) && <Alert dark={dark} tone="error" title={problem(save.error)}
      description={save.error instanceof RecordRequestError ? taskIssueText(save.error.issues, i18n) : undefined} />
  }
  return { isPending: save.isPending, mutate: save.mutate, feedback }
}

export function useTaskTiming(props: Omit<Props, 'refresh'> & { inCard?: boolean }) {
  const { schema, row, draft, disabled, locale, dark, grants } = props
  const { timeZone } = useContext(PreferencesContext)
  const highlight = useLiveHighlight(props.live, schema.object)
  const snapshot = props.live?.rows[0]
  const save = useHeaderSave(props)
  const fields = new Set<string>()
  if (!row) return { fields, task: undefined, feedback: null, busy: false, writable: () => false, locked: true }
  const busy = save.isPending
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
      if (value === values[key]) delete changes[key]
    }
    const keys = Object.keys(changes)
    if (locked || !keys.length || !keys.every(writable)) return
    if (row?.version) {
      const base = Object.fromEntries(keys.map(key => [key, values[key]]))
      save.mutate({ changes, version: row.version, base })
    }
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
    task.priority = <CardPriority ref={snapshot && highlight(snapshot, priority)} options={choices} dark={dark} locale={locale} value={value}
      disabled={locked || !canEdit} pending={pending && canEdit}
      label={typeof field.settings?.label === 'string' ? field.settings.label : undefined}
      onChange={(value: string) => change({ [priority]: value })} />
  }
  const dates = cardSchedule({ schema, row, draft, grants }, timeZone, props.owner)
  if (dates) {
    const { value, available, parts } = dates
    // Keep the draft across deadline and reminder updates. A change of
    // record, permissions or schedule mapping still retires the editor.
    const bindEdit = props.inCard && !draft && !props.linked && available.reminder
    const identity = bindEdit ? { ...value, deadline: undefined, taskReminders: undefined } : value
    task.recordKey = hashKey([row.id, identity, available, parts])
    for (const key of Object.values(parts)) if (key) fields.add(key)
    for (const key of dates.timerFields) fields.add(key)
    task.scheduleRef = snapshot && highlight(snapshot, 'schedule', Object.values(parts))
    task.schedule = { value, bindEdit, summary: scheduleText(parts, dates.display, locale, timeZone),
      disabled: locked || !available.interval && !available.deadline && !available.reminder && !available.recurrence, available,
      onChange: next => change(dates.changes(next)) }
  }
  return { fields, task, feedback: save.feedback(locked, writable), busy, writable, locked }
}

export function useTaskHeader(props: Props) {
  const { schema, row, draft, disabled, dark, grants } = props
  const { i18n } = useLabels(dark)
  const record = useRecordEditor()
  const highlight = useLiveHighlight(props.live, schema.object)
  const snapshot = props.live?.rows[0]
  const editor = useTaskEditor(props)
  const completionChange = useTaskToggle({
    schema, csrfToken: props.csrfToken, show: editor.show, track: record?.track,
    current: id => {
      if (disabled || draft || !row?.version || row.id !== id ||
        !schema.fields.status || !row.workflowTask && !fieldVisible(schema.fields.status, 'inlineEditable')) return {}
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
  const transitioning = editor.busy || !!row && completionChange.pending.has(row.id)
  const timing = useTaskTiming({ ...props, inCard: true, pending: transitioning || props.pending })
  const { task, fields, locked, writable } = timing
  const busy = timing.busy || transitioning
  if (!task || !row) return { fields, task, feedback: null, busy }
  const { values } = row
  const feedback = <>
    {editor.content}
    {completionChange.failure && <TaskTransitionAlert {...completionChange.failure} dark={dark} csrfToken={props.csrfToken} />}
    {timing.feedback}
  </>
  if (schema.object !== 'Task') return { fields, task, feedback, busy }
  const completion = taskCompletion(schema, completionChange.project(row))
  if (completion && (draft || typeof values.status === 'string')) {
    const { checked, mode, target } = completion
    const disabled = locked || (row.workflowTask ? !row.workflowTask.runId : !completion.available || !writable('status'))
    task.completionRef = snapshot && highlight(snapshot, 'status')
    task.completion = { checked, pending: completionChange.pending.has(row.id), indicator: completion.cancelled ? 'cross' : undefined,
      label: i18n._('tasks.' + mode), disabled, onCheckedChange() {
      if (disabled) return
      if (draft) props.onChange({ status: target })
      else if (row.version) completionChange.toggle({ id: row.id, version: row.version, status: target })
    } }
  }
  return { fields, task, feedback, busy }
}
