import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { RecordRequestError, UnconfirmedWrite, type RecordRow, type RecordValues } from '../records'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { canSupplyFields, missingFields, targetInputs, targetRow } from './pipeline'
import { commitCard, type Position } from './board-model'
import { isMoveTimeout, withMoveTimeout, type BoardMove } from './board-move'
import { TransitionDialog } from './TransitionDialog'
import { quiet, useLabels, type Screen } from './runtime'
import { useTaskLock } from './task-completion'
import { keepTaskInBacklog, busyBookingTask, refreshTaskViews, taskPlan, type TaskChange, type TaskGrant } from './task-model'
import { TaskBookingConflict, taskField, type TaskPreview } from './TaskPlanReview'
import { useTaskRebooking } from './TaskRebooking'
import { TaskTransitionAlert } from './TaskTransitionAlert'

export type Transition = {
  row: RecordRow; status?: string; changes: TaskChange[]; sourceGrant?: TaskGrant
  inputs?: string[]
  placement?: BoardMove
  board?: { acl: number; position?: Position }
}
type Props = Screen & {
  fromBoard?: boolean
  allowed: (change: TaskChange, source: Transition) => boolean
  open?: (id: string) => void
  track?: () => () => void
  saved?: (row: RecordRow) => void
  conflict?: (error: RecordRequestError) => void
}

function withFields(target: Transition, values: RecordValues) {
  return { ...target, changes: target.changes.map(change => change.id === target.row.id
    ? { ...change, values: { ...change.values, ...values } } : change) }
}

// A stage owns its status. Keep the explicit stage and the positions in
// the same plan, including when more than one column has the same outcome.
export function useTaskTransition(props: Props) {
  const { csrfToken, dark, open, schema } = props
  const { t, i18n } = useLabels(dark)
  const client = useQueryClient()
  const { mutationKey, locked, pending } = useTaskLock()
  const latest = useRef(props)
  useLayoutEffect(() => { latest.current = props })
  const rebooking = useTaskRebooking(dark, csrfToken)
  const [prompt, ask] = useState<{ target: Transition; required: string[] }>()
  const [failure, report] = useState<{ target: Transition; error: unknown }>()
  const [proposed, propose] = useState<Transition>()
  function allowed(target: Transition, current = props) {
    return target.changes.every(item => current.allowed(item, target))
  }
  function reject(target: Transition, error: unknown) {
    if (props.fromBoard && (isMoveTimeout(error) || error instanceof UnconfirmedWrite)) ask(undefined)
    if (error instanceof RecordRequestError && [403, 404, 409].includes(error.status)) {
      ask(undefined)
      void client.invalidateQueries({ queryKey: ['crm', 'rights', 'Task'] })
      void client.invalidateQueries({ queryKey: ['crm', 'taskStages'] })
      void refreshTaskViews(client)
      props.conflict?.(error)
    } else {
      const fields = missingFields(error, 'Task', target.row.id)
      if (fields.length && fields.some(key => !prompt?.required.includes(key))) {
        const inputs = [...new Set([...(target.inputs ?? []), ...targetInputs(error, 'Task', target.row.id)])]
        ask({ target: { ...target, inputs }, required: [...new Set([...(prompt?.required ?? []), ...fields])] })
        return
      }
    }
    propose(undefined)
    report({ target, error })
  }
  const command = useMutation({
    ...quiet, mutationKey,
    mutationFn: async ({ target }: { id: string; target: Transition }) => {
      const release = props.track?.()
      let writing = false
      async function apply(plan: TaskPreview, signal?: AbortSignal) {
        signal?.throwIfAborted()
        if (!allowed(target, latest.current)) throw new RecordRequestError(409)
        const { row, board } = target
        // A manual board owns a separate order and revision. Its writer
        // applies the previewed task values and the anchor atomically.
        const { values, bookingBacklog, rebook } = plan.changes[0]
        const { status, outcome, ...fields } = values
        const result = status === 'completed' && typeof outcome === 'string' ? outcome : undefined
        if (!result && outcome !== undefined) fields.outcome = outcome
        writing = true
        const saved = board?.position && typeof status === 'string'
          ? await commitCard({ object: 'Task', id: row.id, version: row.version, groupBy: 'status', value: status,
            position: board.position, taskOutcome: result, values: Object.keys(fields).length ? fields : undefined,
            bookingBacklog, rebook }, csrfToken, plan.key, signal)
          : (await taskPlan(plan.changes, csrfToken, plan.key, signal)).find(item => item.id === row.id)
        // Reordering can change only the neighbours, with no updated root row.
        return { saved }
      }
      const move = (changes: TaskChange[]) => withMoveTimeout(async signal =>
        apply(await rebooking.check(changes, signal), signal))
      async function execute() {
        if (!props.fromBoard) {
          const plan = await rebooking.preview(target.changes)
          return plan && apply(plan)
        }
        try {
          return await move(target.changes)
        } catch (error) {
          if (writing || isMoveTimeout(error)) throw error
          // Wait for a role without spending the next preview/write budget.
          return rebooking.resolve(error, target.changes, move, reason => writing || isMoveTimeout(reason))
        }
      }
      try {
        const result = await execute()
        if (!result) { propose(undefined); return }
        const { saved } = result
        writing = false
        if (saved) props.saved?.(saved)
        ask(undefined)
        if (props.fromBoard) {
          // A confirmed write stays successful even if shared reads stall.
          try { await withMoveTimeout(() => refreshTaskViews(client)) } catch (error) {
            report({ target, error })
          }
        } else await refreshTaskViews(client)
        propose(undefined)
        return saved
      } catch (error) {
        const lostResponse = isMoveTimeout(error) || error instanceof TypeError
        const serviceFailure = error instanceof RecordRequestError && (error.status === 408 || error.status >= 500)
        if (props.fromBoard && writing && (lostResponse || serviceFailure)) {
          // The server may have committed before the response was lost.
          void refreshTaskViews(client)
          if (target.board) void client.invalidateQueries({ queryKey: ['crm', 'analytics', 'Task'] })
          if (lostResponse) throw new UnconfirmedWrite('Task move not confirmed', { cause: error })
        }
        throw error
      } finally { release?.() }
    },
    onError: (error, { target }) => reject(target, error),
  })
  function submit(target: Transition) {
    const { row, changes, status } = target
    if (command.isPending || locked(row.id) || !changes.length) return
    report(undefined)
    if (changes.length > 200) return reject(target, new RecordRequestError(400, 'planLimit'))
    if (!allowed(target)) return reject(target, new RecordRequestError(403))
    propose(target)
    if (!schema.kanban && status === 'completed' && row.ruleStates?.status?.requiresOutcome &&
      !changes.some(item => item.id === row.id && ('outcome' in item.values || 'boardId' in item.values))) {
      ask({ target, required: ['outcome'] })
      return
    }
    command.mutate({ id: row.id, target })
  }
  function close() {
    if (command.isPending) return
    propose(undefined)
    ask(undefined)
    report(undefined)
  }
  const row = prompt && targetRow({ ...prompt.target.row, object: 'Task' }, prompt.target.inputs)
  const editable = prompt && row && canSupplyFields(schema, row, prompt.required) && allowed(prompt.target)
  const code = failure?.error instanceof RecordRequestError ? failure.error.code : undefined
  const notice = failure && (failure.error instanceof UnconfirmedWrite
    ? <Alert dark={dark} tone="error" title={t('unconfirmed')} />
    : busyBookingTask(failure.error) === failure.target.row.id
    ? <TaskBookingConflict dark={dark} disabled={!allowed(failure.target)}
      keep={() => submit({ ...failure.target, changes: keepTaskInBacklog(failure.target.changes, failure.target.row.id) })} />
    : code && ['planLimit', 'orderUnavailable', 'orderMore'].includes(code)
      ? <Alert dark={dark} tone="error" title={i18n._('tasks.' + code)} />
      : <TaskTransitionAlert id={failure.target.row.id} status={failure.target.status} dark={dark} csrfToken={csrfToken}
        inline={!!prompt} open={prompt ? undefined : open} error={failure.error} />)
  const feedback = <>
    {rebooking.dialog}
    {command.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
    {prompt && row ? <TransitionDialog {...props} row={row} required={prompt.required}
      title={prompt.target.status === 'completed' ? i18n._('tasks.complete') : t('move')} confirmLabel={i18n._('tasks.confirm')}
      pending={command.isPending} denied={!editable} error={failure?.error} notice={notice} close={close}
      fieldFor={key => taskField(key, schema.fields[key], label => i18n._('tasks.' + label))}
      clear={() => report(undefined)} submit={values => submit(withFields(prompt.target, values))} /> : notice}
  </>
  const confirmed = command.isSuccess && command.data ? command.variables.target : undefined
  return { submit, reject, feedback, pending, busy: command.isPending || !!prompt, proposed, confirmed }
}
