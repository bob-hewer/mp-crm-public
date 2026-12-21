import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { RecordRequestError, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { DraftFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { commitCard, type Position } from './board-model'
import { RecordInput } from './RecordInput'
import { quiet, useLabels, type Screen } from './runtime'
import { useTaskLock } from './task-completion'
import { keepTaskInBacklog, busyBookingTask, refreshTaskViews, taskPlan, type TaskChange, type TaskGrant } from './task-model'
import { TaskBookingConflict, taskField } from './TaskPlanReview'
import { useTaskRebooking } from './TaskRebooking'
import { TaskTransitionAlert } from './TaskTransitionAlert'

type Transition = {
  row: RecordRow; status?: string; changes: TaskChange[]; sourceGrant?: TaskGrant
  board?: { acl: number; position?: Position }
}
type Props = Screen & {
  allowed: (change: TaskChange, source: Transition) => boolean
  open?: (id: string) => void
  track?: () => () => void
  saved?: (row: RecordRow) => void
  conflict?: (error: RecordRequestError) => void
}

function withOutcome(target: Transition, outcome: string) {
  return { ...target, changes: target.changes.map(change => change.id === target.row.id
    ? { ...change, values: { ...change.values, outcome } } : change) }
}

// A stage owns its status. Keep the explicit stage and the positions in
// the same plan, including when more than one column has the same outcome.
export function useTaskTransition(props: Props) {
  const { csrfToken, dark, open, schema } = props
  const { t, i18n, primary } = useLabels(dark)
  const client = useQueryClient()
  const { mutationKey, locked, pending } = useTaskLock()
  const latest = useRef(props)
  useLayoutEffect(() => { latest.current = props })
  const rebooking = useTaskRebooking(dark, csrfToken)
  const [prompt, ask] = useState<Transition>()
  const [result, change] = useState('')
  const [invalid, setInvalid] = useState<string>()
  const [failure, report] = useState<{ target: Transition; error: unknown }>()
  function allowed(target: Transition, current = props) {
    return target.changes.every(item => current.allowed(item, target))
  }
  function requestOutcome(target: Transition) {
    change('')
    setInvalid(undefined)
    ask(target)
  }
  function reject(target: Transition, error: unknown) {
    if (error instanceof RecordRequestError && [403, 404, 409].includes(error.status)) {
      ask(undefined)
      void client.invalidateQueries({ queryKey: ['crm', 'rights', 'Task'] })
      void client.invalidateQueries({ queryKey: ['crm', 'taskStages'] })
      void refreshTaskViews(client)
      props.conflict?.(error)
    } else if (target.status !== 'cancelled' && error instanceof RecordRequestError &&
      error.issues.some(issue => issue.code === 'task_outcome') &&
      !target.changes.some(item => item.id === target.row.id && 'outcome' in item.values)) {
      requestOutcome(target)
      return
    }
    report({ target, error })
  }
  const command = useMutation({
    ...quiet, mutationKey,
    mutationFn: async ({ target }: { id: string; target: Transition }) => {
      const release = props.track?.()
      try {
        const plan = await rebooking.preview(target.changes)
        if (!plan) return
        if (!allowed(target, latest.current)) throw new RecordRequestError(409)
        const { row, board } = target
        // A manual board owns a separate order and revision. Its writer
        // applies the previewed task values and the anchor atomically.
        const values = plan.changes[0].values
        const saved = board?.position && typeof values.status === 'string'
          ? await commitCard({ object: 'Task', id: row.id, version: row.version }, 'status', values.status,
            csrfToken, plan.key, board.position, typeof values.outcome === 'string' ? values.outcome : undefined)
          : (await taskPlan(plan.changes, csrfToken, plan.key)).find(item => item.id === row.id)
        if (saved) props.saved?.(saved)
        ask(undefined)
        await refreshTaskViews(client)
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
    if (status === 'completed' && row.ruleStates?.status?.requiresOutcome &&
      !changes.some(item => item.id === row.id && ('outcome' in item.values || 'boardId' in item.values))) {
      requestOutcome(target)
      return
    }
    command.mutate({ id: row.id, target })
  }
  function close() {
    if (command.isPending) return
    ask(undefined)
    change('')
    setInvalid(undefined)
    report(undefined)
  }
  const outcome = prompt && withOutcome(prompt, result)
  const editable = outcome && allowed(outcome)
  const code = failure?.error instanceof RecordRequestError ? failure.error.code : undefined
  const notice = failure && (busyBookingTask(failure.error) === failure.target.row.id
    ? <TaskBookingConflict dark={dark} disabled={!allowed(failure.target)}
      keep={() => submit({ ...failure.target, changes: keepTaskInBacklog(failure.target.changes, failure.target.row.id) })} />
    : code && ['planLimit', 'orderUnavailable', 'orderMore'].includes(code)
      ? <Alert dark={dark} tone="error" title={i18n._('tasks.' + code)} />
      : <TaskTransitionAlert id={failure.target.row.id} status={failure.target.status} dark={dark} csrfToken={csrfToken}
        inline={!!prompt} open={prompt ? undefined : open} error={failure.error} />)
  const feedback = <>
    {rebooking.dialog}
    {command.isPending && <span role="status">{t('loading')}</span>}
    {prompt && outcome ? <Modal open onClose={close} title={i18n._('tasks.complete')}>
      <DraftFields><FieldSet usage="admin" layout="tile">
        <div className="grid w-96 max-w-full gap-3 p-3">
          <h2 className="font-semibold">{i18n._('tasks.complete')}</h2>
          {editable ? <RecordInput mode="transition" name="outcome" dark={dark} csrfToken={csrfToken}
            field={taskField('outcome', schema.fields.outcome, key => i18n._('tasks.' + key))}
            row={{ ...prompt.row, object: 'Task', values: { ...prompt.row.values, outcome: result } }}
            onChange={patch => { change(String(patch.outcome ?? '')); report(undefined) }}
            onInvalid={(_, issue) => setInvalid(issue)} disabled={command.isPending} /> :
            <Alert dark={dark} tone="warning" title={t('denied')} />}
          {notice}
          <div className="flex justify-end gap-2">
            <ButtonControl appearance={dialogSecondary(dark)} disabled={command.isPending} label={t('cancel')} onClick={close} />
            <ButtonControl appearance={primary} label={i18n._('tasks.confirm')} onClick={() => submit(outcome)}
              disabled={command.isPending || !editable || !!invalid || !result.trim()} />
          </div>
        </div>
      </FieldSet></DraftFields>
    </Modal> : notice}
  </>
  return { submit, reject, feedback, pending, busy: command.isPending || !!prompt }
}
