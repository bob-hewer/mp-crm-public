import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconMathFunction, IconRoute, IconX } from '@tabler/icons-react'
import { useContext, useRef, useState } from 'react'
import { z } from 'zod'
import { refreshLiveRecords } from '../record-live'
import { refreshTaskViews } from './task-model'
import { request, RecordRequestError, UnconfirmedWrite } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { buttonTone } from '../ui/button-preview'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { feedbackLabels } from '../ui/feedback/messages'
import { Modal } from '../ui/Modal'
import { ChangesDialog } from '../ui/SettingsDialog'
import { ShellAction } from '../ui/shell/ShellChrome'
import type { ShellLabels } from '../ui/shell/shell-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels, useSubject } from './runtime'
import { actionScopes, buttonSchema, kinds, parameters, taskSchema, workflowKey as name } from './workflow-model'
import { parameterTitle, workflowFeedback } from './workflow-labels'
import { actionColor, actionIcon, LaunchButton } from './WorkflowButton'
import { LaunchFormula, WorkflowInput, compatibleInput, projectInput, readWorkflowValue, type WorkflowValue } from './WorkflowInput'
import { useInputLabels } from './input-labels'
import { WorkflowTargets } from './WorkflowTargets'

const receipt = z.object({ version: z.int().positive() })
const launchSchema = receipt.extend({ id: z.guid(), outgoing: z.boolean().optional(), inline: z.boolean().optional() })
const acceptedAction = receipt.extend({ id: z.guid(), inline: z.boolean().optional(), launches: launchSchema.array().min(1).optional() })
type Launch = z.infer<typeof launchSchema>
export const actionSchema = receipt.extend({
  key: name, object: z.string(), label: z.string(), disabled: z.boolean().optional(), scope: z.enum(actionScopes), outgoing: z.boolean().optional(), inline: z.boolean().optional(),
  parameters: parameters.optional(), placements: z.string().array().optional(), button: buttonSchema.optional(),
})
export const runSchema = z.object({
  id: z.guid(), object: z.string(), recordId: z.guid().optional(), node: z.string(), process: name,
  taskId: z.guid().optional(), waitRevision: z.int().positive().optional(), recordLabel: z.string().optional(), processLabel: z.string().optional(),
  nodeLabel: z.string().optional(), nodeKind: z.string().optional(),
  status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  delivery: z.enum(['task', 'inline']).optional(), root: z.guid().optional(),
  taskMove: z.object({ field: z.enum(['outcome', 'taskTypeId', 'listId', 'stageId', 'resourceId']), boardId: z.guid().optional() }).optional(),
  form: parameters.optional(), task: taskSchema.optional(), approval: z.boolean().optional(), parent: z.guid().optional(),
})
export type PublishedAction = z.infer<typeof actionSchema>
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
    .sort((a, b) => (a.button?.position ?? 0) - (b.button?.position ?? 0))
}

export function usePublishedActions(enabled: boolean) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: ['crm', 'actions', subject],
    queryFn: ({ signal }) => publishedActions(signal),
  })
}

function launchCommand(dark: boolean, item: PublishedAction, hint: string, disabled: boolean, run: (label: string) => void) {
  const label = item.button?.label || item.label
  return {
    id: 'action-' + item.key, label, button: item.button, color: actionColor(dark, item.button), icon: actionIcon(item.button),
    disabled: disabled || item.disabled, hint: item.disabled ? hint : undefined,
    onClick: () => { if (!disabled && !item.disabled) run(label) },
  }
}

function LaunchControls({ dark, commands }: { dark: boolean; commands: ReturnType<typeof launchCommand>[] }) {
  const { action, i18n } = useLabels(dark)
  const menu = commands.filter(command => command.button?.placement === 'menu')
  return <>
    {commands.map(command => command.button?.placement !== 'menu' && <LaunchButton key={command.id} dark={dark} {...command} />)}
    {!!menu.length && <ActionMenu label={i18n._('workflows.actions')} items={menu} appearance={{ ...action, size: 'md' }} />}
  </>
}

export function GlobalActions({ dark, csrfToken, labels }: Pick<Screen, 'dark' | 'csrfToken'> & { labels: ShellLabels }) {
  const { i18n } = useLabels(dark)
  const actions = usePublishedActions(true)
  const direct = useDirectAction(dark, csrfToken)
  const [picked, pick] = useState<PublishedAction>()
  const buttons = actions.isError ? [] : actions.data?.filter(item => item.scope === 'global') ?? []
  return <>
    {!!buttons.length && <ShellAction action="globalActions" t={labels}>{close =>
      <div className="flex min-w-0 flex-wrap gap-2">
        <LaunchControls dark={dark} commands={buttons.map(item => launchCommand(dark, item, i18n._('workflows.noSubscribers'), direct.busy,
          () => { close(); direct.launch(item, [], () => pick(item)) }))} />
      </div>}
    </ShellAction>}
    {direct.feedback}
    {picked && <WorkflowDialog dark={dark} csrfToken={csrfToken} close={() => pick(undefined)}
      picked={{ action: picked, title: picked.button?.label || picked.label }} />}
  </>
}

function actionTargets(action: PublishedAction, ids: string[]) {
  return action.scope === 'record' ? { id: ids[0] } : action.scope === 'selection' ? { ids } : {}
}

function commandIdentity(action: PublishedAction, ids: string[]) {
  return JSON.stringify([action.key, action.object, action.scope, ids])
}

function rejected(error: unknown) {
  return error instanceof RecordRequestError && error.status >= 400 && error.status < 500 && error.status !== 408
}

type Start = { body: object; key: string }

async function startAction(action: PublishedAction, csrfToken: string, command: Start, replay: boolean) {
  const result = await request('actions/' + action.key + '/run', {
    method: 'POST', csrfToken, body: command.body, idempotencyKey: command.key,
  }).catch(cause => {
    // Denial of the receipt cannot disprove the earlier launch.
    if (replay) throw new UnconfirmedWrite('Cannot confirm accepted action', { cause })
    throw cause
  })
  const { id, version, inline, launches } = acceptedAction.parse(result)
  return launches ?? [{ id, version, inline: inline ?? (version === action.version && action.inline), outgoing: action.outgoing }]
}

// Dispatch only from a click. Never launch from an effect or on opening a card.
export function useDirectAction(dark: boolean, csrfToken: string, allowExpressions = false) {
  const { t, i18n, problem } = useLabels(dark)
  const [details, showDetails] = useState(false)
  const [updated, setUpdated] = useState<PublishedAction>()
  const subject = useSubject()
  const client = useQueryClient()
  const pending = useRef(false)
  const retries = useRef(new Map<string, Start>())
  const run = useMutation({
    ...quiet,
    mutationFn: async ({ action, ids }: { action: PublishedAction; ids: string[] }) => {
      const command = commandIdentity(action, ids)
      const retry = retries.current.get(command)
      const start = retry ?? { body: actionTargets(action, ids), key: crypto.randomUUID() }
      retries.current.set(command, start)
      const launches = await startAction(action, csrfToken, start, !!retry)
      retries.current.delete(command)
      return launches
    },
    onError: async (error, { action, ids }) => {
      if (!rejected(error)) return
      retries.current.delete(commandIdentity(action, ids))
      if (error instanceof RecordRequestError && ![400, 403, 404, 409, 422].includes(error.status)) return
      const catalog = await publishedActions().catch(() => undefined)
      if (!catalog) return
      client.setQueryData(['crm', 'actions', subject], catalog)
      const next = catalog.find(item => item.key === action.key && item.object === action.object && item.scope === action.scope)
      if (!controlDenied(error) && next && !next.disabled && Object.keys(next.parameters ?? {}).length) setUpdated(next)
    },
    onSettled: () => { pending.current = false },
  })
  function launch(action: PublishedAction, ids: string[], edit: () => void) {
    if (pending.current) return
    if (!ids.length && (action.scope === 'selection' || action.scope === 'record')) return edit()
    if (Object.keys(action.parameters ?? {}).length &&
      !retries.current.has(commandIdentity(action, ids))) return edit()
    pending.current = true
    showDetails(false)
    run.mutate({ action, ids })
  }
  const showReceipt = run.isSuccess && run.variables.action.scope !== 'record'
  const multiple = run.isSuccess && run.data.length > 1 && !showReceipt
  const reset = () => run.reset()
  return {
    launch, busy: run.isPending,
    feedback: updated && run.variables ? <WorkflowDialog allowExpressions={allowExpressions} dark={dark} csrfToken={csrfToken} ids={run.variables.ids.length ? run.variables.ids : undefined}
      picked={{ action: updated, title: updated.button?.label || updated.label }} updated initialError={run.error}
      close={() => { setUpdated(undefined); reset() }} /> : <>
      {run.isError && <Alert inline={run.variables.action.scope !== 'global'} tone="error" dark={dark} dismiss={{ label: t('close'), onClick: reset }}
        title={!rejected(run.error) ? i18n._('flow.uncertain') : run.error instanceof RecordRequestError && run.error.status === 404
          ? i18n._('flow.unavailable') : run.error instanceof RecordRequestError && run.error.status === 409
            ? i18n._('flow.changed') : problem(run.error)} />}
      {multiple && <div className="flex items-center gap-1 text-sm">
        <span role="status">{i18n._('flow.launches', { count: run.data.length })}</span>
        <ButtonControl label={i18n._('flow.status')} appearance={dialogSecondary(dark, 'sm')} onClick={() => showDetails(true)} />
        <ButtonControl label={t('close')} iconOnly leading={<IconX />} appearance={dialogSecondary(dark, 'sm')} onClick={reset} />
      </div>}
      {showReceipt || multiple && details ? <LaunchDialog dark={dark} csrfToken={csrfToken} launches={run.data}
        title={run.variables.action.button?.label || run.variables.action.label} close={showReceipt ? reset : () => showDetails(false)} /> :
        run.data?.some(item => item.inline && !item.outgoing) && <LaunchForms dark={dark} csrfToken={csrfToken} launches={run.data} close={reset} />}
    </>,
  }
}

export function useCardActions({ dark, csrfToken, schema, id }: Props, enabled: boolean, disabled: boolean) {
  const { i18n } = useLabels(dark)
  const catalog = usePublishedActions(enabled)
  const direct = useDirectAction(dark, csrfToken)
  const [picked, pick] = useState<{ title: string; action: PublishedAction }>()
  const visible = enabled && !catalog.isError
    ? catalog.data?.filter(item => item.object === schema.object && item.scope === 'record') ?? [] : []
  const buttons = visible.map(item => launchCommand(dark, item, i18n._('workflows.noSubscribers'), disabled || direct.busy,
    title => direct.launch(item, [id], () => pick({ title, action: item }))))
  return {
    catalog, buttons,
    controls: <>
      {direct.feedback}
      {picked && <WorkflowDialog id={id} dark={dark} csrfToken={csrfToken} picked={picked} close={() => pick(undefined)}
        paused={disabled} />}
    </>,
  }
}

type ListScreen = Omit<Screen, 'schema'> & { schema?: Screen['schema']; ready: boolean }
type ListSelection = { checked?: ReadonlyMap<string, number>; matching?: boolean }

export function useListActions(props: ListScreen & ListSelection) {
  const launch = useListLaunch(props)
  const commands = useListCommands(props, launch)
  return { ...commands, controls: <>{commands.controls}{launch.dialog}</> }
}

// A command belongs to its launching screen. A new catalog can replace the
// selection and revoke the button while the original receipt is outstanding.
export function useListLaunch({ dark, csrfToken, schema, ready }: ListScreen) {
  const direct = useDirectAction(dark, csrfToken)
  const actions = usePublishedActions(!!schema)
  const [picked, pick] = useState<{ action: PublishedAction; title: string; ids?: string[] }>()
  const available = actions.isError || !schema ? [] : actions.data?.filter(item => item.object === schema.object) ?? []
  const permitted = picked && available.some(item =>
    item.key === picked.action.key && item.scope === picked.action.scope && !item.disabled)
  return {
    actions, available, direct, pick,
    dialog: picked && <WorkflowDialog dark={dark} csrfToken={csrfToken} picked={picked} ids={picked.ids}
      withdrawn={!permitted} paused={!!picked.ids && !ready} close={() => pick(undefined)} />,
  }
}

export function useListCommands({ dark, checked, matching, ready }: Pick<ListScreen, 'dark' | 'ready'> & ListSelection,
  { actions, available, direct, pick }: ReturnType<typeof useListLaunch>) {
  const { i18n, input } = useLabels(dark)
  const recordActions = available.filter(item => item.scope === 'record')
  const visible = available.filter(item => {
    // Workflow launches require explicit IDs, never a filter or a selection token.
    if (matching) return false
    if (!checked) return item.scope === 'object'
    return item.scope === 'selection' || (item.scope === 'record' && checked.size === 1)
  })
  const excessive = !!checked && checked.size > 200
  const disabled = !!checked && (!ready || !checked.size || excessive)
  const commands = visible.map(item =>
    launchCommand(dark, item, i18n._('workflows.noSubscribers'), disabled || direct.busy, title => {
      const ids = checked && Array.from(checked.keys())
      direct.launch(item, ids ?? [], () => pick({ title, action: item, ids }))
    }))
  return {
    commands,
    canSelect: available.some(item => item.scope !== 'object'),
    rowCommands: recordActions.length ? (id: string): Command[] => recordActions.map(item =>
      launchCommand(dark, item, i18n._('workflows.noSubscribers'), !ready || direct.busy,
        title => direct.launch(item, [id], () => pick({ title, action: item, ids: [id] })))) : undefined,
    buttons: !!visible.length && <div role="group" aria-label={i18n._('workflows.actions')}
      className="flex min-w-0 max-w-[35cqw] items-center gap-1 overflow-x-auto @max-2xl:max-w-full">
      <LaunchControls dark={dark} commands={commands} />
    </div>,
    controls: <>
      {direct.feedback}
      {actions.isError && <div className="px-3 py-1">
        <ButtonControl label={i18n._('workflows.retryActions')} leading={<IconRoute />} appearance={input}
          disabled={actions.isFetching} onClick={() => void actions.refetch()} />
      </div>}
      {excessive && !!visible.length && <p role="status" className="text-sm text-muted">{i18n._('workflows.maxTargets')}</p>}
    </>,
  }
}

const assignmentPage = z.object({ items: runSchema.array(), nextCursor: z.string().min(1).optional() })

export async function workflowInboxPage(signal: AbortSignal, params?: URLSearchParams) {
  const path = params ? 'workflow-inbox?' + params : 'workflow-inbox'
  return assignmentPage.parse(await request(path, { method: 'GET' }, signal))
}

type LaunchProps = Pick<Props, 'dark' | 'csrfToken'> & { launches: Launch[]; close: () => void }

function useLaunchBusy(launches?: Launch[]) {
  return useIsMutating({ mutationKey: ['crm', 'launchControl', launches?.[0].id] }) > 0
}

function LaunchDialog(props: LaunchProps & { title: string }) {
  const busy = useLaunchBusy(props.launches)
  return <Modal open initialFocus="dialog" onClose={() => { if (!busy) props.close() }} title={props.title}>
    <LaunchResult {...props} busy={busy} />
  </Modal>
}

function LaunchResult({ dark, csrfToken, title, launches, close, busy }: LaunchProps & { title: string; busy: boolean }) {
  const { i18n, t } = useLabels(dark)
  const multiple = launches.length > 1
  const group = launches[0].id
  return <FieldSet usage="admin" locale={i18n.locale}>
    <div className="grid w-96 max-w-full grid-cols-1 gap-4 p-4">
      <h2 className="font-semibold wrap-anywhere">{title}</h2>
      {multiple && <p role="status">{i18n._('flow.launches', { count: launches.length })}</p>}
      {launches.map(item => item.outgoing
        ? <Alert key={item.id} tone="success" dark={dark} title={i18n._('workflows.webhookQueued')} />
        : <ProcessStatus key={item.id} dark={dark} csrfToken={csrfToken} id={item.id} group={group} multiple={multiple} />)}
      <LaunchForms dark={dark} csrfToken={csrfToken} launches={launches} close={close} />
      <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} disabled={busy} />
    </div>
  </FieldSet>
}

// A retry targets this specific process step, never the original action or its siblings.
function ProcessStatus({ dark, csrfToken, id, group, multiple }: Pick<Props, 'dark' | 'csrfToken' | 'id'> & {
  group: string; multiple: boolean
}) {
  const { i18n, primary, problem } = useLabels(dark)
  const [confirm, ask] = useState(false)
  const status = useQuery({
    ...quiet, enabled: multiple, queryKey: ['crm', 'process', id],
    queryFn: async ({ signal }) => runSchema.extend({ canControl: z.boolean().optional() }).parse(
      await request('workflow-runs/' + id, { method: 'GET' }, signal)),
  })
  const control = useMutation({
    ...quiet, mutationKey: ['crm', 'launchControl', group],
    mutationFn: async (operation: 'cancel' | 'retry') => {
      await request('workflow-runs/' + id + '/' + operation, { method: 'POST', csrfToken })
      await status.refetch()
    },
  })
  const run = !status.error && status.data
  const pending = control.isPending || status.isFetching
  const error = control.error ?? status.error
  return <div className="grid min-w-0 gap-2">
    {multiple ? run && <strong className="wrap-anywhere">{run.processLabel || run.process}</strong> :
      <Alert tone="success" dark={dark} title={i18n._('flow.started')} />}
    {run && <p role="status">{i18n._('flow.' + run.status)} · {workflowNodeTitle(run, key => i18n._('workflows.' + key))}</p>}
    <div className="flex flex-wrap gap-1">
      <ButtonControl label={i18n._('flow.status')} appearance={dialogSecondary(dark)} disabled={pending}
        onClick={() => { control.reset(); void status.refetch() }} />
      {run && run.canControl && !controlDenied(error) && <>
        {run.status === 'failed' && <ButtonControl label={i18n._('flow.retry')} appearance={{ ...primary, size: 'md' }}
          disabled={pending} onClick={() => control.mutate('retry')} />}
        {!run.parent && !['completed', 'cancelled'].includes(run.status) &&
          <ButtonControl label={i18n._('flow.cancel')} appearance={dialogSecondary(dark)} disabled={pending} onClick={() => ask(true)} />}
      </>}
    </div>
    {error && <Alert tone="error" dark={dark} title={error instanceof RecordRequestError && error.status === 409
      ? i18n._('flow.changed') : problem(error)} />}
    {confirm && <ConfirmWorkflowCancel dark={dark} close={() => ask(false)} cancel={() => control.mutate('cancel')} />}
  </div>
}

// A single inbox observer serializes forms from the entire launch, including
// child processes. Longer waits remain available in the regular inbox.
function LaunchForms({ dark, csrfToken, launches, close }: LaunchProps) {
  const { i18n, t, action, problem } = useLabels(dark)
  const subject = useSubject()
  const [generation, resume] = useState(0)
  const roots = launches.filter(item => item.inline && !item.outgoing).map(item => item.id)
  const inbox = useQuery({
    ...quiet, enabled: !!roots.length, queryKey: ['crm', 'workflowInbox', subject, roots, generation],
    queryFn: async ({ signal }) => {
      if (roots.length === 1) {
        const current = runSchema.parse(await request('workflow-runs/' + roots[0], { method: 'GET' }, signal))
        if (['completed', 'failed', 'cancelled'].includes(current.status)) return { done: true }
        // A pending root has not started its first step or created any children.
        if (current.status === 'pending') return {}
        if (current.status === 'waiting' && current.delivery === 'inline' && current.form) return { task: current }
      }
      const seen = new Set<string>()
      let page = await workflowInboxPage(signal)
      for (;;) {
        const task = page.items.find(row => row.root && roots.includes(row.root) && row.status === 'waiting' && row.delivery === 'inline')
        if (task || !page.nextCursor) return { task }
        if (seen.has(page.nextCursor)) throw new RecordRequestError(409)
        seen.add(page.nextCursor)
        page = await workflowInboxPage(signal, new URLSearchParams({ cursor: page.nextCursor }))
      }
    },
    refetchInterval: ({ state }) => {
      // The first read can race the worker. Back off quickly to the normal
      // inbox cadence and keep the observation window around 45 seconds.
      if (state.error || state.data?.done || state.data?.task || state.dataUpdateCount >= 34) return false
      return Math.min(1500, 50 * 2 ** Math.max(0, state.dataUpdateCount - 1))
    },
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

// CollectionControl preserves row references on removal and reorder. An edit
// replaces only its own row, so keep errors on unchanged sibling cells too.
function retainCellIssues(error: RecordRequestError, input: string, before: Record<string, string>[], after: Record<string, string>[]) {
  if (!error.diagnostic) return error
  const reasons = error.diagnostic.reasons.flatMap(reason => {
    const [name, , column] = reason.target.path
    if (reason.target.scope !== 'workflow' || name !== input) return [reason]
    if (!reason.row || !column) return []
    const original = before[reason.row - 1]
    if (!original) return []
    let index = after.indexOf(original)
    if (index < 0 && after.length === before.length) index = reason.row - 1
    if (index < 0 || original[column] !== after[index][column]) return []
    return [{ ...reason, row: index + 1, target: { ...reason.target, path: [name, String(index), column] } }]
  })
  return new RecordRequestError(error.status, error.code, error.issues, error.current, error.action, undefined, { ...error.diagnostic, reasons })
}

export function WorkflowDialog({ dark, csrfToken, id, ids, picked, paused, withdrawn, updated, initialError, close, onAnswer, allowExpressions }: Pick<Props, 'dark' | 'csrfToken'> & {
  allowExpressions?: boolean; id?: string; ids?: string[]; picked: WorkflowSelection; paused?: boolean
  initialError?: unknown; updated?: boolean; withdrawn?: boolean; close: () => void; onAnswer?: () => void
}) {
  const { t, i18n, input, primary, problem } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const client = useQueryClient()
  const subject = useSubject()
  const refreshAssignments = () => client.invalidateQueries({ queryKey: ['crm', 'workflowAssignments', subject] })
  const text = (key: string) => i18n._('flow.' + key)
  const w = (key: string) => i18n._('workflows.' + key)
  const task = 'task' in picked ? picked.task : undefined
  const [replacement, replace] = useState<PublishedAction>()
  const [changed, inform] = useState(!!updated)
  const [unavailable, retire] = useState(false)
  const action = replacement ?? ('action' in picked ? picked.action : undefined)
  const approval = task?.approval === true && task.form?.approved?.kind === 'boolean'
  const approve = task?.task?.approve || text('approve')
  const reject = task?.task?.reject || i18n._('workflows.reject')
  const fields = Object.entries(task?.form ?? action?.parameters ?? {})
  const [draft, setDraft] = useState<Record<string, WorkflowValue>>({})
  const [formulas, setFormulas] = useState<Record<string, { active: boolean; source: string }>>({})
  const { t: inputLabel } = useInputLabels()
  const [issues, setIssues] = useState<Record<string, string>>({})
  const [retry, setRetry] = useState<Start>()
  const [started, setStarted] = useState<Launch[]>()
  const controlling = useLaunchBusy(started)
  const [answered, setAnswered] = useState(false)
  const [leaving, discard] = useState(false)
  const [targets, select] = useState<string[]>(ids ?? (id ? [id] : []))
  const needsTargets = (action?.scope === 'record' || action?.scope === 'selection') && !id && !ids
  const invalidTargets = action?.scope === 'record' ? targets.length !== 1 :
    action?.scope === 'selection' && (!targets.length || targets.length > 200)

  // Keep the rejection for untouched controls even after a sibling changes.
  // Reformat on render so that switching language never freezes old labels.
  const [rejection, rejectInput] = useState(initialError)
  const [corrected, correct] = useState<Set<string>>(new Set())
  const reasons = workflowFeedback(rejection, Object.fromEntries(fields), feedbackLabels(i18n.locale === 'en' ? 'en' : 'ru'), w)
  if (rejection instanceof RecordRequestError && !rejection.diagnostic?.reasons.length && rejection.workflowIssue) {
    reasons[rejection.workflowIssue.input] = text('invalid')
  }
  async function refreshForm(action: PublishedAction) {
    const catalog = await publishedActions().catch(() => undefined)
    if (catalog) {
      client.setQueryData(['crm', 'actions', subject], catalog)
      const next = catalog.find(item => item.key === action.key && item.scope === action.scope && item.object === action.object)
      if (!next || next.disabled) {
        retire(true)
        return true
      }
      if (JSON.stringify(next.parameters) !== JSON.stringify(action.parameters)) {
        const previous = action.parameters ?? {}
        const current = next.parameters ?? {}
        const retained: Record<string, WorkflowValue> = {}
        for (const [name, value] of Object.entries(draft)) {
          const projected = projectInput(previous[name], current[name], value)
          if (projected !== undefined) retained[name] = projected
        }
        setDraft(retained)
        setFormulas(Object.fromEntries(Object.entries(formulas).filter(([name]) => compatibleInput(previous[name], current[name]))))
        inform(true)
        replace(next)
        // Removed rows can shift indices. Keep the form-level explanation,
        // but never pin an old index to a different row.
        correct(new Set(Object.keys(draft).filter(name => {
          const old = draft[name]
          const next = retained[name]
          return typeof old === 'object' && !Array.isArray(old) &&
            (typeof next !== 'object' || Array.isArray(next) || next.rows.length !== old.rows.length)
        })))
        setIssues({})
        return true
      }
    }
    return false
  }
  const submit = useMutation({
    ...quiet,
    mutationFn: async (decision: boolean | undefined) => {
      inform(false)
      rejectInput(undefined)
      correct(new Set())
      if (retry && action) {
        setStarted(await startAction(action, csrfToken, retry, true))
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
          if (task && field.required) issues[name] = i18n._('auth.required')
          continue
        }
        if (approval && name === 'comment' && typeof value === 'string' && Array.from(value).length > 4000) {
          issues[name] = feedback('max_length', { maxLength: 4000 })
          continue
        }
        const parsed = readWorkflowValue(field, value, timeZone, feedback, w)
        if (parsed.issue) issues[name] = parsed.issue
        else values[name] = parsed.value
      }
      setIssues(issues)
      if (Object.keys(issues).length) {
        if (action) await refreshForm(action)
        return
      }
      if (task) {
        await request('workflow-runs/' + task.id + '/answer', {
          method: 'POST', csrfToken, body: { node: task.node, waitRevision: task.waitRevision, values },
        })
        if (task.taskId) {
          refreshLiveRecords({ object: 'Task', csrfToken })
          void refreshTaskViews(client)
        }
        setAnswered(true)
        onAnswer?.()
        void refreshAssignments()
      } else if (action) {
        const body = {
          ...actionTargets(action, targets),
          ...(Object.keys(values).length ? { values } : {}),
          ...(Object.keys(inputBindings).length ? { inputBindings } : {}),
        }
        // The server owns requiredness. A field marked required in the open
        // dialog may no longer exist in the publication accepting this command.
        const key = crypto.randomUUID()
        setRetry({ body, key })
        setStarted(await startAction(action, csrfToken, { body, key }, false))
      }
    },
    onError: async error => {
      rejectInput(error)
      // Keep submission blocked until the card has checked whether this question still exists.
      if (task && (controlDenied(error) || error instanceof RecordRequestError && error.status === 409)) {
        await refreshAssignments()
      }
      // Only a definitive rejection ends this command. A lost response
      // must replay the original body and key even if publication changed.
      if (action && rejected(error)) {
        setRetry(undefined)
        if (controlDenied(error)) {
          retire(error instanceof RecordRequestError && error.status === 404)
          return
        }
        if (error instanceof RecordRequestError && [400, 409, 422].includes(error.status) && await refreshForm(action)) return
      }
    },
  })
  const pending = submit.isPending
  const locked = pending || !!retry
  const error = submit.error
  const main = { ...primary, size: 'md' } as const
  function dismiss() {
    if (pending || controlling) return
    if (started) return close()
    // An unfinished approval must never be submitted by a close command.
    if (!answered && (Object.values(draft).some(Boolean) || Object.values(formulas).some(fx => fx.source) || (needsTargets && targets.length) ||
      approval && submit.isError && !withdrawn)) discard(true)
    else close()
  }
  // Preserve the dialog and its focus boundary while replacing the form with the receipt.
  if (started) return <Modal open initialFocus="dialog" onClose={dismiss} title={picked.title}>
    <LaunchResult dark={dark} csrfToken={csrfToken} title={picked.title} launches={started} close={close} busy={controlling} />
  </Modal>
  return <Modal open initialFocus={needsTargets ? 'dialog' : 'first'} onClose={dismiss} title={picked.title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full grid-cols-1 gap-4 p-4">
        <h2 className="font-semibold wrap-anywhere">{picked.title}</h2>
        {task?.taskMove && task.recordLabel && !withdrawn && !answered &&
          <p className="text-sm text-muted wrap-anywhere">{task.recordLabel}</p>}
        {task?.task?.description && !withdrawn && !answered &&
          <p className="text-sm whitespace-pre-wrap wrap-anywhere">{task.task.description}</p>}
        {answered ? <Alert tone="success" dark={dark} title={text('answered')} /> :
          unavailable || action && withdrawn ? <Alert tone="warning" dark={dark} title={text('unavailable')} /> :
          withdrawn ? <Alert tone="info" dark={dark} title={i18n._('tasks.assignmentClosed')} /> : <>
            {ids && <p className="text-sm text-muted">{i18n._('workflows.selection')} · {ids.length}</p>}
            {needsTargets && <WorkflowTargets dark={dark} csrfToken={csrfToken} object={action.object}
              multiple={action.scope === 'selection'} disabled={locked} change={ids => {
                select(ids)
                submit.reset()
              }} />}
            {needsTargets && !targets.length && <p className="text-sm text-muted">
              {w(action.scope === 'record' ? 'record' : 'selection')} · {i18n._('auth.required')}
            </p>}
            {fields.map(([name, field]) => {
              if (approval && name === 'approved') return null
              const label = task?.taskMove?.field === 'resourceId'
                ? i18n._(name === 'resourceId' ? 'workflows.taskMovePerson' : name === 'start' ? 'workflows.taskMoveStart' : 'workflows.taskMoveEnd')
                : task?.taskMove?.field === name
                ? w({ outcome: 'taskMoveOutcome', taskTypeId: 'taskMoveType', stageId: 'targetStage', listId: 'targetList' }[task.taskMove.field])
                : approval && name === 'comment' ? w('approvalComment') : parameterTitle(name, field, w)
              function invalidate() {
                correct(previous => new Set(previous).add(name))
                setIssues(previous => Object.hasOwn(previous, name) || reasons[name] ? { ...previous, [name]: '' } : previous)
                submit.reset()
              }
              function update(value: WorkflowValue) {
                setDraft(previous => ({ ...previous, [name]: value }))
                const previous = draft[name]
                if (rejection instanceof RecordRequestError && rejection.diagnostic &&
                    typeof previous === 'object' && !Array.isArray(previous) && typeof value === 'object' && !Array.isArray(value)) {
                  rejectInput(retainCellIssues(rejection, name, previous.rows, value.rows))
                  submit.reset()
                } else invalidate()
              }
              function formula(active: boolean, source = formulas[name]?.source ?? '') {
                setFormulas(previous => ({ ...previous, [name]: { active, source } }))
                invalidate()
              }
              const rejected = !corrected.has(name) && reasons[name] ? { error: rejection, name } : undefined
              const issue = rejected ? reasons[name] : Object.hasOwn(issues, name) ? issues[name] : undefined
              if (action && formulas[name]?.active) return <LaunchFormula key={name} dark={dark} label={label}
                disabled={locked} issue={issue} scope={action.scope} value={formulas[name].source} change={formula} />
              // Collection editors initialize local rows from the projected draft on publication.
              const entry = <WorkflowInput rejected={rejected} key={name + ':' + action?.version} dark={dark} csrfToken={csrfToken} field={field} label={label} required={field.required}
                taskTypeBoard={task?.taskMove && ['taskTypeId', 'listId', 'stageId'].includes(task.taskMove.field)
                  ? task.taskMove.boardId ?? null : undefined}
                bookingBoard={task?.taskMove?.field === 'resourceId' ? task.taskMove.boardId ?? null : undefined}
                value={Object.hasOwn(draft, name) ? draft[name] : ''} change={update}
                issue={issue} disabled={locked} />
              if (!allowExpressions || !action) return entry
              return <div key={name} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1">{entry}
                <ButtonControl label={label + ' · ' + inputLabel('formulaMode')} appearance={{ ...input, variant: 'ghost' }}
                  iconOnly leading={<IconMathFunction />} disabled={locked} onClick={() => formula(true)} />
              </div>
            })}
            {paused && <Alert tone="warning" dark={dark} title={t('reconnect')} />}
            {approval ? <div className="flex flex-wrap gap-2">
              {task.task?.decision !== 'reject' && <ButtonControl label={approve} appearance={{ ...main, tone: buttonTone(dark, 'green') }} disabled={pending || paused}
                onClick={() => submit.mutate(true)} />}
              {task.task?.decision !== 'approve' && <ButtonControl label={reject} appearance={{ ...input, tone: buttonTone(dark, 'red') }} disabled={pending || paused}
                onClick={() => submit.mutate(false)} />}
            </div> : <ButtonControl label={action?.outgoing ? w('sendWebhook') : text(task ? 'answer' : 'start')}
              disabled={pending || invalidTargets || paused}
              appearance={main} onClick={() => submit.mutate(undefined)} />}
          </>}
        {changed && <Alert tone="warning" dark={dark} title={text('updated')}
          description={rejection instanceof RecordRequestError && rejection.diagnostic ? problem(rejection) : undefined} />}
        {error && !withdrawn && !changed && !unavailable && <Alert tone="error" dark={dark} title={retry ? text('uncertain') : error instanceof RecordRequestError && error.status === 409
          ? text('changed') : problem(error)} description={approval && submit.isError ? (submit.variables ? approve : reject) : undefined} />}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={dismiss} disabled={pending} />
        {leaving && <ChangesDialog dark={dark} onClose={() => discard(false)} onDiscard={close} />}
      </div>
    </FieldSet>
  </Modal>
}

export function ConfirmWorkflowCancel({ dark, close, cancel }: { dark: boolean; close: () => void; cancel: () => void }) {
  const { t, i18n } = useLabels(dark)
  return <MessageDialog open dark={dark} size="md" tone="warning" title={i18n._('workflows.confirmCancel')}
    cancelLabel={t('cancel')} onClose={close} confirm={{ label: t('confirm'), onClick: () => { close(); cancel() } }} />
}
