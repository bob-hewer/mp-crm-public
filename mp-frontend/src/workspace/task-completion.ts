import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RecordRequestError, type RecordRow } from '../records'
import { quiet, useSubject } from './runtime'
import { fieldVisible, options, type Schema } from './schema'
import { canPlanTaskField, taskName, taskPlan, type TaskEdit, type TaskGrant } from './task-model'

// Only the factory Task has the completion contract. The source of a CRM
// root task still uses its own authorized pipeline transitions.
export function taskCompletion(schema: Schema, row: Pick<RecordRow, 'values' | 'ruleStates'>) {
  const field = schema.fields.status
  if (schema.object !== 'Task' || field?.type !== 'enum' || field.multiple ||
    !field.attributes.some(item => item.key === 'status' && item.role === 'value') ||
    row.ruleStates?.status?.visible === false) return
  const status = row.values.status
  const checked = status === 'completed' || status === 'cancelled'
  if (status != null && !checked && status !== 'open' && status !== 'in_progress') return
  const mode = checked ? 'reopen' : 'complete'
  const target = checked ? 'open' : 'completed'
  const allowed = row.ruleStates?.status?.optionKeys
  const available = (!allowed || allowed.includes(target)) && options(field).some(item => item.key === target && item.active)
  return { checked, cancelled: status === 'cancelled', mode, target, available } as const
}

type Toggle = { id: string; version: number; status: 'open' | 'completed' }
type ToggleOptions = {
  schema?: Schema
  csrfToken: string
  current: (id: string) => { row?: RecordRow; grant?: TaskGrant }
  show: (edit: TaskEdit) => void
  track?: () => () => void
  saved?: (row: RecordRow) => void
  conflict?: () => void
}

// The list, card header and subtask tree can show the same task at once.
// Project pending changes over matching versions without writing into the
// source pages. A rejection simply removes that task's projection.
export function useTaskToggle(options: ToggleOptions) {
  const client = useQueryClient()
  const mutationKey = ['crm', 'task-toggle', useSubject()]
  const changes = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: mutation => mutation.state.variables as Toggle,
  })
  const pending = useMemo(() => new Map(changes.map(change => [change.id, change])), [changes])
  const [failure, setFailure] = useState<{ id: string; error: Error }>()
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options })
  function authorized({ id, version, status }: Toggle) {
    const { schema, current } = latest.current
    const { row, grant } = current(id)
    if (!schema || !row || row.id !== id || row.version !== version || typeof row.values.status !== 'string' ||
      !canPlanTaskField(schema, row, grant, 'status')) return
    const completion = taskCompletion(schema, row)
    if (completion?.available && completion.target === status) return row
  }
  function refresh() {
    return Promise.all(['tasks', 'task-workspace', 'kanban', 'planning', 'calendar', 'workspace-calendar'].map(key =>
      client.invalidateQueries({ queryKey: ['crm', key] })))
  }
  const command = useMutation({
    ...quiet, mutationKey,
    mutationFn: async ({ id, version, status }: Toggle) => {
      const changes = [{ id, version, values: { status } }]
      const release = options.track?.()
      try {
        // Apply validates the same status transition and the expected version.
        const [saved] = await taskPlan(changes, options.csrfToken, crypto.randomUUID())
        options.saved?.(saved)
        await refresh()
      } finally { release?.() }
    },
    onError: (reason, target) => {
      if (reason instanceof RecordRequestError && (reason.status === 409 || reason.status === 403)) {
        void client.invalidateQueries({ queryKey: ['crm', 'rights', 'Task'] })
        void refresh()
        options.conflict?.()
      }
      if (reason instanceof RecordRequestError && target.status === 'completed' &&
        reason.issues.some(issue => issue.code === 'task_outcome')) {
        const row = authorized(target)
        if (row) return latest.current.show({ object: 'Task', mode: 'complete', row })
      }
      setFailure({ id: target.id, error: reason })
    },
  })
  function toggle(target: Toggle) {
    if (pending.has(target.id) || client.isMutating({ mutationKey,
      predicate: mutation => (mutation.state.variables as Toggle).id === target.id })) return
    const row = authorized(target)
    if (!row) return
    setFailure(undefined)
    if (target.status === 'completed' && row.ruleStates?.status?.requiresOutcome) {
      options.show({ object: 'Task', mode: 'complete', row })
    } else command.mutate(target)
  }
  function project<T extends Pick<RecordRow, 'id' | 'values' | 'ruleStates'> & { version?: number }>(row: T): T {
    const change = pending.get(row.id)
    if (!change || change.version !== row.version || typeof row.values.status !== 'string' ||
      row.ruleStates?.status?.visible === false) return row
    return { ...row, values: { ...row.values, status: change.status } }
  }
  const error = failure && options.current(failure.id).row ? failure.error : undefined
  return { pending, error, toggle, project }
}

export function taskLineCompletion(schema: Schema | undefined, row: RecordRow, grant: TaskGrant | undefined,
  { dark, busy, toggle, text }: {
    dark: boolean
    busy: boolean
    toggle: (change: Toggle) => void
    text: (action: 'complete' | 'reopen') => string
  }) {
  if (!schema || typeof row.values.status !== 'string') return
  const state = taskCompletion(schema, row)
  if (!state || !fieldVisible(schema.fields.status, 'list')) return
  const disabled = busy || !state.available || !canPlanTaskField(schema, row, grant, 'status')
  const name = row.ruleStates?.name?.visible === false ? row.id : taskName(row)
  return {
    dark, label: text(state.mode) + ' · ' + name, checked: state.checked, cancelled: state.cancelled, disabled,
    onChange(checked: boolean) {
      if (!disabled && checked !== state.checked) toggle({ id: row.id, version: row.version, status: state.target })
    },
  }
}
