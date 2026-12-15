import { hashKey, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import { useContext, useRef, useState } from 'react'
import { getRecord, page, recordRow, request, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { FieldSet } from '../ui/field-presentation'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { SwitchControl } from '../ui/ValueControls'
import {
  bookingInstant, bookingWindows, editAllocations, eligible, projectedRange, reservation, validQuantity, validRange,
  type Allocation, type TaskStatus,
} from './booking-model'
import type { Interval } from './calendar-model'
import { localDateTime } from './field-display'
import { PreferencesContext } from './preferences'
import { useInputLabels } from './input-labels'
import { usePlanningLabels } from './planning-labels'
import { quiet } from './runtime'

type Props = {
  dark: boolean
  csrfToken: string
  day: Date
  resources: RecordRow[]
  choices?: RecordRow[]
  refresh?: () => void
  bookingId?: string
  close: () => void
  done: (status: 'releaseDone' | 'saved') => void
}
// Explicit retries of the same command reuse its key even after a lost response.
function useBookingWrite({ csrfToken, done }: Props) {
  const prior = useRef<{ key: string; fingerprint: string }>(undefined)
  return useMutation({
    mutationFn: async ({ operation, body }: { operation: 'create' | 'change' | 'release'; body: object }) => {
      const fingerprint = hashKey([operation, body])
      if (prior.current?.fingerprint !== fingerprint) prior.current = { fingerprint, key: crypto.randomUUID() }
      const result = await request('planning/reservations/' + operation, {
        method: 'POST', csrfToken, body, idempotencyKey: prior.current.key,
      })
      if (operation !== 'release') recordRow.parse(result)
      return operation
    },
    onSuccess: operation => done(operation === 'release' ? 'releaseDone' : 'saved'),
  })
}

export function BookingDialog(props: Props) {
  return <FieldSet usage="admin" layout="tile">
    {props.bookingId ? <Existing {...props} bookingId={props.bookingId} /> : <Editor {...props} />}
  </FieldSet>
}

function Existing(props: Props & { bookingId: string }) {
  const { bookingId, dark, close } = props
  const { t, problem, primary } = usePlanningLabels(dark)
  const write = useBookingWrite(props)
  const [edit, setEdit] = useState(false)
  const booking = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'booking', bookingId], refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const row = await getRecord('Booking', bookingId, {}, signal)
      const task = row.relationAccess?.task?.canOpen && typeof row.values.taskId === 'string'
        ? await getRecord('Task', row.values.taskId, {}, signal) : undefined
      return { row, task }
    },
  })
  const data = booking.data
  const range = data && projectedRange(data.row)
  const canEdit = data && range && typeof data.row.values.name === 'string' &&
    data.row.ruleStates?.name?.visible !== false &&
    (data.row.values.taskId === null || !!data.task) &&
    (data.row.values.performerId === null || data.row.relationAccess?.performer?.canOpen)
  const allocations = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'allocations', bookingId, data?.row.version],
    enabled: edit && !!canEdit, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => editAllocations(bookingId, props.csrfToken, signal),
  })
  const error = booking.error ?? write.error ?? allocations.error
  if (edit && data && range && allocations.isSuccess) {
    return <Editor {...props} existing={{ ...data, rows: allocations.data, range }}
      refresh={() => { setEdit(false); void booking.refetch(); void allocations.refetch(); props.refresh?.() }} />
  }
  return <Modal open onClose={() => { if (!write.isPending) close() }} title={t('release')}>
    <div className="grid w-96 max-w-full gap-3 p-4">
      <h2 className="font-semibold">{t('confirmRelease')}</h2>
      {data && <p>{String(data.row.values.name ?? data.row.id)}</p>}
      {data?.task && <p>{t('releaseTask')}</p>}
      {canEdit && <ButtonControl label={t('changeBooking')} appearance={dialogSecondary(dark)} disabled={write.isPending || allocations.isFetching}
        onClick={() => { setEdit(true); if (allocations.isError) void allocations.refetch() }} />}
      {!!error && <Alert dark={dark} tone="error" title={write.error instanceof RecordRequestError && write.error.status === 403
        ? t('bookingDenied') : problem(error)} />}
      <ButtonControl label={t('release')} appearance={primary} disabled={!data || write.isPending}
        onClick={() => data && write.mutate({ operation: 'release',
          body: { id: data.row.id, version: data.row.version, taskVersion: data.task?.version } })} />
      <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={write.isPending} onClick={close} />
    </div>
  </Modal>
}

type ExistingBooking = { row: RecordRow; task?: RecordRow; rows: Allocation[]; range: Interval }
type Dates = { start: string; end: string }
type Draft = { id: string; quantity: string; dates?: Dates }

function dates(range: Interval, zone: string, shift = 0): Dates {
  const local = (value: Date) => localDateTime(new Date(+value + shift).toISOString(), zone)
  return { start: local(range.start), end: local(range.end) }
}

function parsed(value: Dates, zone: string, original?: Interval): Interval | undefined {
  const start = bookingInstant(value.start, zone, original?.start)
  const end = bookingInstant(value.end, zone, original?.end)
  if (start && end && validRange({ start, end })) return { start, end }
}

function Editor(props: Props & { existing?: ExistingBooking }) {
  const { csrfToken, dark, resources, choices, day, close, existing } = props
  const { t, primary, problem } = usePlanningLabels(dark)
  const labels = useInputLabels()
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const [name, setName] = useState(String(existing?.row.values.name ?? ''))
  const [taskId, setTask] = useState(existing?.task?.id ?? '')
  const [status, setStatus] = useState<TaskStatus>()
  const [performer, setPerformer] = useState(String(existing?.row.values.performerId ?? ''))
  const [date, setDate] = useState<Dates>(() => {
    if (existing) return dates(existing.range, timeZone)
    const start = localDateTime(day.toISOString(), timeZone).slice(0, 10) + ' ' + taskDayStart
    const instant = bookingInstant(start, timeZone)
    return { start, end: instant ? localDateTime(new Date(+instant + 3600000).toISOString(), timeZone) : '' }
  })
  const [drafts, setDrafts] = useState<Draft[]>(() => existing ? existing.rows.map(({ resource, quantity, window }) => ({
    id: resource.id, quantity, dates: window && (+window.start !== +existing.range.start || +window.end !== +existing.range.end)
      ? dates(window, timeZone) : undefined,
  })) : resources.map(row => ({ id: row.id, quantity: '1' })))
  const [overLimit, warn] = useState(false)
  const availableResources = new Map([...(choices ?? []), ...resources, ...(existing?.rows.map(row => row.resource) ?? [])]
    .map(row => [row.id, row]))
  const titles = Object.fromEntries([...availableResources].map(([id, row]) => [id, String(row.values.name ?? id)]))
  const backlog = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'backlog'], enabled: !existing, initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => page.parse(await request('planning/backlog', {
      method: 'POST', csrfToken, body: { limit: 200, cursor: pageParam },
    }, signal)),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const tasks = backlog.data?.pages.flatMap(page => page.items) ?? []
  const task = existing?.task ?? tasks.find(item => item.id === taskId)
  const range = parsed(date, timeZone, existing?.range)
  const rows = drafts.map(draft => {
    const resource = availableResources.get(draft.id)
    if (!resource) return
    const original = existing?.rows.find(item => item.resource.id === draft.id)
    const window = draft.dates && parsed(draft.dates, timeZone, original?.window)
    if (draft.dates && (!window || !range || window.start < range.start || window.end > range.end)) return
    return { resource, quantity: draft.quantity, window }
  })
  const selected: Allocation[] = rows.filter(row => row !== undefined)
  const candidates = range ? selected.filter(row => eligible(row, range)).map(row => row.resource.id) : []
  const invalidPerformer = !!performer && !candidates.includes(performer)
  const body = range && !overLimit && selected.length === rows.length && (!taskId || task)
    ? reservation(name, range, selected, task, performer, existing?.row, status) : undefined
  const available = useMutation({
    ...quiet, mutationFn: (command: NonNullable<typeof body>) => bookingWindows(command, csrfToken),
  })
  const checked = !!body && available.isSuccess && hashKey([available.variables]) === hashKey([body])
  const free = checked && available.data.includes(0)
  const write = useBookingWrite(props)
  const error = write.error ?? available.error ?? backlog.error
  const conflict = write.error instanceof RecordRequestError && write.error.status === 409
  const denied = write.error instanceof RecordRequestError && write.error.status === 403
  const refresh = () => {
    if (existing) {
      props.refresh?.()
      return
    }
    write.reset()
    available.reset()
    props.refresh?.()
    void backlog.refetch()
  }
  const shift = (offset: number) => {
    if (!range) return
    setDate(dates(range, timeZone, offset))
    setDrafts(drafts.map((draft, index) => {
      const window = rows[index]?.window
      return window ? { ...draft, dates: dates(window, timeZone, offset) } : draft
    }))
    available.reset()
  }
  function update(id: string, patch: Partial<Draft>) {
    setDrafts(drafts.map(row => row.id === id ? { ...row, ...patch } : row))
  }
  const interval = (value: Dates, change: (next: Dates) => void, valid: boolean, resource?: string) =>
    (['start', 'end'] as const).map(key => <CrmField label={t(key) + (resource ? ' · ' + resource : '')} key={key}
      dark={dark} fieldType="datetime" required widthUnits="full" issue={!valid && key === 'end' ? t(resource ? 'windowError' : 'range') : undefined}>
      {control => <CalendarControl {...control} kind="datetime" t={labels.t} locale={labels.locale}
        value={value[key]} onValueChange={text => change({ ...value, [key]: text })} />}
    </CrmField>)
  const title = t(existing ? 'changeBooking' : 'booking')
  return <Modal open title={title} onClose={() => { if (!write.isPending) close() }}>
    <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-4" inert={write.isPending}>
      <h2 className="font-semibold">{title} · {timeZone}</h2>
      {!existing && !!tasks.length && <CrmField label={t('backlog')} fieldType="enum" dark={dark} widthUnits="full">
        {control => <SelectControl {...control} items={['', ...tasks.map(item => item.id)]} value={taskId} emptyLabel={t('all')}
          itemLabels={Object.fromEntries([['', t('all')], ...tasks.map(item => [item.id, String(item.values.name ?? item.id)])])}
          onValueChange={key => {
            setTask(key ?? '')
            setPerformer('')
            setStatus(undefined)
          }} />}
      </CrmField>}
      {backlog.hasNextPage && <ButtonControl label={t('loadTasks')} appearance={dialogSecondary(dark)} disabled={backlog.isFetching}
        onClick={() => void backlog.fetchNextPage()} />}
      {existing?.task && <p>{String(existing.task.values.name ?? existing.task.id)}</p>}
      <CrmField label={t('bookingName')} dark={dark} fieldType="short_text" widthUnits="full" required
        description={task ? t('titleNotice') : undefined}>
        {control => <InputControl {...control} value={name} onValueChange={setName} />}
      </CrmField>
      <div className="grid gap-2 sm:grid-cols-2">{interval(date, setDate, !!range)}</div>
      <CrmField label={t('resources')} fieldType="multi_enum" dark={dark} widthUnits="full"
        required issue={overLimit ? t('limit') : !drafts.length ? t('choose') : undefined}>
        {control => <MultiChoiceControl {...control} items={[...availableResources.keys()]} emptyLabel={t('none')}
          itemLabels={titles} removeLabel={t('remove')} value={drafts.map(row => row.id)} onValueChange={ids => {
            warn(ids.length > 100)
            if (ids.length <= 100) setDrafts(ids.map(id => drafts.find(draft => draft.id === id) ?? { id, quantity: '1' }))
          }} />}
      </CrmField>
      {drafts.map((draft, index) => {
        const { id, quantity, dates } = draft
        return <fieldset key={id} className="grid min-w-0 items-center gap-2 rounded-md border border-divider p-2 sm:grid-cols-2">
          <legend className="max-w-full truncate px-1 text-sm font-semibold">{titles[id] ?? t('missingResource')}</legend>
          <CrmField label={t('quantity') + (drafts.length > 1 ? ' · ' + titles[id] : '')} dark={dark} fieldType="integer"
            widthUnits="full" issue={validQuantity(quantity) ? undefined : t('quantityRange')}>
            {control => <InputControl {...control} inputMode="numeric" value={quantity} onValueChange={value => update(id, { quantity: value })} />}
          </CrmField>
          <CrmField label={t('customWindow')} dark={dark} fieldType="boolean" widthUnits="full" hideLabel>
            {control => <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={!!dates}
              onCheckedChange={enabled => update(id, { dates: enabled ? date : undefined })} />}
          </CrmField>
          {dates && interval(dates, dates => update(id, { dates }), !!rows[index], titles[id])}
        </fieldset>
      })}
      {!!task && <div className="grid gap-2 sm:grid-cols-2">
        <CrmField label={t('performer')} fieldType="enum" dark={dark} widthUnits="full"
          issue={invalidPerformer ? t('performerError') : undefined}>
          {control => <SelectControl {...control} items={['', ...candidates]} value={performer} emptyLabel={t('none')}
            itemLabels={{ ...titles, '': t('noPerformer') }} onValueChange={id => setPerformer(id ?? '')} />}
        </CrmField>
        <CrmField label={t('taskStatus')} fieldType="enum" dark={dark} widthUnits="full">
          {control => <SelectControl {...control} items={['', 'open', 'in_progress']} value={status ?? ''} emptyLabel={t('unchanged')}
            itemLabels={{ '': t('unchanged'), open: t('open'), in_progress: t('inProgress') }}
            onValueChange={id => setStatus(id === 'open' || id === 'in_progress' ? id : undefined)} />}
        </CrmField>
      </div>}
      {!!error && <Alert dark={dark} tone="error" title={conflict ? t('conflict') : denied ? t('bookingDenied') : problem(error)} />}
      {conflict && <ButtonControl label={t('refresh')} appearance={dialogSecondary(dark)} onClick={refresh} />}
      {existing && <p className="text-sm text-muted">{t('changeCheck')}</p>}
      {checked && <Alert dark={dark} tone={free ? 'success' : 'warning'} title={t(free ? 'available' : 'noSlot')} />}
      {checked && !free && range && !!available.data.length && <div className="grid gap-2">
        <p>{t('alternatives')}</p>
        <div className="flex flex-wrap gap-2">
          {available.data.map(offset => <ButtonControl key={offset} appearance={dialogSecondary(dark)}
            label={new Intl.DateTimeFormat(labels.locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(+range.start + offset)}
            onClick={() => shift(offset)} />)}
        </div>
      </div>}
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-divider bg-surface py-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        {!existing && <ButtonControl label={t('check')} appearance={dialogSecondary(dark)} disabled={!body || available.isPending}
          onClick={() => body && available.mutate(body)} />}
        <ButtonControl label={t(existing ? 'saveChanges' : 'reserve')} appearance={primary}
          disabled={!body?.name || (!existing && !free) || conflict}
          onClick={() => body && write.mutate({ operation: existing ? 'change' : 'create', body })} />
      </div>
    </div>
  </Modal>
}
