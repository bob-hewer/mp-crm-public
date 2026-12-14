import { Tabs } from '@base-ui/react/tabs'
import { IconCalendarClock, IconDatabaseExport, IconHistory, IconListDetails, IconRefresh } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { recordRow, request, requestRaw } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { downloadFile } from '../ui/AttachmentControl'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice, TextEntry } from './BuilderFields'
import { JobEditor } from './JobEditor'
import { ExportEditor, Queues, Schedules } from './JobSettings'
import { groups, handler, run, states, useJobData, useRefreshJobs, type Run } from './jobs-model'
import { Navigation, OperationDialog, useOperations, type OperationsProps } from './Operations'
import { quiet } from './runtime'

const tabs = { runs: IconHistory, mine: IconDatabaseExport, queues: IconListDetails, schedules: IconCalendarClock }
const output = z.object({ number: z.int().positive().nullable(), rows: recordRow.array() })

export function Jobs({ canManage = true, canRead = true, ...props }: OperationsProps & { canManage?: boolean; canRead?: boolean }) {
  const { dark } = props
  const { op, i18n } = useOperations(dark)
  const [selected, select] = useState('runs')
  const allowed = Object.entries(tabs).filter(([key]) =>
    key === 'mine' || canRead || (key === 'schedules' && canManage))
  const tab = allowed.some(([key]) => key === selected) ? selected : canManage ? 'schedules' : 'mine'
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="@container min-h-0 flex-1 overflow-auto p-3 sm:p-5" aria-label={op('jobs')}>
      <Tabs.Root value={tab} onValueChange={select} className="mx-auto grid max-w-7xl gap-3">
        <h1 className="text-xl font-semibold">{op('jobs')}</h1>
        <ViewTabList label={op('jobs')} variant="pill" dark={dark}>
          {allowed.map(([key, icon]) =>
            <ViewTab key={key} value={key} icon={icon} name={op(key)} active={tab === key} />)}
        </ViewTabList>
        {canRead && <Tabs.Panel value="runs" className="min-w-0"><Runs {...props} mine={false} /></Tabs.Panel>}
        <Tabs.Panel value="mine" className="min-w-0"><Runs {...props} mine /></Tabs.Panel>
        {canRead && <Tabs.Panel value="queues" className="min-w-0"><Queues {...props} canManage={canManage} /></Tabs.Panel>}
        {(canManage || canRead) && <Tabs.Panel value="schedules" className="min-w-0">
          <Schedules {...props} canRead={canRead} canManage={canManage} />
        </Tabs.Panel>}
      </Tabs.Root>
    </section>
  </FieldSet>
}

const pageSize = 50
function Runs({ dark, csrfToken, mine }: OperationsProps & { mine: boolean }) {
  const { op, t, action, primary, date, problem } = useOperations(dark)
  const refresh = useRefreshJobs()
  const [detail, open] = useState<Run>()
  const [creating, create] = useState(false)
  const [toCancel, confirm] = useState<string>()
  const [group, setGroup] = useState('all')
  const [state, setState] = useState('all')
  const [scheduleId, setSchedule] = useState('')
  const [offset, go] = useState(0)
  const choices = useJobData('admin/jobs/groups', groups, !mine)
  const params = new URLSearchParams({ limit: String(pageSize + 1), offset: String(offset) })
  const invalid = !!scheduleId && !z.guid().lowercase().safeParse(scheduleId).success
  if (!mine && group !== 'all') params.set('group', group)
  if (!mine && state !== 'all') params.set('state', state)
  if (mine && scheduleId) params.set('scheduleId', scheduleId)
  const list = useJobData((mine ? 'jobs?' : 'admin/jobs/runs?') + params, run.array(), !invalid)
  const cancel = useMutation({
    ...quiet, mutationFn: (id: string) => request('jobs/' + id, { method: 'DELETE', csrfToken }),
    onSettled: refresh,
  })
  const close = () => create(false)
  const error = choices.error || list.error || cancel.error
  return <div className="grid gap-3">
    <div className="flex flex-wrap items-end gap-2">
      {mine ? <div className="min-w-0 flex-1">
        <TextEntry dark={dark} label={op('schedule')} value={scheduleId} required={false}
          issue={invalid ? op('invalidId') : undefined} change={id => { setSchedule(id.trim()); go(0) }} />
      </div> : <div className="grid min-w-0 flex-1 gap-2 @xl:grid-cols-2">
        <Choice dark={dark} label={op('group')} items={['all', ...(choices.data?.map(item => item.id) ?? [])]}
          value={group} display={key => key === 'all' ? op(key) : key} change={value => { setGroup(value); go(0) }} />
        <Choice dark={dark} label={op('state')} items={['all', ...states]} value={state}
          display={op} change={value => { setState(value); go(0) }} />
      </div>}
      <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={list.isFetching || invalid} onClick={() => { cancel.reset(); void refresh() }} />
      <ButtonControl label={op(mine ? 'exportNow' : 'newJob')} appearance={primary} onClick={() => create(true)} />
    </div>
    {error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {!invalid && !list.isError && (list.isPending ? <p role="status">{t('loading')}</p> :
      <RecordTable data={list.data.slice(0, pageSize)} rowId={row => row.id}
        label={op(mine ? 'mine' : 'runs')} emptyLabel={op('noJobs')} columns={[
          { id: 'handler', header: op('handler'), cell: ({ row }) =>
            <>{handler(row.original.kind, op)}<div className="text-xs text-muted">{row.original.group}</div></> },
          { id: 'state', header: op('state'), cell: ({ row }) => op(row.original.state) },
          { id: 'attempts', header: op('attempts'), cell: ({ row }) => row.original.attempts },
          { id: 'runAt', header: op('runAt'), cell: ({ row }) => date(row.original.runAt || row.original.createdAt) },
          { id: 'processed', header: op('processed'), cell: ({ row }) => row.original.processed },
          { id: 'actions', header: '', cell: ({ row: { original: job } }) => <div className="flex flex-wrap justify-end gap-1">
            <ButtonControl label={t('details')} appearance={action} onClick={() => open(job)} />
            {(mine || job.canCancel) && (job.state === 'running' || job.state === 'queued') && <ButtonControl label={op('stop')}
              appearance={action} disabled={cancel.isPending} onClick={() => confirm(job.id)} />}
          </div> },
        ]} />)}
    <Navigation dark={dark} busy={list.isFetching || invalid}
      previous={offset ? () => go(offset - pageSize) : undefined}
      next={(list.data?.length ?? 0) > pageSize && offset < 1_000_000 ? () => go(offset + pageSize) : undefined} />
    {detail && <RunDetails dark={dark} row={detail} mine={mine} close={() => open(undefined)} />}
    {creating && (mine ? <ExportEditor dark={dark} csrfToken={csrfToken} manual close={close} /> :
      <JobEditor dark={dark} csrfToken={csrfToken} close={close} />)}
    {toCancel && <MessageDialog open dark={dark} size="md" tone="warning" title={op('stopHelp')} description={toCancel}
      onClose={() => confirm(undefined)} cancelLabel={t('cancel')}
      confirm={{ label: t('confirm'), onClick: () => { cancel.mutate(toCancel); confirm(undefined) } }} />}
  </div>
}

function RunDetails({ dark, row, mine, close }: { dark: boolean; row: Run; mine: boolean; close: () => void }) {
  const { op, t, date } = useOperations(dark)
  const values = {
    id: row.id, group: row.group, handler: handler(row.kind, op), state: op(row.state), createdAt: date(row.createdAt),
    runAt: row.runAt && date(row.runAt), attempts: row.attempts, processed: row.processed, queue: row.queueId,
    schedule: row.scheduleId, failure: row.lastError && op(row.lastError),
    failureTime: row.lastFailureAt && date(row.lastFailureAt), failureRow: mine ? row.rowFailure?.row : undefined,
  }
  return <OperationDialog dark={dark} title={t('details')} close={close}>
    <dl className="grid gap-2 text-sm">
      {Object.entries(values).map(([key, value]) => value != null && <div key={key} className="flex flex-wrap justify-between gap-1">
        <dt className="text-muted">{op(key)}</dt><dd className="wrap-anywhere">{value}</dd>
      </div>)}
    </dl>
    {mine && row.rowFailure?.issues && <pre className="overflow-auto text-xs">{JSON.stringify(row.rowFailure.issues, null, 2)}</pre>}
    {mine && row.kind === 'record_export' && row.state === 'succeeded' && <ExportResult dark={dark} id={row.id} />}
  </OperationDialog>
}

function ExportResult({ dark, id }: { dark: boolean; id: string }) {
  const { op, action, t, problem } = useOperations(dark)
  const [pages, go] = useState<number[]>([])
  const result = useJobData('jobs/' + id + '/result?after=' + (pages.at(-1) ?? 0), output, !!pages.length)
  const next = result.data?.number
  const file = useMutation({
    ...quiet, mutationFn: async () => {
      const response = await requestRaw('jobs/' + id + '/file', { method: 'GET' })
      const blob = await response.blob()
      downloadFile(new File([blob], id + (blob.type.includes('csv') ? '.csv' : '.xlsx'), { type: blob.type }))
    },
  })
  return <>
    <div className="flex flex-wrap gap-2">
      <ButtonControl appearance={action} label={op('results')} disabled={result.isFetching}
        onClick={() => { file.reset(); if (pages.length) void result.refetch(); else go([0]) }} />
      <ButtonControl appearance={action} label={op('download')} disabled={file.isPending} onClick={() => file.mutate()} />
    </div>
    {file.isError && <Alert dark={dark} tone="error" title={problem(file.error)} />}
    {!!pages.length && <>
      {result.isError ? <Alert dark={dark} tone="error" title={problem(result.error)} /> :
        result.isPending ? <p role="status">{t('loading')}</p> :
          <pre className="max-h-64 overflow-auto text-xs">{JSON.stringify(result.data.rows, null, 2)}</pre>}
      <Navigation dark={dark} busy={result.isFetching} previous={pages.length > 1 ? () => go(pages.slice(0, -1)) : undefined}
        next={next ? () => go([...pages, next]) : undefined} />
    </>}
  </>
}
