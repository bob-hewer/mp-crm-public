import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconMathFunction, IconRoute, IconX } from '@tabler/icons-react'
import { useContext, useRef, useState } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { buttonTone } from '../ui/button-preview'
import type { Command } from '../ui/ActionMenu'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { feedbackLabels } from '../ui/feedback/messages'
import { Modal } from '../ui/Modal'
import { ShellAction } from '../ui/shell/ShellChrome'
import type { ShellLabels } from '../ui/shell/shell-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels, useSubject } from './runtime'
import { actionScopes, buttonSchema, kinds, parameters, taskSchema, workflowKey as name } from './workflow-model'
import { parameterTitle } from './workflow-labels'
import { ActionIcon, LaunchButton } from './WorkflowButton'
import { LaunchFormula, WorkflowInput, readWorkflowValue, type WorkflowValue } from './WorkflowInput'
import { useInputLabels } from './input-labels'
import { WorkflowTargets } from './WorkflowTargets'

const receipt = z.object({ version: z.int().positive() })
export const actionSchema = receipt.extend({
  key: name, object: z.string(), label: z.string(), scope: z.enum(actionScopes), outgoing: z.boolean().optional(), inline: z.boolean().optional(),
  parameters: parameters.optional(), placements: z.string().array().optional(), button: buttonSchema.optional(),
})
export const runSchema = z.object({
  id: z.guid(), object: z.string(), recordId: z.guid().optional(), node: z.string(), process: name,
  waitRevision: z.int().positive().optional(), recordLabel: z.string().optional(), processLabel: z.string().optional(),
  nodeLabel: z.string().optional(), nodeKind: z.string().optional(),
  status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  delivery: z.enum(['task', 'inline']).optional(), root: z.guid().optional(),
  taskMove: z.object({ field: z.enum(['outcome', 'taskTypeId', 'listId', 'stageId', 'resourceId']), boardId: z.guid().optional() }).optional(),
  form: parameters.optional(), task: taskSchema.optional(), approval: z.boolean().optional(), parent: z.guid().optional(),
})
type Action = z.infer<typeof actionSchema>
type Task = z.infer<typeof runSchema>
export function workflowNodeTitle(step: Pick<Task, 'nodeLabel' | 'nodeKind'>, w: (key: string) => string) {
  return step.nodeLabel?.trim() || w(kinds.find(kind => kind === step.nodeKind) ?? 'historyStep')
}

export function workflowTaskTitle(task: Task, w: (key: string) => string) {
  if (task.taskMove) return w({
    resourceId: 'taskMoveBook', outcome: 'taskMoveComplete', taskTypeId: 'taskMoveChangeType',
    listId: 'historyMoveList', stageId: 'historyMoveStage',
  }[task.taskMove.field])
  const step = task.nodeLabel || task.nodeKind ? workflowNodeTitle(task, w) : w(task.approval ? 'approval' : 'form')
  return task.task?.title?.trim() || [task.processLabel, step].filter(Boolean).join(' · ')
}

export type WorkflowSelection = { title: string } & ({ task: Task } | { action: z.infer<typeof actionSchema> })
type Props = Screen & { id: string }

export function controlDenied(error: unknown) {
  return error instanceof RecordRequestError && [401, 403, 404].includes(error.status)
}

export async function publishedActions(signal?: AbortSignal) {
  const { items } = z.object({ items: actionSchema.array() }).parse(await request('actions', { method: 'GET' }, signal))
  return items.filter(item => item.placements?.includes('button'))
}

export function usePublishedActions(enabled: boolean) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: ['crm', 'actions', subject],
    queryFn: ({ signal }) => publishedActions(signal),
  })
}

export function GlobalActions({ dark, csrfToken, labels }: Pick<Screen, 'dark' | 'csrfToken'> & { labels: ShellLabels }) {
  const actions = usePublishedActions(true)
  const [picked, pick] = useState<Action>()
  const buttons = actions.isError ? [] : actions.data?.filter(item => item.scope === 'global') ?? []
  return <>
    {!!buttons.length && <ShellAction action="globalActions" t={labels}>{close =>
      <div className="flex min-w-0 flex-wrap gap-2">
        {buttons.map(item => <LaunchButton key={item.key} dark={dark} label={item.label} button={item.button}
          onClick={() => { close(); pick(item) }} />)}
      </div>}
    </ShellAction>}
    {picked && <WorkflowDialog dark={dark} csrfToken={csrfToken} close={() => pick(undefined)}
      picked={{ action: picked, title: picked.button?.label || picked.label }} />}
  </>
}

async function previewAction(action: Action, csrfToken: string, body: object) {
  const result = await request('actions/' + action.key + '/preview', { method: 'POST', csrfToken, body })
  const { version } = receipt.parse(result)
  if (version !== action.version) throw new RecordRequestError(409)
  return version
}

async function startAction(action: Action, csrfToken: string, body: object, idempotencyKey: string) {
  const result = await request('actions/' + action.key + '/run', { method: 'POST', csrfToken, body, idempotencyKey })
  return receipt.extend({ id: z.guid() }).parse(result).id
}

// A click already identifies the complete request for a parameterless record
// action. Keep the two server checks and replay a lost response with its
// original key. Never launch from an effect or on opening a card.
export function useRecordAction(dark: boolean, csrfToken: string) {
  const { t, i18n, problem } = useLabels(dark)
  const pending = useRef(false)
  const retries = useRef(new Map<string, string>())
  const run = useMutation({
    ...quiet,
    mutationFn: async ({ action, id }: { action: Action; id: string }) => {
      const body = { id }
      const command = JSON.stringify([action.key, action.version, id])
      let key = retries.current.get(command)
      if (!key) {
        await previewAction(action, csrfToken, body)
        key = crypto.randomUUID()
        retries.current.set(command, key)
      }
      const root = await startAction(action, csrfToken, body, key)
      retries.current.delete(command)
      return action.inline ? root : undefined
    },
    onSettled: () => { pending.current = false },
  })
  function launch(action: Action, id: string | undefined, edit: () => void) {
    if (pending.current) return
    if (!id || action.scope !== 'record' || Object.keys(action.parameters ?? {}).length) return edit()
    pending.current = true
    run.mutate({ action, id })
  }
  const message = run.error ? run.error instanceof RecordRequestError && run.error.status === 409
    ? i18n._('flow.changed') : problem(run.error) : i18n._(run.isSuccess ? run.variables?.action.outgoing ? 'workflows.webhookQueued' : 'flow.started' : 'flow.pending')
  return {
    launch, busy: run.isPending,
    feedback: !run.isIdle && <div className="flex items-center gap-1 text-sm">
      <span role={run.isError ? 'alert' : 'status'}>{message}</span>
      {run.data && <InlineForms dark={dark} csrfToken={csrfToken} root={run.data} close={() => run.reset()} />}
      {!run.isPending && <ButtonControl label={t('close')} iconOnly leading={<IconX />}
        appearance={dialogSecondary(dark, 'sm')} onClick={() => run.reset()} />}
    </div>,
  }
}

export function useCardActions({ dark, csrfToken, schema, id }: Props, enabled: boolean, disabled: boolean) {
  const { i18n } = useLabels(dark)
  const catalog = usePublishedActions(enabled)
  const direct = useRecordAction(dark, csrfToken)
  const [picked, pick] = useState<{ title: string; action: Action }>()
  const visible = enabled && !catalog.isError
    ? catalog.data?.filter(item => item.object === schema.object && item.scope === 'record') ?? [] : []
  const buttons = visible.map(item => {
    const label = item.button?.label || item.label || i18n._('workflows.action')
    return {
      id: 'action-' + item.key, label, button: item.button, icon: <ActionIcon button={item.button} />,
      disabled: disabled || direct.busy, onClick: () => direct.launch(item, id, () => pick({ title: label, action: item })),
    }
  })
  return {
    catalog, buttons,
    controls: <>
      {direct.feedback}
      {picked && <WorkflowDialog id={id} dark={dark} csrfToken={csrfToken} picked={picked} close={() => pick(undefined)}
        paused={disabled || !visible.some(item => item.key === picked.action.key && item.version === picked.action.version)} />}
    </>,
  }
}

export function useListActions({ dark, csrfToken, schema, checked, matching, ready }: Screen & {
  checked?: ReadonlyMap<string, number>; matching?: boolean; ready: boolean
}) {
  const { i18n, input } = useLabels(dark)
  const direct = useRecordAction(dark, csrfToken)
  const actions = usePublishedActions(true)
  const [picked, pick] = useState<{ action: z.infer<typeof actionSchema>; title: string; ids?: string[] }>()
  const available = actions.isError ? [] : actions.data?.filter(item => item.object === schema.object) ?? []
  const recordActions = available.filter(item => item.scope === 'record')
  const visible = available.filter(item => {
    // Workflow launches require explicit IDs, never a filter or a selection token.
    if (matching) return false
    if (!checked) return item.scope === 'object'
    return item.scope === 'selection' || (item.scope === 'record' && checked.size === 1)
  })
  const excessive = !!checked && checked.size > 200
  const disabled = !!checked && (!ready || !checked.size || excessive)
  return {
    canSelect: available.some(item => item.scope !== 'object'),
    rowCommands: recordActions.length ? (id: string): Command[] => recordActions.map(item => {
      const title = item.button?.label || item.label || i18n._('workflows.action')
      return { id: 'action-' + item.key, label: title, icon: <ActionIcon button={item.button} />, disabled: !ready || direct.busy,
        onClick: () => direct.launch(item, id, () => pick({ title, action: item, ids: [id] })) }
    }) : undefined,
    buttons: !!visible.length && <div role="group" aria-label={i18n._('workflows.actions')}
      className="flex min-w-0 max-w-[35cqw] items-center gap-1 overflow-x-auto @max-2xl:max-w-full">
      {visible.map(item => {
        const title = item.button?.label || item.label || i18n._('workflows.action')
        return <LaunchButton key={item.key} dark={dark} label={title} button={item.button} disabled={disabled || direct.busy}
          onClick={() => {
            const ids = checked && Array.from(checked.keys())
            direct.launch(item, ids?.[0], () => pick({ title, action: item, ids }))
          }} />
      })}
    </div>,
    controls: <>
      {direct.feedback}
      {actions.isError && <div className="px-3 py-1">
        <ButtonControl label={i18n._('workflows.retryActions')} leading={<IconRoute />} appearance={input}
          disabled={actions.isFetching} onClick={() => void actions.refetch()} />
      </div>}
      {excessive && !!visible.length && <p role="status" className="text-sm text-muted">{i18n._('workflows.maxTargets')}</p>}
      {picked && <WorkflowDialog dark={dark} csrfToken={csrfToken} picked={picked} ids={picked.ids}
        paused={!!picked.ids && !ready} close={() => pick(undefined)} />}
    </>,
  }
}

const assignmentPage = z.object({ items: runSchema.array(), nextCursor: z.string().min(1).optional() })

export async function workflowInboxPage(signal: AbortSignal, params?: URLSearchParams) {
  const path = params ? 'workflow-inbox?' + params : 'workflow-inbox'
  return assignmentPage.parse(await request(path, { method: 'GET' }, signal))
}

// Only an explicitly launched process with an inline form opens a short
// observation window. Longer waits remain available in the regular inbox.
function InlineForms({ dark, csrfToken, root, close }: Pick<Props, 'dark' | 'csrfToken'> & { root: string; close: () => void }) {
  const { i18n, t, action, problem } = useLabels(dark)
  const subject = useSubject()
  const [generation, resume] = useState(0)
  const inbox = useQuery({
    ...quiet, queryKey: ['crm', 'workflowInbox', subject, root, generation],
    queryFn: async ({ signal }) => {
      const current = runSchema.parse(await request('workflow-runs/' + root, { method: 'GET' }, signal))
      if (['completed', 'failed', 'cancelled'].includes(current.status)) return { done: true }
      if (current.status === 'waiting' && current.delivery === 'inline' && current.form) return { task: current }
      const seen = new Set<string>()
      let page = await workflowInboxPage(signal)
      for (;;) {
        const task = page.items.find(row => row.root === root && row.status === 'waiting' && row.delivery === 'inline')
        if (task || !page.nextCursor) return { task }
        if (seen.has(page.nextCursor)) throw new RecordRequestError(409)
        seen.add(page.nextCursor)
        page = await workflowInboxPage(signal, new URLSearchParams({ cursor: page.nextCursor }))
      }
    },
    refetchInterval: query => query.state.error || query.state.data?.done || query.state.data?.task ||
      query.state.dataUpdateCount >= 30 ? false : 1500,
    refetchOnWindowFocus: false,
  })
  if (inbox.error) return <>
    <Alert dark={dark} tone="error" title={problem(inbox.error)} />
    <ButtonControl label={t('retry')} appearance={action} disabled={inbox.isFetching} onClick={() => void inbox.refetch()} />
  </>
  const task = inbox.data?.task
  return task && <WorkflowDialog key={generation} dark={dark} csrfToken={csrfToken} close={close}
    picked={{ title: workflowTaskTitle(task, key => i18n._('workflows.' + key)), task }} onAnswer={() => resume(value => value + 1)} />
}

export function WorkflowDialog({ dark, csrfToken, id, ids, picked, paused, withdrawn, close, onAnswer, allowExpressions }: Pick<Props, 'dark' | 'csrfToken'> & {
  allowExpressions?: boolean; id?: string; ids?: string[]; picked: WorkflowSelection; paused?: boolean
  withdrawn?: boolean; close: () => void; onAnswer?: () => void
}) {
  const { t, i18n, input, primary, problem } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const client = useQueryClient()
  const subject = useSubject()
  const refreshAssignments = () => client.invalidateQueries({ queryKey: ['crm', 'workflowAssignments', subject] })
  const text = (key: string) => i18n._('flow.' + key)
  const w = (key: string) => i18n._('workflows.' + key)
  const task = 'task' in picked ? picked.task : undefined
  const action = 'action' in picked ? picked.action : undefined
  const approval = task?.approval === true && task.form?.approved?.kind === 'boolean'
  const approve = task?.task?.approve || text('approve')
  const reject = task?.task?.reject || i18n._('workflows.reject')
  const fields = Object.entries(task?.form ?? action?.parameters ?? {})
  const [draft, setDraft] = useState<Record<string, WorkflowValue>>({})
  const [formulas, setFormulas] = useState<Record<string, { active: boolean; source: string }>>({})
  const { t: inputLabel } = useInputLabels()
  const [issues, setIssues] = useState<Record<string, string>>({})
  const [validated, setValidated] = useState<{ body: object; version: number }>()
  const [started, setStarted] = useState<string>()
  const [answered, setAnswered] = useState(false)
  const [confirm, ask] = useState(false)
  const [leaving, discard] = useState(false)
  const [targets, select] = useState<string[]>(ids ?? (id ? [id] : []))
  const needsTargets = (action?.scope === 'record' || action?.scope === 'selection') && !id && !ids
  const invalidTargets = action?.scope === 'record' ? targets.length !== 1 :
    action?.scope === 'selection' && (!targets.length || targets.length > 200)
  const key = useRef<string | undefined>(undefined)
  const status = useQuery({
    ...quiet, enabled: false, queryKey: ['crm', 'process', started],
    queryFn: async ({ signal }) => runSchema.parse(await request('workflow-runs/' + started, { method: 'GET' }, signal)),
  })
  const submit = useMutation({
    ...quiet,
    mutationFn: async (decision: boolean | undefined) => {
      if (validated && action) {
        key.current ??= crypto.randomUUID()
        setStarted(await startAction(action, csrfToken, validated.body, key.current))
        return
      }
      const issues: Record<string, string> = {}
      const inputBindings: Record<string, { expression: string }> = {}
      const values: Record<string, unknown> = {}
      const feedback = feedbackLabels(i18n.locale === 'en' ? 'en' : 'ru')
      for (const [name, field] of fields) {
        if (approval && name === 'approved') {
          if (decision === undefined) throw new RecordRequestError(400)
          values.approved = decision
          continue
        }
        if (action && formulas[name]?.active) {
          const expression = formulas[name].source.trim()
          if (!expression) issues[name] = i18n._('auth.required')
          else inputBindings[name] = { expression }
          continue
        }
        const value = Object.hasOwn(draft, name) ? draft[name] : ''
        if (!value) {
          if (field.required) issues[name] = i18n._('auth.required')
          continue
        }
        const parsed = readWorkflowValue(field, value, timeZone, feedback, w)
        if (parsed.issue) issues[name] = parsed.issue
        else values[name] = parsed.value
      }
      setIssues(issues)
      if (Object.keys(issues).length) return
      if (task) {
        await request('workflow-runs/' + task.id + '/answer', {
          method: 'POST', csrfToken, body: { node: task.node, waitRevision: task.waitRevision, values },
        })
        setAnswered(true)
        onAnswer?.()
        void refreshAssignments()
      } else if (action) {
        const body = {
          ...(action.scope === 'record' ? { id: targets[0] } : action.scope === 'selection' ? { ids: targets } : {}),
          ...(Object.keys(values).length ? { values } : {}),
          ...(Object.keys(inputBindings).length ? { inputBindings } : {}),
        }
        const version = await previewAction(action, csrfToken, body)
        setValidated({ body, version })
      }
    },
    onError: async error => {
      // Keep submission blocked until the card has checked whether this question still exists.
      if (task && (controlDenied(error) || error instanceof RecordRequestError && error.status === 409)) {
        await refreshAssignments()
      }
      const field = error instanceof RecordRequestError && error.workflowIssue?.input
      if (field && fields.some(([name]) => name === field)) setIssues({ [field]: text('invalid') })
    },
  })
  const control = useMutation({
    ...quiet,
    mutationFn: async (operation: 'cancel' | 'retry') => {
      await request('workflow-runs/' + started + '/' + operation, { method: 'POST', csrfToken })
      await status.refetch()
    },
  })
  const pending = submit.isPending || control.isPending
  const error = submit.error ?? control.error ?? status.error
  const main = { ...primary, size: 'md' } as const
  const state = !status.error && status.data?.status
  function dismiss() {
    if (pending) return
    // An unfinished approval must never be submitted by a close command.
    if (!answered && !started && (Object.values(draft).some(Boolean) || Object.values(formulas).some(fx => fx.source) || (needsTargets && targets.length) ||
      approval && submit.isError && !withdrawn)) discard(true)
    else close()
  }
  return <Modal open initialFocus={needsTargets ? 'dialog' : 'first'} onClose={dismiss} title={picked.title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full grid-cols-1 gap-4 p-4">
        <h2 className="font-semibold wrap-anywhere">{picked.title}</h2>
        {task?.taskMove && task.recordLabel && !withdrawn && !answered &&
          <p className="text-sm text-muted wrap-anywhere">{task.recordLabel}</p>}
        {task?.task?.description && !withdrawn && !answered &&
          <p className="text-sm whitespace-pre-wrap wrap-anywhere">{task.task.description}</p>}
        {answered ? <Alert tone="success" dark={dark} title={text('answered')} /> :
          withdrawn ? <Alert tone="info" dark={dark} title={i18n._('tasks.assignmentClosed')} /> :
          started && action?.outgoing ? <Alert tone="success" dark={dark} title={w('webhookQueued')} /> :
          started ? <>
            <Alert tone="success" dark={dark} title={text('started')} />
            {action?.inline && <InlineForms dark={dark} csrfToken={csrfToken} root={started} close={close} />}
            {state && status.data && <p role="status">{text(state)} · {workflowNodeTitle(status.data, w)}</p>}
            <ButtonControl label={text('status')} appearance={dialogSecondary(dark)} disabled={pending || status.isFetching}
              onClick={() => { control.reset(); void status.refetch() }} />
            {state === 'failed' && !controlDenied(control.error) && <ButtonControl label={text('retry')} appearance={main} disabled={pending || status.isFetching}
              onClick={() => control.mutate('retry')} />}
            {state && !controlDenied(control.error) && !status.data?.parent && !['completed', 'cancelled'].includes(state) &&
              <ButtonControl label={text('cancel')} appearance={dialogSecondary(dark)} disabled={pending || status.isFetching} onClick={() => ask(true)} />}
          </> : <>
            {ids && <p className="text-sm text-muted">{i18n._('workflows.selection')} · {ids.length}</p>}
            {needsTargets && <WorkflowTargets dark={dark} csrfToken={csrfToken} object={action.object}
              multiple={action.scope === 'selection'} disabled={pending} change={ids => {
                select(ids)
                setValidated(undefined)
                key.current = undefined
                submit.reset()
              }} />}
            {fields.map(([name, field]) => {
              if (approval && name === 'approved') return null
              const label = task?.taskMove?.field === 'resourceId'
                ? i18n._(name === 'resourceId' ? 'workflows.taskMovePerson' : name === 'start' ? 'workflows.taskMoveStart' : 'workflows.taskMoveEnd')
                : task?.taskMove?.field === name
                ? w({ outcome: 'taskMoveOutcome', taskTypeId: 'taskMoveType', stageId: 'targetStage', listId: 'targetList' }[task.taskMove.field])
                : approval && name === 'comment' ? w('approvalComment') : parameterTitle(name, field, w)
              function invalidate() {
                setIssues(previous => ({ ...previous, [name]: '' }))
                setValidated(undefined)
                key.current = undefined
                submit.reset()
              }
              function update(value: WorkflowValue) {
                setDraft(previous => ({ ...previous, [name]: value }))
                invalidate()
              }
              function formula(active: boolean, source = formulas[name]?.source ?? '') {
                setFormulas(previous => ({ ...previous, [name]: { active, source } }))
                invalidate()
              }
              const issue = Object.hasOwn(issues, name) ? issues[name] : undefined
              if (action && formulas[name]?.active) return <LaunchFormula key={name} dark={dark} label={label}
                disabled={pending} issue={issue} scope={action.scope} value={formulas[name].source} change={formula} />
              const entry = <WorkflowInput key={name} dark={dark} csrfToken={csrfToken} field={field} label={label} required={field.required}
                taskTypeBoard={task?.taskMove && ['taskTypeId', 'listId', 'stageId'].includes(task.taskMove.field)
                  ? task.taskMove.boardId ?? null : undefined}
                bookingBoard={task?.taskMove?.field === 'resourceId' ? task.taskMove.boardId ?? null : undefined}
                value={Object.hasOwn(draft, name) ? draft[name] : ''} change={update}
                issue={issue} disabled={pending} />
              if (!allowExpressions || !action) return entry
              return <div key={name} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1">{entry}
                <ButtonControl label={label + ' · ' + inputLabel('formulaMode')} appearance={{ ...input, variant: 'ghost' }}
                  iconOnly leading={<IconMathFunction />} disabled={pending} onClick={() => formula(true)} />
              </div>
            })}
            {validated && <Alert tone="info" dark={dark} title={i18n._('flow.ready', { version: validated.version })} />}
            {paused && <Alert tone="warning" dark={dark} title={t('reconnect')} />}
            {approval ? <div className="flex flex-wrap gap-2">
              {task.task?.decision !== 'reject' && <ButtonControl label={approve} appearance={{ ...main, tone: buttonTone(dark, 'green') }} disabled={pending || paused}
                onClick={() => submit.mutate(true)} />}
              {task.task?.decision !== 'approve' && <ButtonControl label={reject} appearance={{ ...input, tone: buttonTone(dark, 'red') }} disabled={pending || paused}
                onClick={() => submit.mutate(false)} />}
            </div> : <ButtonControl label={validated && action?.outgoing ? w('sendWebhook') : text(task ? 'answer' : validated ? 'start' : 'preview')}
              disabled={pending || invalidTargets || paused}
              appearance={main} onClick={() => submit.mutate(undefined)} />}
          </>}
        {error && !withdrawn && <Alert tone="error" dark={dark} title={error instanceof RecordRequestError && error.status === 409
          ? text('changed') : problem(error)} description={approval && submit.isError ? (submit.variables ? approve : reject) : undefined} />}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={dismiss} disabled={pending} />
        {leaving && <MessageDialog open dark={dark} size="md" tone="warning" title={t('unsaved')}
          cancelLabel={t('cancel')} onClose={() => discard(false)} confirm={{ label: t('discard'), onClick: close }} />}
        {confirm && <ConfirmWorkflowCancel dark={dark} close={() => ask(false)} cancel={() => control.mutate('cancel')} />}
      </div>
    </FieldSet>
  </Modal>
}

export function ConfirmWorkflowCancel({ dark, close, cancel }: { dark: boolean; close: () => void; cancel: () => void }) {
  const { t, i18n } = useLabels(dark)
  return <MessageDialog open dark={dark} size="md" tone="warning" title={i18n._('workflows.confirmCancel')}
    cancelLabel={t('cancel')} onClose={close} confirm={{ label: t('confirm'), onClick: () => { close(); cancel() } }} />
}
