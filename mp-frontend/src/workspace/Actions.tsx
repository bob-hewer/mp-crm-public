import { useMutation, useQuery } from '@tanstack/react-query'
import { IconChecklist, IconRoute, IconX } from '@tabler/icons-react'
import { useContext, useRef, useState } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { buttonTone } from '../ui/button-preview'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { feedbackLabels } from '../ui/feedback/messages'
import { Modal } from '../ui/Modal'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels, useSubject } from './runtime'
import { buttonSchema, parameters, scopes, taskSchema, workflowKey as name } from './workflow-model'
import { ActionIcon, LaunchButton } from './WorkflowButton'
import { WorkflowInput, readWorkflowValue, type WorkflowValue } from './WorkflowInput'
import { WorkflowTargets } from './WorkflowTargets'

const receipt = z.object({ version: z.int().positive() })
export const actionSchema = receipt.extend({
  key: name, object: z.string(), label: z.string(), scope: z.enum(scopes),
  parameters: parameters.optional(), placements: z.string().array().optional(), button: buttonSchema.optional(),
})
export const runSchema = z.object({
  id: z.guid(), object: z.string(), recordId: z.guid().optional(), node: z.string(), process: name,
  status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  form: parameters.optional(), task: taskSchema.optional(), approval: z.boolean().optional(), parent: z.guid().optional(),
})
type Action = z.infer<typeof actionSchema>
type Task = z.infer<typeof runSchema>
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
      await startAction(action, csrfToken, body, key)
      retries.current.delete(command)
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
    ? i18n._('flow.changed') : problem(run.error) : i18n._(run.isSuccess ? 'flow.started' : 'flow.pending')
  return {
    launch, busy: run.isPending,
    feedback: !run.isIdle && <div className="flex items-center gap-1 text-sm">
      <span role={run.isError ? 'alert' : 'status'}>{message}</span>
      {!run.isPending && <ButtonControl label={t('close')} iconOnly leading={<IconX />}
        appearance={dialogSecondary(dark, 'sm')} onClick={() => run.reset()} />}
    </div>,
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
      const title = item.button?.label || item.label || item.key
      return { id: 'action-' + item.key, label: title, icon: <ActionIcon button={item.button} />, disabled: !ready || direct.busy,
        onClick: () => direct.launch(item, id, () => pick({ title, action: item, ids: [id] })) }
    }) : undefined,
    buttons: !!visible.length && <div role="group" aria-label={i18n._('workflows.actions')}
      className="flex min-w-0 max-w-[35cqw] items-center gap-1 overflow-x-auto @max-2xl:max-w-full">
      {visible.map(item => {
        const title = item.button?.label || item.label || item.key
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

export function useWorkflowInbox(enabled: boolean) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: ['crm', 'workflowInbox', subject],
    queryFn: async ({ signal }) => z.object({ items: runSchema.array() })
      .parse(await request('workflow-inbox', { method: 'GET' }, signal)).items,
  })
}

export function Actions(props: Props) {
  const { dark, schema, id } = props
  const direct = useRecordAction(dark, props.csrfToken)
  const { t, action, i18n } = useLabels(dark)
  const [picked, pick] = useState<WorkflowSelection>()
  const title = i18n._('flow.title')
  const actions = usePublishedActions(false)
  const inbox = useWorkflowInbox(false)
  function refresh() {
    void actions.refetch({ cancelRefetch: false })
    void inbox.refetch({ cancelRefetch: false })
  }
  const commands: Command[] = []
  if (!inbox.isFetching && !inbox.error) {
    for (const task of inbox.data ?? []) {
      if (task.object !== schema.object || task.recordId !== id || task.status !== 'waiting') continue
      const title = task.task?.title || [i18n._('flow.task'), task.process, task.node].join(' · ')
      commands.push({ id: task.id, label: title, icon: <IconChecklist />, onClick: () => pick({ title, task }) })
    }
  }
  if (!actions.isFetching && !actions.error) {
    for (const item of actions.data ?? []) {
      if (item.object !== schema.object || item.scope !== 'record') continue
      const title = item.button?.label || item.label || item.key
      commands.push({ id: item.key, label: title, icon: <ActionIcon button={item.button} />, disabled: direct.busy,
        onClick: () => direct.launch(item, id, () => pick({ title, action: item })) })
    }
  }
  if (actions.error || inbox.error)
    commands.push({ id: 'retry-load', label: t('retry'), onClick: refresh })
  const pending = !commands.length && (actions.isFetching || inbox.isFetching)
  if (!commands.length && !pending)
    commands.push({ id: 'empty-menu', label: i18n._('flow.none'), disabled: true, onClick: () => {} })
  return <>
    {direct.feedback}
    <ActionMenu label={title} items={commands} appearance={action} pendingLabel={pending ? t('loading') : undefined}
      trigger={<ButtonControl iconOnly label={title} leading={<IconRoute />} appearance={action} onClick={refresh}
        onKeyDown={event => { if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) refresh() }} />} />
    {picked && <WorkflowDialog {...props} picked={picked} close={() => pick(undefined)} />}
  </>
}

export function WorkflowDialog({ dark, csrfToken, id, ids, picked, paused, close }: Pick<Props, 'dark' | 'csrfToken'> & {
  id?: string; ids?: string[]; picked: WorkflowSelection; paused?: boolean; close: () => void
}) {
  const { t, i18n, input, primary, problem } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const text = (key: string) => i18n._('flow.' + key)
  const task = 'task' in picked ? picked.task : undefined
  const action = 'action' in picked ? picked.action : undefined
  const approval = task?.approval === true && task.form?.approved?.kind === 'boolean'
  const approve = task?.task?.approve || text('approve')
  const reject = task?.task?.reject || i18n._('workflows.reject')
  const fields = Object.entries(task?.form ?? action?.parameters ?? {})
  const [draft, setDraft] = useState<Record<string, WorkflowValue>>({})
  const [issues, setIssues] = useState<Record<string, string>>({})
  const [validated, setValidated] = useState<{ body: object; version: number }>()
  const [started, setStarted] = useState<string>()
  const [answered, setAnswered] = useState(false)
  const [confirm, ask] = useState(false)
  const [leaving, discard] = useState(false)
  const [targets, select] = useState<string[]>(ids ?? (id ? [id] : []))
  const needsTargets = !!action && action.scope !== 'object' && !id && !ids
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
      const values: Record<string, unknown> = {}
      const feedback = feedbackLabels(i18n.locale === 'en' ? 'en' : 'ru')
      for (const [name, field] of fields) {
        if (approval && name === 'approved') {
          if (decision === undefined) throw new RecordRequestError(400)
          values.approved = decision
          continue
        }
        const value = Object.hasOwn(draft, name) ? draft[name] : ''
        if (!value) {
          if (field.required) issues[name] = i18n._('auth.required')
          continue
        }
        const parsed = readWorkflowValue(field.kind, value, timeZone, feedback)
        if (parsed.issue) issues[name] = parsed.issue
        else values[name] = parsed.value
      }
      setIssues(issues)
      if (Object.keys(issues).length) return
      if (task) {
        await request('workflow-runs/' + task.id + '/answer', {
          method: 'POST', csrfToken, body: { node: task.node, values },
        })
        setAnswered(true)
      } else if (action) {
        const body = {
          ...(action.scope === 'record' ? { id: targets[0] } : action.scope === 'selection' ? { ids: targets } : {}),
          ...(Object.keys(values).length ? { values } : {}),
        }
        const version = await previewAction(action, csrfToken, body)
        setValidated({ body, version })
      }
    },
    onError: error => {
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
    if (!answered && !started && (Object.values(draft).some(Boolean) || (needsTargets && targets.length) ||
      approval && submit.isError)) discard(true)
    else close()
  }
  return <Modal open initialFocus={needsTargets ? 'dialog' : 'first'} onClose={dismiss} title={picked.title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full grid-cols-1 gap-4 p-4">
        <h2 className="font-semibold wrap-anywhere">{picked.title}</h2>
        {task?.task?.description && !answered &&
          <p className="text-sm whitespace-pre-wrap wrap-anywhere">{task.task.description}</p>}
        {answered ? <Alert tone="success" dark={dark} title={text('answered')} /> :
          started ? <>
            <Alert tone="success" dark={dark} title={text('started')} description={started} />
            {state && <p role="status">{text(state)} · {status.data?.node}</p>}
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
            {fields.map(([name, { kind, required, label: caption }]) => {
              if (approval && name === 'approved') return null
              const label = caption || name
              function update(value: WorkflowValue) {
                setDraft(previous => ({ ...previous, [name]: value }))
                setIssues(previous => ({ ...previous, [name]: '' }))
                setValidated(undefined)
                key.current = undefined
                submit.reset()
              }
              return <WorkflowInput key={name} dark={dark} kind={kind} label={label} required={required}
                value={Object.hasOwn(draft, name) ? draft[name] : ''} change={update}
                issue={Object.hasOwn(issues, name) ? issues[name] : undefined} disabled={pending} />
            })}
            {validated && <Alert tone="info" dark={dark} title={i18n._('flow.ready', { version: validated.version })} />}
            {paused && <Alert tone="warning" dark={dark} title={t('reconnect')} />}
            {approval ? <div className="flex flex-wrap gap-2">
              <ButtonControl label={approve} appearance={{ ...main, tone: buttonTone(dark, 'green') }} disabled={pending}
                onClick={() => submit.mutate(true)} />
              <ButtonControl label={reject} appearance={{ ...input, tone: buttonTone(dark, 'red') }} disabled={pending}
                onClick={() => submit.mutate(false)} />
            </div> : <ButtonControl label={text(task ? 'answer' : validated ? 'start' : 'preview')}
              disabled={pending || invalidTargets || paused}
              appearance={main} onClick={() => submit.mutate(undefined)} />}
          </>}
        {error && <Alert tone="error" dark={dark} title={error instanceof RecordRequestError && error.status === 409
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
