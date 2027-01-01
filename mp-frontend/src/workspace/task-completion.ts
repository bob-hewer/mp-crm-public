import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query'
import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RecordRequestError, type RecordRow } from '../records'
import { AnswerAssignment } from './assignment-answer'
import { quiet, useSubject } from './runtime'
import { fieldVisible, options, type Schema } from './schema'
import { canPlanTaskField, editableTaskField, taskName, refreshTaskViews, taskPlan, type TaskEdit, type TaskGrant } from './task-model'
import type { Transition } from './task-transition'

export function allowsTaskStatus(schema: Schema, row: Pick<RecordRow, 'values' | 'ruleStates'>, status: string, viaStage = false) {
  // Moving between open columns does not restart a task already in progress.
  if (row.values.status === status || viaStage && row.values.status === 'in_progress' && status === 'open') return true
  const rules = row.ruleStates?.status
  return editableTaskField(schema, 'status', false) && rules?.visible !== false && rules?.editable !== false &&
    (!rules?.optionKeys || rules.optionKeys.includes(status)) &&
    options(schema.fields.status).some(item => item.key === status && item.active)
}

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
  const canSet = (key: string) => allowsTaskStatus(schema, row, key)
  return { checked, cancelled: status === 'cancelled', mode, target, available: canSet(target), canCancel: !checked && canSet('cancelled') } as const
}

type Toggle = { id: string; version: number; status: 'open' | 'completed' | 'cancelled' }
type ToggleOptions = {
  schema?: Schema
  csrfToken: string
  current: (id: string) => { row?: RecordRow; grant?: TaskGrant }
  show: (edit: TaskEdit) => void
  track?: () => () => void
  saved?: (row: RecordRow) => void
  conflict?: () => void
}

type TaskMutation = Toggle | { id: string; target: Transition }

function pendingStatus(change: TaskMutation) {
  const { id } = change
  if (!('target' in change)) return { id, version: change.version, status: change.status }
  const { row, status, changes } = change.target
  const keepProgress = status === 'open' && row.values.status === 'in_progress' &&
    changes.some(item => item.id === id && typeof item.values.stageId === 'string')
  return { id, version: row.version, status: keepProgress ? 'in_progress' : status }
}

// Only project into displayed rows. Preview, authorization and apply still
// use the original version. Dropping a failed mutation restores every view.
export function useTaskLock() {
  const client = useQueryClient()
  const mutationKey = ['crm', 'task-toggle', useSubject()]
  const changes = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: mutation => pendingStatus(mutation.state.variables as TaskMutation),
  })
  const targets = useMemo(() => new Map(changes.map(change => [change.id, change])), [changes])
  const pending = useMemo(() => new Set(targets.keys()), [targets])
  function project<T extends Pick<RecordRow, 'id' | 'values' | 'ruleStates'> & { version?: number }>(row: T): T {
    const change = targets.get(row.id)
    if (!change?.status || change.version !== row.version || typeof row.values.status !== 'string' ||
      row.ruleStates?.status?.visible === false || change.status === row.values.status) return row
    return { ...row, values: { ...row.values, status: change.status } }
  }
  function locked(id: string) {
    return pending.has(id) || client.isMutating({ mutationKey,
      predicate: mutation => (mutation.state.variables as { id: string }).id === id }) > 0
  }
  return { mutationKey, pending, locked, project }
}

export function useTaskToggle(options: ToggleOptions) {
  const client = useQueryClient()
  const answer = useContext(AnswerAssignment)
  const { mutationKey, pending, locked, project } = useTaskLock()
  const [failure, setFailure] = useState<Toggle & { error: Error }>()
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options })
  function authorized({ id, version, status }: Toggle) {
    const { schema, current } = latest.current
    const { row, grant } = current(id)
    if (!schema || !row || row.id !== id || row.version !== version || typeof row.values.status !== 'string' ||
      !canPlanTaskField(schema, row, grant, 'status')) return
    const completion = taskCompletion(schema, row)
    if (status === 'cancelled' ? completion?.canCancel : completion?.available && completion.target === status) return row
  }
  const command = useMutation({
    ...quiet, mutationKey,
    mutationFn: async (target: Toggle) => {
      const { id, version, status } = target
      const changes = [{ id, version, values: { status } }]
      const release = options.track?.()
      try {
        if (status !== 'open') {
          // Preview checks the whole graph, including rows outside the page.
          // Apply must still validate this same version in its own transaction.
          await taskPlan(changes, options.csrfToken)
          if (!authorized(target)) throw new RecordRequestError(409)
        }
        const [saved] = await taskPlan(changes, options.csrfToken, crypto.randomUUID())
        options.saved?.(saved)
        await refreshTaskViews(client)
      } finally { release?.() }
    },
    onError: (reason, target) => {
      if (reason instanceof RecordRequestError && [403, 404, 409].includes(reason.status)) {
        void client.invalidateQueries({ queryKey: ['crm', 'rights', 'Task'] })
        void refreshTaskViews(client)
        options.conflict?.()
      }
      if (reason instanceof RecordRequestError && target.status === 'completed' &&
        reason.issues.some(issue => issue.code === 'task_outcome')) {
        const row = authorized(target)
        if (row) return latest.current.show({ object: 'Task', mode: 'complete', row, requireOutcome: true })
      }
      setFailure({ ...target, error: reason })
    },
  })
  function toggle(target: Toggle) {
    if (locked(target.id)) return
    const current = latest.current.current(target.id).row
    if (current?.workflowTask) {
      if (current.workflowTask.runId && current.version === target.version && target.status === 'completed') {
        answer({ id: current.workflowTask.runId, taskId: current.id })
      }
      return
    }
    const row = authorized(target)
    if (!row) return
    setFailure(undefined)
    if (target.status === 'completed' && row.ruleStates?.status?.requiresOutcome) {
      options.show({ object: 'Task', mode: 'complete', row, requireOutcome: true })
    } else command.mutate(target)
  }
  return { pending, project, failure: failure && options.current(failure.id).row ? failure : undefined, toggle }
}

export function taskLineCompletion(schema: Schema | undefined, row: RecordRow, grant: TaskGrant | undefined,
  { dark, busy, pending, toggle, text }: {
    dark: boolean
    busy: boolean
    pending?: boolean
    toggle: (change: Toggle) => void
    text: (action: 'complete' | 'reopen') => string
  }) {
  if (!schema || typeof row.values.status !== 'string') return
  const state = taskCompletion(schema, row)
  if (!state || !fieldVisible(schema.fields.status, 'list')) return
  const disabled = pending || busy || (row.workflowTask ? !row.workflowTask.runId : !state.available || !canPlanTaskField(schema, row, grant, 'status'))
  return {
    dark, pending, label: text(state.mode) + ' · ' + taskName(row), checked: state.checked, cancelled: state.cancelled, disabled,
    onChange(checked: boolean) {
      if (!disabled && checked !== state.checked) toggle({ id: row.id, version: row.version, status: state.target })
    },
  }
}
