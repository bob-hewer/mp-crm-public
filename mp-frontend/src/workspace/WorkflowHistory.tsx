import { IconRefresh } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { diagnosticEvent, reportDiagnostic } from '../diagnostics'
import { DiagnosticReport } from './DiagnosticReport'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { ConfirmWorkflowCancel, controlDenied, runSchema, WorkflowDialog, workflowNodeTitle, workflowTaskTitle } from './Actions'
import { Choice } from './BuilderFields'
import { PreferencesContext } from './preferences'
import { workflowKey } from './workflow-model'
import { useWorkspaceState } from './workspace-state'
import { WorkflowRecordLink } from './WorkflowRecordLink'
import { quiet, useSubject, type Screen } from './runtime'
import { useWorkflowCatalog, useWorkflowLabels } from './WorkflowFields'

type Props = Pick<Screen, 'dark' | 'csrfToken'>
const stepPage = 50
const entry = runSchema.pick({ node: true, nodeLabel: true, nodeKind: true }).extend({
  diagnostic: diagnosticEvent.optional().catch(undefined), iteration: z.int(), status: z.string(), child: z.guid().optional(),
  delivery: z.string().optional(), at: z.string(),
})
const runDetails = runSchema.extend({
  history: entry.array(), version: z.int(), wakeAt: z.string().optional(),
  actorLabel: z.string().optional(), canControl: z.boolean().optional(),
  assignee: z.guid().optional(), result: z.json().optional(),
})
const page = z.object({
  nextCursor: z.guid().optional(),
  items: runSchema.pick({ id: true, process: true, processLabel: true, node: true, nodeLabel: true, nodeKind: true, status: true })
    .extend({ version: z.int(), createdAt: z.string(), actorLabel: z.string().optional() }).array(),
})

export function WorkflowHistory({ process: fixed, processLabel, close, canReadCatalog = false, ...props }: Props & {
  process?: string; processLabel?: string; close?: () => void; canReadCatalog?: boolean
}) {
  const [filter, changeFilter] = useWorkspaceState('settings.workflowProcess', workflowKey.optional(), undefined)
  const process = fixed ?? filter
  const { dark } = props
  const { w, action, problem, t, i18n } = useWorkflowLabels(dark)
  const subject = useSubject()
  const [picked, select] = useState<string>()
  const [confirm, ask] = useState(false)
  const [answer, respond] = useState<z.infer<typeof runDetails>>()
  const [depth, show] = useState(stepPage)
  const catalog = useWorkflowCatalog(canReadCatalog)
  const list = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workflowRuns', subject, process],
    initialPageParam: '',
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams()
      if (process) params.set('process', process)
      if (pageParam) params.set('cursor', pageParam)
      return page.parse(await request('workflow-runs' + (params.size ? '?' + params : ''), { method: 'GET' }, signal))
    },
    getNextPageParam: result => result.nextCursor,
  })
  const detail = useQuery({
    ...quiet, enabled: !!picked, queryKey: ['crm', 'workflowRun', subject, picked],
    queryFn: async ({ signal }) => {
      const run = runDetails.parse(await request('workflow-runs/' + picked, { method: 'GET' }, signal))
      reportDiagnostic(props.csrfToken, run.history.map(entry => entry.diagnostic).reverse())
      return run
    },
    refetchInterval: query => {
      const { data, error } = query.state
      return !answer && !confirm && !error && data && ['pending', 'running', 'waiting'].includes(data.status) ? 5_000 : false
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: !answer && !confirm,
  })
  function refresh() {
    void list.refetch()
    if (picked) void detail.refetch()
    else if (canReadCatalog) void catalog.refetch()
  }
  const control = useMutation({
    ...quiet, mutationFn: (command: 'retry' | 'cancel') =>
      request('workflow-runs/' + picked + '/' + command, { method: 'POST', csrfToken: props.csrfToken }),
    onSuccess: refresh,
  })
  const selectRun = (id?: string) => {
    control.reset()
    select(id)
    show(stepPage)
    if (!id) void list.refetch()
  }
  const busy = control.isPending || detail.isFetching || list.isFetching
  const rows = list.data?.pages.flatMap(page => page.items) ?? []
  // Runs carry their published names even after the original draft is retired.
  const names = new Map<string, string>()
  if (canReadCatalog) for (const page of catalog.data?.pages ?? []) {
    for (const draft of page.items) names.set(draft.key, draft.label || w('noLabel'))
  }
  for (const row of rows) if (!names.has(row.process)) names.set(row.process, row.processLabel || w('noLabel'))
  const run = detail.error ? undefined : detail.data
  const pending = run?.status === 'waiting' && !!run.form && !!subject && run.assignee === subject
  const error = control.error ?? detail.error ?? list.error ?? (canReadCatalog && !picked && catalog.error)
  const { timeZone } = useContext(PreferencesContext)
  const date = (value: string) => new Date(value).toLocaleString(i18n.locale, { timeZone })
  const status = (state: string) => ['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled'].includes(state)
    ? i18n._('flow.' + state) : w(state)
  const title = w('history') + (!picked && processLabel ? ' · ' + processLabel : '')
  const reload = <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
    disabled={busy} onClick={() => { control.reset(); refresh() }} />
  const content = <>
    <div className="grid min-w-0 gap-3">
      {!close && <div className="flex flex-wrap items-end justify-end gap-2">
        {!picked && <div className="me-auto w-80 max-w-full">
          <Choice dark={dark} label={w('historyProcess')} items={['$all', ...names.keys()]}
            value={filter ?? '$all'} change={value => changeFilter(value === '$all' ? undefined : value)}
            display={key => key === '$all' ? w('allProcesses') : names.get(key) || w('unavailableProcess')} />
        </div>}
        {!picked && canReadCatalog && catalog.hasNextPage &&
          <ButtonControl label={w('moreProcesses')} appearance={action} disabled={catalog.isFetching}
            onClick={() => void catalog.fetchNextPage()} />}
        {reload}
      </div>}
      {error && <Alert dark={dark} tone="error" title={problem(error)} />}
      <div className="grid min-h-0 gap-2 overflow-auto text-sm">
        {picked ? <>
          <div className="flex flex-wrap items-center gap-2">
            <ButtonControl label={t('back')} appearance={close ? dialogSecondary(dark) : action} disabled={control.isPending} onClick={() => selectRun()} />
            {run?.parent && <ButtonControl label={w('parent')} appearance={action} disabled={busy} onClick={() => selectRun(run.parent)} />}
            {run?.canControl && run.status === 'failed' && !controlDenied(control.error) && <ButtonControl label={i18n._('flow.retry')} appearance={action}
              disabled={busy} onClick={() => control.mutate('retry')} />}
            {run?.canControl && !controlDenied(control.error) && !run.parent && !['completed', 'cancelled'].includes(run.status) &&
              <ButtonControl label={i18n._('flow.cancel')} appearance={action} disabled={busy} onClick={() => ask(true)} />}
            {pending && <ButtonControl label={i18n._('flow.answer')} appearance={action} disabled={busy} onClick={() => respond(run)} />}
          </div>
          {run && <>
            <p className="font-semibold wrap-anywhere">{run.processLabel || w('historyProcess')} · {w('version')} {run.version} · {workflowNodeTitle(run, w)} · {status(run.status)}</p>
            {run.actorLabel && <p className="wrap-anywhere">{w('actor')} · {run.actorLabel}</p>}
            <WorkflowRecordLink run={run} close={close} />
            {(run.task?.title || run.taskMove) && <p className="font-semibold wrap-anywhere">{workflowTaskTitle(run, w)}</p>}
            {run.task?.description && <p className="whitespace-pre-wrap wrap-anywhere">{run.task.description}</p>}
            {run.result !== undefined && <div className="wrap-anywhere">{w('returnValue')} · {
              typeof run.result === 'string' ? run.result : JSON.stringify(run.result)
            }</div>}
            {run.wakeAt && <p>{w('wakeAt')} · {date(run.wakeAt)}</p>}
            {run.history.length > depth && <ButtonControl label={w('earlier')} appearance={action}
              onClick={() => show(depth + stepPage)} />}
            {run.history.slice(-depth).map((item, index) => <div key={index} className="flex flex-wrap items-center gap-2 border-t border-divider py-2">
              <time className="text-muted">{date(item.at)}</time>
              <span className="wrap-anywhere">{workflowNodeTitle(item, w)} · {w('iteration')} {item.iteration}</span>
              <strong>{status(item.status)}</strong>
              <DiagnosticReport dark={dark} event={item.diagnostic} />
              {item.child && <ButtonControl label={w('child')} appearance={action} disabled={busy} onClick={() => selectRun(item.child)} />}
            </div>)}
            <details key={run.id} className="text-xs text-muted">
              <summary className="cursor-pointer">{w('historyTechnical')}</summary>
              <p className="break-all">{w('historyRunId')} · {run.id}</p>
              {run.history.slice(-depth).map((item, index) => item.delivery && <p key={index} className="break-all">
                {date(item.at)} · {workflowNodeTitle(item, w)} · {w('delivery')} · {item.delivery}
              </p>)}
            </details>
          </>}
        </> : <>
          {list.isSuccess && !rows.length && <p>{w('noRuns')}</p>}
          {rows.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 border-b border-divider py-1">
            <time className="text-muted">{date(item.createdAt)}</time>
            <span className="wrap-anywhere">{item.processLabel || w('historyProcess')} · {w('version')} {item.version} · {workflowNodeTitle(item, w)}</span>
            {item.actorLabel && <span className="wrap-anywhere text-muted">{w('actor')} · {item.actorLabel}</span>}
            <strong className="me-auto">{status(item.status)}</strong>
            <ButtonControl label={t('details')} appearance={action} onClick={() => selectRun(item.id)} />
          </div>)}
          {list.hasNextPage && <ButtonControl label={w('more')} appearance={action} disabled={busy}
            onClick={() => void list.fetchNextPage()} />}
        </>}
        {busy && <ShellLoading>{t('loading')}</ShellLoading>}
      </div>
    </div>
    {confirm && <ConfirmWorkflowCancel dark={dark} close={() => ask(false)} cancel={() => control.mutate('cancel')} />}
    {answer && <WorkflowDialog {...props} picked={{ task: answer, title: workflowTaskTitle(answer, w) }}
      close={() => { respond(undefined); refresh() }} />}
  </>
  return close ? <SettingsDialog dark={dark} title={title} wide onClose={close} busy={control.isPending} actions={reload}>
    {content}
  </SettingsDialog> : content
}
