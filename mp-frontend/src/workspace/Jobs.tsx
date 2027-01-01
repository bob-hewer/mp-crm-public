import { RowActionMenu } from '../ui/ActionMenu'
import { Tabs } from '@base-ui/react/tabs'
import { IconCalendarClock, IconDatabaseExport, IconHistory, IconListDetails, IconPlayerStop, IconRefresh } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { reportDiagnostic } from '../diagnostics'
import { DiagnosticReport } from './DiagnosticReport'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { recordRow, request, requestRaw } from '../records'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ButtonControl } from '../ui/ActionControls'
import { downloadFile } from '../ui/AttachmentControl'
import { CrmValue } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { RecordTable, type RecordColumns } from '../ui/records/RecordTable'
import { tablePageSize } from '../ui/records/TablePagination'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { JobEditor } from './JobEditor'
import { ExportEditor, groupLabel, Queues, Schedules } from './JobSettings'
import { groups, handler, run, states, useJobData, useRefreshJobs, type Run } from './jobs-model'
import { projectedText, useCursorPages, useOperations, type OperationsProps } from './Operations'
import { quiet } from './runtime'

const tabs = { runs: IconHistory, mine: IconDatabaseExport, queues: IconListDetails, schedules: IconCalendarClock }
const output = z.object({ number: z.int().positive().nullable(), rows: recordRow.array() })

export function Jobs({ canManage = true, canRead = true, canCreate = true, ...props }: OperationsProps & {
  canManage?: boolean; canRead?: boolean; canCreate?: boolean
}) {
  const { dark } = props
  const { op, i18n, action } = useOperations(dark)
  const [selected, select] = useWorkspaceState('settings.jobs', z.string(), 'runs')
  const [editing, edit] = useState(false)
  const allowed = Object.entries(tabs).filter(([key]) =>
    key === 'mine' || canRead || (key === 'schedules' && canManage))
  const tab = allowed.some(([key]) => key === selected) ? selected : canManage ? 'schedules' : 'mine'
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="@container shell-page flex flex-col" aria-label={op('jobs')}>
      <Tabs.Root value={tab} onValueChange={select} className="flex min-h-0 max-w-7xl flex-col gap-3">
        <ViewTabList label={op('jobs')} variant="pill" dark={dark}
          endActions={canCreate && <ButtonControl label={op('newJob')} appearance={action} onClick={() => edit(true)} />}>
          {allowed.map(([key, icon]) =>
            <ViewTab key={key} value={key} icon={icon} name={op(key)} active={tab === key} />)}
        </ViewTabList>
        {tab !== 'queues' && <p className="text-sm text-muted">{op(tab + 'Help')}</p>}
        {canRead && <Tabs.Panel value="runs" className="flex min-h-0 min-w-0 flex-col"><Runs {...props} mine={false} /></Tabs.Panel>}
        <Tabs.Panel value="mine" className="flex min-h-0 min-w-0 flex-col"><Runs {...props} mine /></Tabs.Panel>
        {canRead && <Tabs.Panel value="queues" className="min-w-0"><Queues {...props} canManage={canManage} /></Tabs.Panel>}
        {(canManage || canRead) && <Tabs.Panel value="schedules" className="min-w-0">
          <Schedules {...props} canRead={canRead} canManage={canManage} />
        </Tabs.Panel>}
      </Tabs.Root>
      {canCreate && editing && <JobEditor {...props} close={() => edit(false)} />}
    </section>
  </FieldSet>
}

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
  // Both endpoints accept at most 100 rows, including the continuation probe.
  const [pageSize, setPageSize] = useState<number>(tablePageSize)
  const choices = useJobData('admin/jobs/groups', groups, !mine)
  const params = new URLSearchParams({ limit: String(pageSize + 1), offset: String(offset) })
  const invalid = !!scheduleId && !z.guid().lowercase().safeParse(scheduleId).success
  if (!mine && group !== 'all') params.set('group', group)
  if (!mine && state !== 'all') params.set('state', state)
  if (mine && scheduleId) params.set('scheduleId', scheduleId)
  const list = useJobData((mine ? 'jobs?' : 'admin/jobs/runs?') + params, run.array(), !invalid, rows => {
    if (mine) reportDiagnostic(csrfToken, rows.slice(0, pageSize).map(row => row.state === 'failed' ? row.diagnostic : undefined))
  })
  const cancel = useMutation({
    ...quiet, mutationFn: (id: string) => request('jobs/' + id, { method: 'DELETE', csrfToken }),
    onSettled: refresh,
  })
  const close = () => create(false)
  const error = choices.error || list.error || cancel.error
  const rows = list.isSuccess ? list.data.slice(0, pageSize) : []
  const more = list.isSuccess && list.data.length > pageSize
  return <div className="flex min-h-0 flex-col gap-3">
    <div className="flex flex-wrap items-end gap-2">
      {mine ? <div className="min-w-0 flex-1">
        <TextEntry dark={dark} label={op('schedule')} value={scheduleId} required={false}
          issue={invalid ? op('invalidId') : undefined} change={id => { setSchedule(id.trim()); go(0) }} />
      </div> : <div className="grid min-w-0 flex-1 gap-2 @xl:grid-cols-2">
        <Choice dark={dark} label={op('group')} items={['all', ...(choices.data?.map(item => item.id) ?? [])]}
          value={group} display={key => key === 'all' ? op(key) : groupLabel(key, op)} change={value => { setGroup(value); go(0) }} />
        <Choice dark={dark} label={op('state')} items={['all', ...states]} value={state}
          display={op} change={value => { setState(value); go(0) }} />
      </div>}
      <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={list.isFetching || invalid} onClick={() => { cancel.reset(); void refresh() }} />
      {mine && <ButtonControl label={op('exportNow')} appearance={primary} onClick={() => create(true)} />}
    </div>
    {error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {!invalid && (list.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
      <RecordTable data={rows} rowId={row => row.id} busy={list.isFetching}
        rowActions={{ label: t('recordActions'), floating: true, render: job => {
          const items = [{ id: 'details', label: t('details'), icon: <IconListDetails />, onClick: () => {
            if (mine && job.state === 'failed' && job.diagnostic) reportDiagnostic(csrfToken, job.diagnostic)
            open(job)
          } }]
          return <RowActionMenu label={t('recordActions') + ' · ' + job.id} items={
            (mine || job.canCancel) && (job.state === 'running' || job.state === 'queued') ? [
              ...items, { id: 'stop', label: op('stop'), icon: <IconPlayerStop />, disabled: cancel.isPending, onClick: () => confirm(job.id) },
            ] : items
          } />
        } }}
        pagination={{ dark, size: pageSize, maxSize: 99, onSizeChange: size => { setPageSize(size); go(0) }, page: {
          offset, go, reachable: offset + rows.length + Number(more && offset < 1_000_000),
          total: list.isSuccess && !more && (!offset || rows.length) ? offset + rows.length : undefined,
          previous: offset ? () => go(offset - pageSize) : undefined,
          next: more && offset < 1_000_000 ? () => go(offset + pageSize) : undefined,
        } }}
        label={op(mine ? 'mine' : 'runs')} emptyLabel={list.isSuccess ? op('noJobs') : ''} columns={[
          { id: 'handler', header: op('handler'), cell: ({ row }) =>
            <>{handler(row.original.kind, op)}<div className="text-xs text-muted">{groupLabel(row.original.group, op)}</div></> },
          { id: 'state', header: op('state'), cell: ({ row }) => op(row.original.state) },
          { id: 'attempts', header: op('attempts'), cell: ({ row }) => row.original.attempts },
          { id: 'runAt', header: op('runAt'), cell: ({ row }) => date(row.original.runAt || row.original.createdAt) },
          { id: 'processed', header: op('processed'), cell: ({ row }) => row.original.processed },
        ]} />)}
    {detail && <RunDetails dark={dark} row={detail} mine={mine} close={() => open(undefined)} />}
    {creating && mine && <ExportEditor dark={dark} csrfToken={csrfToken} manual close={close} />}
    {toCancel && <MessageDialog open dark={dark} size="md" tone="warning" title={op('stopHelp')} description={toCancel}
      onClose={() => confirm(undefined)} cancelLabel={t('cancel')}
      confirm={{ label: t('confirm'), onClick: () => { cancel.mutate(toCancel); confirm(undefined) } }} />}
  </div>
}

function RunDetails({ dark, row, mine, close }: { dark: boolean; row: Run; mine: boolean; close: () => void }) {
  const { op, t, date, i18n } = useOperations(dark)
  const messages = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const values = {
    id: row.id, group: row.group, handler: handler(row.kind, op), state: op(row.state), createdAt: date(row.createdAt),
    runAt: row.runAt && date(row.runAt), attempts: row.attempts, processed: row.processed, queue: row.queueId,
    schedule: row.scheduleId, failure: row.lastError && op(row.lastError),
    failureTime: row.lastFailureAt && date(row.lastFailureAt), failureRow: mine ? row.rowFailure?.sourceRow ?? row.diagnostic?.reasons[0]?.row ?? row.rowFailure?.row : undefined,
  }
  return <SettingsDialog dark={dark} title={t('details')} onClose={close}>
    <div className="grid min-w-0 gap-2 sm:grid-cols-2">
      {Object.entries(values).map(([key, value]) => value != null && <CrmValue key={key} label={op(key)}
        widthUnits="full" fieldType={typeof value === 'number' ? 'integer' : 'text'} value={String(value)} />)}
    </div>
    <DiagnosticReport dark={dark} event={row.diagnostic} explained={!!row.rowFailure?.issues?.length} />
    {mine && !!row.rowFailure?.issues?.length && <RecordTable label={op('issues')} emptyLabel={op('none')} pagination={{ dark }}
      data={row.rowFailure.issues.map((issue, index) => ({ issue, index }))} rowId={item => String(item.index)}
      columns={[
        { id: 'issue', header: op('issues'), cell: ({ row }) =>
          <span className="block min-w-36 whitespace-normal wrap-anywhere">{describeIssue(row.original.issue, messages)}</span> },
        { id: 'details', header: t('details'), cell: ({ row }) =>
          <span className="block min-w-36 whitespace-pre-wrap wrap-anywhere">{projectedText(row.original.issue, i18n)}</span> },
      ]} />}
    {mine && row.kind === 'record_export' && row.state === 'succeeded' && <ExportResult dark={dark} id={row.id} />}
  </SettingsDialog>
}

function ExportResult({ dark, id }: { dark: boolean; id: string }) {
  const { op, action, t, problem, i18n } = useOperations(dark)
  const pages = useCursorPages()
  const [visible, show] = useState(false)
  const result = useJobData('jobs/' + id + '/result?after=' + (pages.cursor ?? 0), output, visible)
  const data = result.isSuccess ? result.data : undefined
  const rows = data?.rows.map(({ id, version, values, ...details }) => ({
    id, version, values, details: Object.keys(details).length ? projectedText(details, i18n) : '',
  })) ?? []
  const columns: Array<RecordColumns<typeof rows[number]>[number]> = [
    { id: 'id', header: op('recordId'), cell: ({ row }) => row.original.id },
    { id: 'version', header: op('version'), cell: ({ row }) => row.original.version },
  ]
  for (const key of new Set(rows.flatMap(row => Object.keys(row.values)))) {
    columns.push({ id: 'field.' + key, header: key, cell: ({ row: { original: { values } } }) =>
      <span className="block min-w-24 max-w-80 whitespace-pre-wrap wrap-anywhere">
        {projectedText(Object.hasOwn(values, key) ? values[key] : undefined, i18n)}
      </span> })
  }
  if (rows.some(row => row.details)) columns.push({ id: 'details', header: t('details'), cell: ({ row }) =>
    <span className="block min-w-36 max-w-80 whitespace-pre-wrap wrap-anywhere">{row.original.details}</span> })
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
        onClick={() => { file.reset(); if (visible) void result.refetch(); else show(true) }} />
      <ButtonControl appearance={action} label={op('download')} disabled={file.isPending} onClick={() => file.mutate()} />
    </div>
    {file.isError && <Alert dark={dark} tone="error" title={problem(file.error)} />}
    {visible && <>
      {result.isError && <Alert dark={dark} tone="error" title={problem(result.error)} />}
      {result.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
        <div className="flex max-h-64 min-w-0 flex-col">
          <RecordTable label={op('record_export')} emptyLabel={data ? t('empty') : ''} data={rows} rowId={row => row.id}
            columns={columns} busy={result.isFetching} pagination={{ dark, page: pages.page(rows.length, data?.number ?? undefined) }} />
        </div>}
    </>}
  </>
}
