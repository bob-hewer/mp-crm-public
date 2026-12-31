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
  bookingInstant, bookingWindows, editAllocations, eligible, isClosedTask, projectedRange, reservation, validQuantity, validRange,
  type Allocation, type TaskStatus,
} from './booking-model'
import { Slots, TimeWindow } from './BookingDetails'
import { canReadBookingBacklog, useBookingBacklog } from './BookingBacklog'
import type { Interval } from './calendar-model'
import { localDateTime } from './field-display'
import { PreferencesContext } from './preferences'
import { useInputLabels } from './input-labels'
import { bookingBoard, useBoardResources } from './useBoardResources'
import { usePlanningLabels } from './planning-labels'
import { resourceName, sectionIdOf, useResourceSections } from './useResourceSections'
import { taskPlan, type TaskChange } from './task-model'
import { catalogQuery, quiet, useSubject } from './runtime'

export type BookingNotice = 'releaseDone' | 'saved' | 'backlogSaved'
type BookingWrite = { operation: 'create' | 'change' | 'release'; body: object } | { operation: 'backlog'; body: TaskChange }

type Props = {
  dark: boolean
  csrfToken: string
  day: Date
  proposed?: Interval
  resources: RecordRow[]
  choices?: RecordRow[]
  sections?: ReadonlyMap<string, RecordRow>
  task?: RecordRow
  moreResources?: { busy: boolean; load: () => void }
  missingResources?: boolean
  skippedWip?: boolean
  refresh?: () => void
  bookingId?: string
  close: () => void
  done: (status: BookingNotice) => void
}
// Explicit retries of the same command reuse its key even after a lost response.
function useBookingWrite({ csrfToken, done }: Props) {
  const prior = useRef<{ key: string; fingerprint: string }>(undefined)
  return useMutation({
    mutationFn: async ({ operation, body }: BookingWrite) => {
      const fingerprint = hashKey([operation, body])
      if (prior.current?.fingerprint !== fingerprint) prior.current = { fingerprint, key: crypto.randomUUID() }
      if (operation === 'backlog') {
        await taskPlan([body], csrfToken, prior.current.key)
        return operation
      }
      const result = await request('planning/reservations/' + operation, {
        method: 'POST', csrfToken, body, idempotencyKey: prior.current.key,
      })
      if (operation !== 'release') recordRow.parse(result)
      return operation
    },
    onSuccess: operation => done(operation === 'release' ? 'releaseDone' : operation === 'backlog' ? 'backlogSaved' : 'saved'),
  })
}

export function BookingDialog(props: Props) {
  return <FieldSet usage="admin" layout="tile">
    {props.bookingId ? <Existing {...props} bookingId={props.bookingId} /> : <Editor {...props} />}
  </FieldSet>
}

async function bookingSnapshot(bookingId: string, signal?: AbortSignal) {
  const row = await getRecord('Booking', bookingId, {}, signal)
  const task = row.ruleStates?.task?.visible !== false && row.relationAccess?.task?.canOpen && typeof row.values.taskId === 'string'
    ? await getRecord('Task', row.values.taskId, {}, signal) : undefined
  return { row, task }
}

function Existing(props: Props & { bookingId: string }) {
  const { bookingId, dark, close } = props
  const { t, problem, primary } = usePlanningLabels(dark)
  const write = useBookingWrite(props)
  const [confirm, setConfirm] = useState(false)
  const booking = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'booking', bookingId], refetchOnWindowFocus: false,
    queryFn: ({ signal }) => bookingSnapshot(bookingId, signal),
  })
  const mismatch = props.task && booking.data && (booking.data.task?.id !== props.task.id || booking.data.row.ruleStates?.task?.visible === false)
  const data = mismatch ? undefined : booking.data
  const performer = data?.row.relationAccess?.performer?.canOpen && data.row.ruleStates?.performer?.visible !== false &&
    [...props.resources, ...props.choices ?? []].find(row => row.id === data.row.values.performerId)
  const range = data && projectedRange(data.row)
  const closed = isClosedTask(data?.task)
  const board = useBoardResources(bookingBoard(data?.task), props.csrfToken)
  const canRelease = data && data.row.bookingActions?.includes('delete') && (data.row.values.taskId === null || !!data.task)
  const canEdit = data && data.row.bookingActions?.includes('update') && range && !closed && typeof data.row.values.name === 'string' &&
    data.row.ruleStates?.name?.visible !== false &&
    (data.row.values.taskId === null || !!data.task && board.ids.size > 0) &&
    (data.row.values.performerId === null || data.row.relationAccess?.performer?.canOpen)
  // Keep the edited snapshot pinned even when a newer detail is cached.
  const edit = useMutation({
    mutationFn: async (snapshot: Omit<ExistingBooking, 'rows'>) => ({
      ...snapshot, rows: await editAllocations(bookingId, props.csrfToken),
    }),
  })
  const error = booking.error ?? write.error ?? edit.error
  if (edit.data) return <Editor {...props} existing={edit.data} />
  return <Modal open onClose={() => { if (!write.isPending) close() }} title={t(confirm ? 'release' : 'bookingDetails')}>
    <div className="grid w-96 max-w-full gap-3 p-4">
      <h2 className="font-semibold">{t(confirm ? 'confirmRelease' : 'bookingDetails')}</h2>
      {mismatch && <Alert dark={dark} tone="warning" title={t('missing')} />}
      {data && <>
        {data.row.ruleStates?.name?.visible !== false && <p>{String(data.row.values.name ?? t('Booking'))}</p>}
        <TimeWindow row={data.row} />
        {data.task && data.task.ruleStates?.name?.visible !== false && <p>{String(data.task.values.name ?? t('task'))}</p>}
        {!confirm && <Slots booking={data.row} csrfToken={props.csrfToken} dark={dark} />}
      </>}
      {performer && <p>{t('performer')} · {resourceName(performer, props.sections)}</p>}
      {confirm && data?.task && <p>{t(closed ? 'releaseClosedTask' : 'releaseTask')}</p>}
      {!confirm && canEdit && <ButtonControl label={t('changeBooking')} appearance={dialogSecondary(dark)} disabled={write.isPending || edit.isPending}
        onClick={() => edit.mutate({ ...data, range })} />}
      {!!error && <Alert dark={dark} tone="error" title={write.error instanceof RecordRequestError && write.error.status === 403
        ? t('bookingDenied') : problem(error)} />}
      {canRelease && <ButtonControl label={t('release')} appearance={confirm ? primary : dialogSecondary(dark)}
        disabled={write.isPending || booking.isFetching || edit.isPending}
        onClick={() => confirm ? write.mutate({ operation: 'release',
          body: { id: data.row.id, version: data.row.version, taskVersion: data.task?.version } }) : setConfirm(true)} />}
      <ButtonControl label={t(confirm ? 'cancel' : 'close')} appearance={dialogSecondary(dark)} disabled={write.isPending}
        onClick={() => { if (confirm) { setConfirm(false); write.reset() } else close() }} />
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

function useBacklog(chooseTask: boolean, csrfToken: string, locale: string) {
  const [source, setSource] = useState('')
  const catalog = useQuery({ ...catalogQuery(useSubject(), locale), enabled: chooseTask, refetchOnMount: false })
  const enabled = chooseTask && catalog.isSuccess && canReadBookingBacklog(catalog.data.items)
  const items = enabled ? catalog.data.items.filter(item => item.actions.includes('read')) : []
  const objects = items.filter(item => item.bookingEnabled)
  const lists = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'lists'], enabled: items.some(item => item.object === 'TaskList'),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      try {
        return page.parse(await request('records/TaskList/query', {
          method: 'POST', csrfToken, body: { limit: 200, cursor: pageParam, fields: ['name'], includeAvatar: false,
            filter: { field: 'bookingEnabled', op: 'eq', value: true } },
        }, signal))
      } catch (error) {
        // A readable list may still have restricted source settings.
        if (error instanceof RecordRequestError && [400, 403].includes(error.status)) return { items: [], nextCursor: undefined }
        throw error
      }
    },
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const backlog = useBookingBacklog(csrfToken, enabled, source)
  return { source, setSource, objects, lists, backlog, error: chooseTask && (catalog.error ?? lists.error ?? backlog.error) }
}

function calendarIssue(error: unknown) {
  if (!(error instanceof RecordRequestError)) return
  if (error.code === 'booking_busy') return 'busyResources'
  if (error.code === 'booking_outside_hours') return 'outsideHours'
}

function Editor(props: Props & { existing?: ExistingBooking }) {
  const { csrfToken, dark, resources, choices, day, close, existing } = props
  const { t, primary, problem } = usePlanningLabels(dark)
  const labels = useInputLabels()
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const [name, setName] = useState(String(existing?.row.values.name ?? ''))
  const [picked, setTask] = useState<RecordRow>()
  const taskId = picked?.id ?? ''
  const [status, setStatus] = useState<TaskStatus>()
  const [chosenRole, setPerformer] = useState<string | undefined>(String(existing?.row.values.performerId ?? ''))
  const [edited, setDate] = useState<Dates>()
  const [defaultDate] = useState<Dates>(() => {
    const start = localDateTime(day.toISOString(), timeZone).slice(0, 10) + ' ' + taskDayStart
    const instant = bookingInstant(start, timeZone)
    return { start, end: instant ? localDateTime(new Date(+instant + 3600000).toISOString(), timeZone) : '' }
  })
  const [selection, setDrafts] = useState<Draft[]>(() => existing ? existing.rows.map(({ resource, quantity, window }) => ({
    id: resource.id, quantity, dates: window && (+window.start !== +existing.range.start || +window.end !== +existing.range.end)
      ? dates(window, timeZone) : undefined,
  })) : resources.map(row => ({ id: row.id, quantity: '1' })))
  const [overLimit, warn] = useState(false)
  const chooseTask = !existing && !props.task
  const { source, setSource, objects, lists, backlog, error: backlogError } = useBacklog(chooseTask, csrfToken, labels.locale)
  const sources = Object.fromEntries([
    ...objects.map(item => [item.object, item.pluralLabel || item.label || item.object]),
    ...(lists.data?.pages.flatMap(page => page.items.filter(row => row.ruleStates?.name?.visible !== false &&
      typeof row.values.name === 'string').map(row => ['list:' + row.id, t('sourceList') + ' · ' + row.values.name])) ?? []),
  ])
  const tasks = chooseTask && backlog.isEnabled && backlog.isSuccess ? backlog.data.pages.flatMap(page => page.items) : []
  // Polling the queue must not silently accept a newer task version or
  // replace a time entered by the user.
  const task = existing?.task ?? props.task ?? (tasks.some(item => item.id === taskId) ? picked : undefined)
  const planned = existing?.range ?? props.proposed ?? (task && projectedRange(task))
  const date = edited ?? (planned ? dates(planned, timeZone) : defaultDate)
  const board = useBoardResources(bookingBoard(task), csrfToken)
  // A calendar selection is only a starting point. Never drop an existing
  // allocation silently if the board changed after the original booking.
  const incompatible = !!task && existing?.rows.some(row => !board.ids.has(row.resource.id))
  const drafts: Draft[] = board.automatic
    ? [...board.ids].map(id => ({ id, quantity: selection.find(item => item.id === id)?.quantity ?? '1' }))
    : selection.filter(item => !task || board.ids.has(item.id))
  const availableResources = new Map([...(choices ?? []), ...resources, ...(existing?.rows.map(row => row.resource) ?? [])]
    .filter(row => !row.bookingRestricted && (!task || board.ids.has(row.id))).map(row => [row.id, row]))
  const extraSections = useResourceSections(csrfToken, !props.sections && !!existing?.rows.some(row => sectionIdOf(row.resource)))
  const titles = Object.fromEntries([...availableResources].map(([id, row]) => [id, resourceName(row, props.sections ?? extraSections.data)]))
  const range = parsed(date, timeZone, planned)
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
  // An empty string is an explicit opt-out. While linked, infer only a
  // unique full-time role and ask the user to disambiguate the rest.
  const sync = chosenRole !== ''
  const performer = !sync ? '' : chosenRole && candidates.includes(chosenRole) ? chosenRole :
    candidates.length === 1 ? candidates[0] : ''
  const invalidPerformer = sync && !performer
  const body = range && !invalidPerformer && !overLimit && !incompatible && !board.incomplete && selected.length === rows.length && (!taskId || task)
    ? reservation(name, range, selected, task, performer, existing?.row, status) : undefined
  const available = useMutation({
    ...quiet, mutationFn: (command: NonNullable<typeof body>) => bookingWindows(command, csrfToken),
  })
  const checked = !!body && available.isSuccess && hashKey([available.variables]) === hashKey([body])
  const free = checked && available.data.includes(0)
  const write = useBookingWrite(props)
  const comparison = useMutation({
    mutationFn: (id: string) => bookingSnapshot(id),
  })
  const issue = calendarIssue(write.error)
  const stale = available.error instanceof RecordRequestError && available.error.code === 'record_version_conflict'
  const error = comparison.error ?? available.error ?? write.error ?? board.error ?? backlogError
  // A concurrent claim of Booking.task is a field error on the new booking.
  const conflict = stale || !issue && write.error instanceof RecordRequestError && (write.error.status === 409 ||
    write.error.issues.some(issue => issue.object === 'Booking' && issue.field === 'task' && issue.code === 'relation_occupied'))
  const denied = write.error instanceof RecordRequestError && write.error.status === 403
  const requested = task && projectedRange(task)
  const keep = !existing && task && range && body && (conflict || checked && !free) && (() => {
    if (requested && +range.start === +requested.start && +range.end === +requested.end) {
      close()
      return
    }
    write.mutate({ operation: 'backlog', body: {
      id: task.id, version: task.version, bookingBacklog: true,
      values: { start: body.start, end: body.end, duration: (+range.end - +range.start) / 1000 },
    } })
  })
  const refresh = () => {
    if (existing) {
      comparison.mutate(existing.row.id)
      return
    }
    write.reset()
    available.reset()
    props.refresh?.()
    if (chooseTask && backlog.isEnabled) void backlog.refetch().then(result => {
      if (result.isSuccess) setTask(previous => previous === picked
        ? result.data.pages.flatMap(page => page.items).find(item => item.id === taskId) ?? previous : previous)
    })
  }
  const shift = (offset: number) => {
    if (!range) return
    write.reset()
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
  // A preselected task adds keyboard help to the first input. Leave it
  // closed until Tab enters the field so Escape can dismiss the dialog.
  return <Modal open title={title} initialFocus={props.task ? 'dialog' : 'first'} onClose={() => { if (!write.isPending) close() }}>
    <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-4" inert={write.isPending}>
      <h2 className="font-semibold">{title} · {timeZone}</h2>
      {chooseTask && (source || Object.keys(sources).length > 0) && <CrmField label={t('source')} fieldType="enum" dark={dark} widthUnits="full">
        {control => <SelectControl {...control} items={['', ...Object.keys(sources)]} value={source} emptyLabel={t('sourceAll')}
          itemLabels={{ ...sources, '': t('sourceAll') }} onValueChange={key => {
            setSource(key ?? '')
            setTask(undefined)
            setPerformer('')
            setStatus(undefined)
          }} />}
      </CrmField>}
      {chooseTask && lists.hasNextPage && <ButtonControl label={t('loadLists')} appearance={dialogSecondary(dark)} disabled={lists.isFetching}
        onClick={() => void lists.fetchNextPage()} />}
      {!existing && !!tasks.length && <CrmField label={t('backlog')} fieldType="enum" dark={dark} widthUnits="full">
        {control => <SelectControl {...control} items={['', ...tasks.map(item => item.id)]} value={taskId} emptyLabel={t('all')}
          itemLabels={Object.fromEntries([['', t('all')], ...tasks.map(item => [item.id,
            item.ruleStates?.name?.visible === false ? t('task') : String(item.values.name ?? item.id)])])}
          onValueChange={key => {
            setTask(tasks.find(item => item.id === key))
            setPerformer('')
            setStatus(undefined)
          }} />}
      </CrmField>}
      {chooseTask && backlog.isEnabled && backlog.hasNextPage && <ButtonControl label={t('loadTasks')} appearance={dialogSecondary(dark)} disabled={backlog.isFetching}
        onClick={() => void backlog.fetchNextPage()} />}
      {!chooseTask && task && <p>{task.ruleStates?.name?.visible === false ? t('task') : String(task.values.name ?? t('task'))}</p>}
      <CrmField label={t('bookingName')} dark={dark} fieldType="short_text" widthUnits="full" required
        description={task ? t('titleNotice') : undefined}>
        {control => <InputControl {...control} value={name} onValueChange={setName} />}
      </CrmField>
      <div className="grid gap-2 sm:grid-cols-2">{interval(date, setDate, !!range)}</div>
      <CrmField label={t('resources')} fieldType="multi_enum" dark={dark} widthUnits="full"
        disabled={board.loading || board.automatic} required issue={overLimit ? t('limit') : !drafts.length ? t('choose') : undefined}>
        {control => <MultiChoiceControl {...control} items={[...availableResources.keys()]} emptyLabel={t('none')}
          itemLabels={titles} removeLabel={t('remove')} value={drafts.map(row => row.id)} onValueChange={ids => {
            warn(ids.length > 100)
            if (ids.length <= 100) setDrafts(ids.map(id => drafts.find(draft => draft.id === id) ?? { id, quantity: '1' }))
          }} />}
      </CrmField>
      {(props.missingResources || !board.loading && (board.incomplete || incompatible)) && <Alert tone="warning" title={t('missingResource')} dark={dark} />}
      {props.skippedWip && <p className="text-sm text-muted">{t('skippedWip')}</p>}
      {props.moreResources && <ButtonControl label={t('loadResources')} appearance={dialogSecondary(dark)}
        disabled={props.moreResources.busy} onClick={props.moreResources.load} />}
      {drafts.map((draft, index) => {
        const { id, quantity, dates } = draft
        return <fieldset key={id} className="grid min-w-0 items-center gap-2 rounded-md border border-divider p-2 sm:grid-cols-2">
          <legend className="max-w-full truncate px-1 text-sm font-semibold">{titles[id] ?? t('missingResource')}</legend>
          <CrmField label={t('quantity') + (drafts.length > 1 ? ' · ' + titles[id] : '')} dark={dark} fieldType="integer"
            widthUnits="full" issue={validQuantity(quantity) ? undefined : t('quantityRange')}>
            {control => <InputControl {...control} inputMode="numeric" value={quantity} onValueChange={value => update(id, { quantity: value })} />}
          </CrmField>
          <CrmField label={t('customWindow')} dark={dark} fieldType="boolean" widthUnits="full" hideLabel disabled={board.automatic}>
            {control => <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={!!dates}
              onCheckedChange={enabled => update(id, { dates: enabled ? date : undefined })} />}
          </CrmField>
          {dates && interval(dates, dates => update(id, { dates }), !!rows[index], titles[id])}
        </fieldset>
      })}
      {!!task && <div className="grid gap-2 sm:grid-cols-2">
        <CrmField label={t('syncAssignee')} fieldType="boolean" dark={dark} widthUnits="full" hideLabel>
          {control => <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={sync}
            onCheckedChange={enabled => setPerformer(enabled ? undefined : '')} />}
        </CrmField>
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
      {!!error && <Alert dark={dark} tone="error" title={issue && error === write.error ? t(issue) : conflict && !comparison.error ? t('conflict') : denied ? t('bookingDenied') : problem(error)} />}
      {conflict && <ButtonControl label={t('refresh')} appearance={dialogSecondary(dark)} disabled={comparison.isPending} onClick={refresh} />}
      {comparison.data && <section className="grid gap-1 rounded-md border border-divider p-2">
        <h3 className="font-semibold">{t('currentBooking')}</h3>
        {comparison.data.row.ruleStates?.name?.visible !== false && <p>{String(comparison.data.row.values.name ?? t('Booking'))}</p>}
        <TimeWindow row={comparison.data.row} />
        {comparison.data.task && <div className="grid gap-1">
          <p>{t('task')} · {comparison.data.task.ruleStates?.name?.visible !== false && String(comparison.data.task.values.name ?? '')}
            {' · '}{t('version')} {existing?.task?.id === comparison.data.task.id &&
              existing.task.version !== comparison.data.task.version && existing.task.version + ' → '}{comparison.data.task.version}</p>
          <TimeWindow row={comparison.data.task} />
        </div>}
        <Slots booking={comparison.data.row} csrfToken={csrfToken} dark={dark} compare={selected} />
      </section>}
      {existing && <p className="text-sm text-muted">{t('changeCheck')}</p>}
      {checked && !conflict && (!issue || free) && <Alert dark={dark} tone={free ? 'success' : 'warning'} title={t(free ? 'available' : 'noSlot')} />}
      {checked && !conflict && !free && range && !!available.data.length && <div role="group" aria-label={t('alternatives')} className="grid gap-2">
        <p>{t('alternatives')}</p>
        <div className="flex flex-wrap gap-2">
          {available.data.map(offset => <ButtonControl key={offset} appearance={dialogSecondary(dark)}
            label={new Intl.DateTimeFormat(labels.locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(+range.start + offset)}
            onClick={() => shift(offset)} />)}
        </div>
      </div>}
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-divider bg-surface py-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        {keep && <ButtonControl label={t('keepInBacklog')} appearance={dialogSecondary(dark)} onClick={keep} />}
        <ButtonControl label={t('check')} appearance={dialogSecondary(dark)} disabled={!body || available.isPending || conflict}
          onClick={() => body && available.mutate(body)} />
        <ButtonControl label={t(existing ? 'saveChanges' : 'reserve')} appearance={primary}
          disabled={!body?.name || (!existing && !free) || conflict}
          onClick={() => body && write.mutate({ operation: existing ? 'change' : 'create', body }, {
            onError: error => { if (calendarIssue(error)) available.mutate(body) },
          })} />
      </div>
    </div>
  </Modal>
}
