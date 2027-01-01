import { RowActionMenu } from '../ui/ActionMenu'
import { IconClock, IconEdit, IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { request } from '../records'
import { SettingsDialog, useDialogChanges } from '../ui/SettingsDialog'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { NumberControl } from '../ui/ValueControls'
import { RecordTable } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import {
  groups, handler, queues, run, schedules, states, statistics, useJobData, useJobObjects, useRefreshJobs,
  type Group, type Schedule, type Timing,
} from './jobs-model'
import { useOperations, type OperationsProps } from './Operations'
import { zones } from './preferences'
import { quiet, useSubject } from './runtime'
import { WorkflowTargets } from './WorkflowTargets'

type Dialog = OperationsProps & { close: () => void }

const queueGroups = new Set(['bulk', 'workflows', 'webhooks', 'mail', 'storage'])

export function groupLabel(key: string, op: (key: string) => string) {
  return queueGroups.has(key) ? op('queueGroup.' + key) + ' (' + key + ')' : key
}

function timing(source?: Timing): Timing {
  return { cron: source?.cron ?? '', enabled: source?.enabled ?? true, timezone: source?.timezone ?? 'UTC' }
}

function TimingFields({ dark, value, change, group }: {
  dark: boolean; value: Timing; change: (value: Timing) => void; group?: boolean
}) {
  const { op } = useOperations(dark)
  return <>
    <TextEntry dark={dark} label={op('cron')} required={!group} value={value.cron}
      description={group ? op('groupHelp') : undefined} change={cron => change({ ...value, cron })} />
    <Choice dark={dark} label={op('zone')} items={zones.includes(value.timezone) ? zones : [value.timezone, ...zones]}
      value={value.timezone} change={timezone => change({ ...value, timezone })} />
    <Toggle dark={dark} label={op('enabled')} checked={value.enabled} change={enabled => change({ ...value, enabled })} />
  </>
}

export function Queues({ dark, csrfToken, canManage }: OperationsProps & { canManage: boolean }) {
  const { t, op, action, primary, problem, date, timeZone } = useOperations(dark)
  const configured = useJobData('admin/jobs/groups', groups)
  const stats = useJobData('admin/jobs/statistics', statistics)
  const available = useJobData('admin/jobs/queues', queues)
  const refresh = useRefreshJobs()
  const [edit, select] = useState<Group>()
  const [groupId, chooseGroup] = useState<string>()
  const choices = configured.isSuccess ? configured.data : []
  const selected = choices.find(group => group.id === groupId)
  const create = useMutation({
    ...quiet,
    mutationFn: (id: string) => request('admin/jobs/groups/' + id + '/queues', { method: 'POST', csrfToken }),
    onSuccess: () => chooseGroup(undefined),
    onSettled: refresh,
  })
  const error = configured.error || stats.error || available.error
  const busy = configured.isFetching || stats.isFetching || available.isFetching || create.isPending
  const blocked = configured.isFetching || create.isPending
  return <div className="grid min-w-0 gap-3">
    <header className="flex flex-wrap items-center gap-2">
      <h2 className="me-auto font-semibold">{op('queueGroups')}</h2>
      <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={busy} onClick={() => { create.reset(); void refresh() }} />
      {canManage && <ButtonControl label={op('newQueue')} leading={<IconPlus />} appearance={primary}
        disabled={blocked || !choices.length} onClick={() => { create.reset(); chooseGroup(choices[0]?.id) }} />}
    </header>
    <p className="text-sm text-muted">{op('queuesHelp')}</p>
    {error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {create.isSuccess && <Alert dark={dark} tone="success" title={op('queueAdded')}
      description={groupLabel(create.variables, op)} dismiss={{ label: t('close'), onClick: () => create.reset() }} />}
    {configured.isSuccess && (choices.length ? <div className="min-w-0 divide-y divide-divider rounded-lg border border-divider bg-surface">
      {choices.map(group => <article key={group.id} aria-label={groupLabel(group.id, op)}
        className="flex flex-wrap items-center gap-3 p-3 text-sm">
        <div className="grid min-w-0 flex-1 basis-72 gap-2 @2xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <h3 className="font-semibold wrap-anywhere">{groupLabel(group.id, op)}</h3>
            <div className="flex flex-wrap gap-x-2">
              <span className="text-muted">{op(group.enabled ? 'enabled' : 'disabled')}</span>
              <span>{op('queues')} · <strong className="tabular-nums">{group.queues}</strong></span>
            </div>
          </div>
          <div className="min-w-0">
            <p className="text-muted">{op('groupDispatch')}</p>
            <p className="wrap-anywhere"><span>{group.cron || op('immediate')}</span> · <span>{group.timezone}</span></p>
          </div>
          <div>
            <p className="text-muted">{op('nextRun')}</p>
            <p className="wrap-anywhere">{group.nextRun ? date(group.nextRun) + ' · ' + timeZone : op('none')}</p>
          </div>
        </div>
        {canManage && <ButtonControl label={op('editGroup')} appearance={action} disabled={blocked}
          onClick={() => select(group)} />}
      </article>)}
    </div> : <p>{t('empty')}</p>)}
    <h2 className="mt-2 font-semibold">{op('diagnostics')}</h2>
    {!stats.isError && stats.data && <RecordTable label={op('diagnostics')} emptyLabel={t('empty')}
      pagination={{ dark }}
      data={stats.data} rowId={row => row.group} columns={[
        { id: 'group', header: op('group'), cell: ({ row }) => groupLabel(row.original.group, op) },
        ...states.map(state => ({ accessorKey: state, header: op(state), enableSorting: false })),
        { id: 'oldest', header: op('oldest'), cell: ({ row: { original: item } }) =>
          item.oldestQueuedAt ? date(item.oldestQueuedAt) + ' · ' + item.oldestAgeSeconds + ' ' + op('seconds') : op('none') },
      ]} />}
    <h2 className="mt-2 font-semibold">{op('queueAssignments')}</h2>
    {!available.isError && available.data && <RecordTable label={op('queues')} emptyLabel={t('empty')}
      pagination={{ dark }}
      data={available.data} rowId={row => row.id} columns={[
        { id: 'group', header: op('group'), cell: ({ row }) => groupLabel(row.original.group, op) },
        { id: 'queue', header: op('queue'), cell: ({ row }) => <span className="font-mono text-xs">{row.original.id}</span> },
        { id: 'job', header: op('id'), cell: ({ row }) => row.original.jobId
          ? <span className="font-mono text-xs">{row.original.jobId}</span> : op('queueFree') },
      ]} />}
    {busy && <ShellLoading>{t('loading')}</ShellLoading>}
    {canManage && edit && <TimingEditor dark={dark} csrfToken={csrfToken} target={edit} close={() => select(undefined)} />}
    {canManage && selected && <SettingsDialog dark={dark} title={op('newQueue')} busy={create.isPending}
      explicit onClose={() => chooseGroup(undefined)} footerClose actions={
        <ButtonControl label={t('confirm')} appearance={primary} disabled={blocked} onClick={() => create.mutate(selected.id)} />
      }>
      <p className="text-sm text-muted">{op('addQueue')}</p>
      <Choice dark={dark} label={op('group')} items={choices.map(item => item.id)} display={key => groupLabel(key, op)}
        value={selected.id} change={id => { create.reset(); chooseGroup(id) }} disabled={create.isPending} />
      <div className="flex flex-wrap items-center justify-between gap-2" aria-live="polite">
        <span>{op('queueCapacity')}</span>
        <strong className="text-lg tabular-nums">{selected.queues} → {selected.queues + 1}</strong>
      </div>
      {!selected.enabled && <Alert dark={dark} tone="warning" title={op('queueDisabled')} />}
      {create.isError && <Alert dark={dark} tone="error" title={problem(create.error)} description={op('queueCheck')} />}
    </SettingsDialog>}
  </div>
}

function TimingEditor({ dark, csrfToken, target, close }: Dialog & { target: Group | Schedule }) {
  const { op, primary, problem } = useOperations(dark)
  const [value, set] = useState(() => timing(target))
  const group = 'queues' in target
  const refresh = useRefreshJobs()
  const save = useMutation({
    ...quiet, mutationFn: () => request('admin/jobs/' + (group ? 'groups/' : 'schedules/') + target.id, {
      method: group ? 'PUT' : 'PATCH', csrfToken, body: { ...value, cron: value.cron.trim() },
    }),
    onSuccess: () => { close(); void refresh() },
  })
  const title = group ? op('editGroup') + ' · ' + groupLabel(target.id, op) : op('editTiming') + ' · ' + target.id
  const disabled = !group && !value.cron.trim()
  const submit = () => save.mutate()
  return <SettingsDialog dark={dark} title={title} onClose={close} busy={save.isPending} dirty={useDialogChanges(value)}
    onSave={submit} saveDisabled={disabled}
    footerClose actions={
      <ButtonControl label={op('save')} appearance={primary} disabled={disabled} onClick={submit} />
    }>
    <p className="text-sm text-muted">{op(group ? 'groupTimingHelp' : 'timingHelp')}</p>
    <div className="grid gap-3" inert={save.isPending}><TimingFields dark={dark} group={group} value={value} change={set} /></div>
    {save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
  </SettingsDialog>
}

export function Schedules({ dark, csrfToken, canManage, canRead }: OperationsProps & { canRead: boolean; canManage: boolean }) {
  const { op, t, action, primary, date, problem } = useOperations(dark)
  const subject = useSubject()
  const list = useJobData('admin/jobs/schedules', schedules, canRead)
  const refresh = useRefreshJobs()
  const [selected, open] = useState<Schedule | 'new'>()
  const [edit, select] = useState<Schedule>()
  const [pending, confirm] = useState<string>()
  const remove = useMutation({
    ...quiet, mutationFn: (id: string) => request('admin/jobs/schedules/' + id, { method: 'DELETE', csrfToken }),
    onSettled: refresh,
  })
  const error = list.error || remove.error
  return <div className="grid gap-3">
    <div className="flex flex-wrap items-center justify-end gap-2">
      {canRead && <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={list.isFetching} onClick={() => { remove.reset(); void refresh() }} />}
      {canManage && <ButtonControl label={op('newSchedule')} appearance={primary} onClick={() => open('new')} />}
    </div>
    {canRead && error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {!canRead ? <p className="text-sm text-muted">{op('noScheduleRead')}</p> :
      list.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : list.isSuccess &&
      <RecordTable data={list.data} rowId={row => row.id} label={op('schedules')} emptyLabel={op('noSchedules')} pagination={{ dark }}
        rowActions={canManage ? { label: t('recordActions'), floating: true, render: job => job.subjectId &&
          <RowActionMenu label={t('recordActions') + ' · ' + job.id} disabled={remove.isPending} items={[
            ...job.subjectId === subject && job.kind === 'record_export' && job.group === 'bulk' ? [
              { id: 'timing', label: op('editTiming'), icon: <IconClock />, onClick: () => select(job) },
              { id: 'edit', label: op('editSchedule'), icon: <IconEdit />, onClick: () => open(job) },
            ] : [],
            { id: 'remove', label: op('removeSchedule'), icon: <IconTrash />, tone: 'danger', onClick: () => confirm(job.id) },
          ]} /> } : undefined} columns={[
        { id: 'handler', header: op('handler'), cell: ({ row }) =>
          <>{handler(row.original.kind, op)}<p className="font-mono text-xs">{row.original.group} · {row.original.id}</p></> },
        { id: 'owner', header: op('owner'), cell: ({ row }) => row.original.subjectId || op('system') },
        { id: 'state', header: op('state'), cell: ({ row }) => op(row.original.enabled ? 'enabled' : 'disabled') },
        { id: 'cron', header: op('cron'), cell: ({ row }) => row.original.cron },
        { id: 'zone', header: op('zone'), cell: ({ row }) => row.original.timezone },
        { id: 'nextRun', header: op('nextRun'), cell: ({ row }) => row.original.nextRun ? date(row.original.nextRun) : op('none') },
      ]} />}
    {canManage && selected && (canRead || selected === 'new') && <ExportEditor dark={dark} csrfToken={csrfToken} close={() => open(undefined)}
      existing={selected === 'new' ? undefined : selected} />}
    {canManage && canRead && edit && <TimingEditor dark={dark} csrfToken={csrfToken} target={edit} close={() => select(undefined)} />}
    {canManage && canRead && pending && <MessageDialog open dark={dark} size="md" tone="error" title={op('removeHelp')} description={pending}
      onClose={() => confirm(undefined)} cancelLabel={t('cancel')}
      confirm={{ label: t('confirm'), onClick: () => { remove.mutate(pending); confirm(undefined) } }} />}
  </div>
}

export function ExportEditor({ dark, csrfToken, existing, manual, close }: Dialog & { existing?: Schedule; manual?: boolean }) {
  const { op, primary, problem, t } = useOperations(dark)
  const refresh = useRefreshJobs()
  const objects = useJobObjects('read')
  const [settings, set] = useState(() => timing(existing))
  const [current, select] = useState('')
  const [batchSize, size] = useState<number | null>(50)
  const [selected, restrict] = useState(false)
  const [ids, pick] = useState<string[]>([])
  const object = current || objects.data?.[0]?.object || ''
  const last = useRef<{ payload: string; key: string } | null>(null)
  const save = useMutation({
    ...quiet, mutationFn: async () => {
      const payload = { object, batchSize, ids: selected ? ids : undefined }
      if (manual) {
        const body = JSON.stringify(payload)
        if (last.current?.payload !== body) last.current = { payload: body, key: crypto.randomUUID() }
        return run.parse(await request('jobs/exports', { method: 'POST', csrfToken, body: payload, idempotencyKey: last.current.key })).id
      }
      const body = { ...settings, cron: settings.cron.trim(), group: 'bulk', kind: 'record_export', payload }
      await request('admin/jobs/schedules' + (existing ? '/' + existing.id : ''), {
        method: existing ? 'PUT' : 'POST', body, csrfToken,
      })
    },
    onSuccess: () => { if (!manual) close(); void refresh() },
  })
  const blocked = save.isPending || !object || !batchSize || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 200 ||
    (selected && (!ids.length || ids.length > 200)) || (!manual && !settings.cron.trim())
  const title = op(manual ? 'exportNow' : existing ? 'editSchedule' : 'newSchedule')
  const dirty = useDialogChanges(settings, current, batchSize, selected, ids)
  const submit = () => save.mutate()
  return <SettingsDialog dark={dark} title={title} onClose={close} busy={save.isPending} dirty={!save.data && dirty}
    onSave={manual ? undefined : submit} saveDisabled={blocked || !objects.data?.length}
    footerClose actions={!save.data && !!objects.data?.length &&
      <ButtonControl label={op(manual ? 'export' : 'save')} appearance={primary} disabled={blocked} onClick={submit} />}>
    {save.data ? <Alert dark={dark} tone="success" title={op('scheduled')} description={save.data} /> :
      objects.isError ? <Alert dark={dark} tone="error" title={problem(objects.error)} /> :
      objects.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : !objects.data.length ? <p>{t('denied')}</p> :
      <div className="grid min-w-0 gap-3" inert={save.isPending}>
        {existing && <Alert dark={dark} tone="warning" title={op('replaceHelp')} />}
        {!manual && <TimingFields dark={dark} value={settings} change={set} />}
        <Choice dark={dark} label={op('object')} items={objects.data.map(item => item.object)} value={object}
          display={key => objects.data.find(item => item.object === key)?.label || key}
          change={key => { if (key !== object) { select(key); pick([]) } }} />
        <CrmField standalone dark={dark} fieldType="integer" widthUnits="full" required label={op('batchSize')}>
          {control => <NumberControl {...control} min={1} max={200} value={batchSize}
            decrease={op('decrease')} increase={op('increase')} onValueChange={size} />}
        </CrmField>
        <Toggle dark={dark} label={op('chooseRecords')} checked={selected} change={checked => { restrict(checked); pick([]) }} />
        {selected && <WorkflowTargets key={object} dark={dark} csrfToken={csrfToken} object={object} multiple
          disabled={save.isPending} change={pick} />}
        {save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
      </div>}
  </SettingsDialog>
}
