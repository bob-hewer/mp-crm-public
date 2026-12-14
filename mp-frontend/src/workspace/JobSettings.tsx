import { IconRefresh } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { NumberControl } from '../ui/ValueControls'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import {
  groups, handler, queues, run, schedules, states, statistics, useJobData, useJobObjects, useRefreshJobs,
  type Group, type Schedule, type Timing,
} from './jobs-model'
import { OperationDialog, OperationsTable, useOperations, type OperationsProps } from './Operations'
import { zones } from './preferences'
import { quiet, useSubject } from './runtime'
import { WorkflowTargets } from './WorkflowTargets'

type Dialog = OperationsProps & { close: () => void }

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
  const { t, op, action, problem, date } = useOperations(dark)
  const configured = useJobData('admin/jobs/groups', groups)
  const stats = useJobData('admin/jobs/statistics', statistics)
  const available = useJobData('admin/jobs/queues', queues)
  const refresh = useRefreshJobs()
  const [edit, select] = useState<Group>()
  const [add, confirm] = useState<string>()
  const create = useMutation({
    ...quiet,
    mutationFn: (id: string) => request('admin/jobs/groups/' + id + '/queues', { method: 'POST', csrfToken }),
    onSettled: refresh,
  })
  const error = configured.error || stats.error || available.error || create.error
  const busy = configured.isFetching || stats.isFetching || available.isFetching || create.isPending
  return <div className="grid gap-3">
    <div className="flex items-center justify-between gap-2">
      <h2 className="font-semibold">{op('diagnostics')}</h2>
      <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={busy} onClick={() => { create.reset(); void refresh() }} />
    </div>
    {error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {!stats.isError && stats.data && <OperationsTable columns={[op('group'), ...states.map(op), op('oldest')]}>
      {stats.data.map(item => <tr key={item.group}><td>{item.group}</td>
        {states.map(state => <td key={state}>{item[state]}</td>)}
        <td>{item.oldestQueuedAt ? date(item.oldestQueuedAt) + ' · ' + item.oldestAgeSeconds + ' ' + op('seconds') : op('none')}</td>
      </tr>)}
    </OperationsTable>}
    <p className="text-sm text-muted">{op('queuesHelp')}</p>
    {!configured.isError && configured.data && <OperationsTable columns={[
      op('group'), op('state'), op('cron'), op('zone'), op('nextRun'), op('queues'), '',
    ]}>
      {configured.data.map(item => <tr key={item.id}>
        <td>{item.id}</td><td>{op(item.enabled ? 'enabled' : 'disabled')}</td>
        <td>{item.cron || op('immediate')}</td><td>{item.timezone}</td>
        <td>{item.nextRun ? date(item.nextRun) : op('none')}</td><td>{item.queues}</td>
        <td>{canManage && <div className="flex flex-wrap justify-end gap-1">
          <ButtonControl label={op('editGroup')} appearance={action} disabled={busy} onClick={() => select(item)} />
          <ButtonControl label={op('newQueue')} appearance={action} disabled={busy} onClick={() => confirm(item.id)} />
        </div>}</td>
      </tr>)}
    </OperationsTable>}
    {!available.isError && available.data && <OperationsTable columns={[op('group'), op('queue'), op('id')]}>
      {available.data.map(item => <tr key={item.id}>
        <td>{item.group}</td><td className="font-mono text-xs">{item.id}</td><td className="font-mono text-xs">{item.jobId}</td>
      </tr>)}
    </OperationsTable>}
    {busy && <p role="status">{t('loading')}</p>}
    {canManage && edit && <TimingEditor dark={dark} csrfToken={csrfToken} target={edit} close={() => select(undefined)} />}
    {canManage && add && <MessageDialog open dark={dark} size="md" tone="warning" title={op('addQueue')} description={add}
      onClose={() => confirm(undefined)} cancelLabel={t('cancel')}
      confirm={{ label: t('confirm'), onClick: () => { create.mutate(add); confirm(undefined) } }} />}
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
  return <OperationDialog dark={dark} title={op(group ? 'editGroup' : 'editTiming') + ' · ' + target.id} close={close} pending={save.isPending}>
    {!group && <p className="text-sm text-muted">{op('timingHelp')}</p>}
    <div className="grid gap-3" inert={save.isPending}><TimingFields dark={dark} group={group} value={value} change={set} /></div>
    {save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
    <ButtonControl label={op('save')} appearance={primary} disabled={save.isPending || (!group && !value.cron.trim())}
      onClick={() => save.mutate()} />
  </OperationDialog>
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
      list.isPending ? <p role="status">{t('loading')}</p> : list.isSuccess && (!list.data.length ? <p>{op('noSchedules')}</p> :
      <OperationsTable columns={[op('handler'), op('owner'), op('state'), op('cron'), op('zone'), op('nextRun'), '']}>
        {list.data.map(row => <tr key={row.id}>
          <td>{handler(row.kind, op)}<p className="font-mono text-xs">{row.group} · {row.id}</p></td>
          <td className="wrap-anywhere">{row.subjectId || op('system')}</td>
          <td>{op(row.enabled ? 'enabled' : 'disabled')}</td><td>{row.cron}</td><td>{row.timezone}</td>
          <td>{row.nextRun ? date(row.nextRun) : op('none')}</td>
          <td>{canManage && row.subjectId && <div className="flex flex-wrap justify-end gap-1">
            {row.subjectId === subject && row.kind === 'record_export' && row.group === 'bulk' && <>
              <ButtonControl label={op('editTiming')} appearance={action} disabled={remove.isPending} onClick={() => select(row)} />
              <ButtonControl label={op('editSchedule')} appearance={action} disabled={remove.isPending} onClick={() => open(row)} />
            </>}
            <ButtonControl label={op('removeSchedule')} appearance={action} disabled={remove.isPending} onClick={() => confirm(row.id)} />
          </div>}</td>
        </tr>)}
      </OperationsTable>)}
    {canManage && selected && (canRead || selected === 'new') && <ExportEditor dark={dark} csrfToken={csrfToken} close={() => open(undefined)}
      existing={selected === 'new' ? undefined : selected} />}
    {canManage && canRead && edit && <TimingEditor dark={dark} csrfToken={csrfToken} target={edit} close={() => select(undefined)} />}
    {canManage && canRead && pending && <MessageDialog open dark={dark} size="md" tone="warning" title={op('removeHelp')} description={pending}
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
  return <OperationDialog dark={dark} title={title} close={close} pending={save.isPending}>
    {save.data ? <Alert dark={dark} tone="success" title={op('scheduled')} description={save.data} /> :
      objects.isError ? <Alert dark={dark} tone="error" title={problem(objects.error)} /> :
      objects.isPending ? <p role="status">{t('loading')}</p> : !objects.data.length ? <p>{t('denied')}</p> :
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
        <ButtonControl label={op(manual ? 'export' : 'save')} appearance={primary} disabled={blocked} onClick={() => save.mutate()} />
      </div>}
  </OperationDialog>
}
