import type { PluginInput } from '@fullcalendar/react'
import { useInfiniteQuery, useMutation, useQueries, useQueryClient } from '@tanstack/react-query'
import { useContext, useRef, useState, useTransition, type ReactNode } from 'react'
import { z } from 'zod'
import { useFieldDisplay } from './field-display'
import { displayProjection, displayValues } from './display-path'
import { displayKeys, listFields, type CatalogItem, type RelationTable } from './schema'
import { PreferencesContext } from './preferences'
import { recordRow, RecordRequestError, request, type RecordRow, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { standard } from '../ui/calendar/calendar-layouts'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellCalendar, timeSlots, type CalendarSetup } from '../ui/shell/ShellCalendar'
import { CalendarBacklog, CalendarMenu, droppedOnPanel } from './CalendarBacklog'
import { TaskReservation } from './TaskResources'
import { refreshTaskViews, useTaskCommandKey } from './task-model'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { CalendarRange } from '../ui/shell/shell-records'
import {
  backlogStreams, loadBacklog, type Interval, calendarClick, calendarMove, calendarPreset, calendarSourceKey, workspaceSources, calendarStreams, calendarTerms, configuredSource, defaultMapping, initialDisplay, loadCalendar,
  loadCalendarStreams, planningObjects, taskCalendarSource, workspaceEntries, type Source, type EventPage, type CalendarSource, type GlobalCalendar,
} from './calendar-model'
import { CalendarAlert, useCalendarPages } from './CalendarFeedback'
import { CalendarSettings } from './CalendarSettings'
import { canReadBookingBacklog, useBookingBacklog } from './BookingBacklog'
import { bookingAccess, useBookingAccess } from './useBookingAccess'
import { Planning } from './Planning'
import { useCalendarPosition, usePlanningLabels } from './planning-labels'
import { usePresentationUpdates } from './presentation'
import { quiet, capabilities, type Screen } from './runtime'
import type { Criteria } from './board-model'
import type { ViewSettings, WorkspacePreferences } from './record-view-settings'
import { useWorkspaceState } from './workspace-state'

type Props = Screen & {
  open: (id: string) => void
  createAt?: (values: RecordValues) => void
  calendarKey?: string
  taskScope?: string
  taskList?: { label: string; color?: string }
  criteria?: Criteria
  membersOf?: Source['membersOf']
  order?: RelationTable['sort']
  preferences?: WorkspacePreferences
  settingsOpen?: boolean
  viewFilter?: ReactNode
  onCloseSettings?: () => void
  options?: ViewSettings
  updateSettings?: (patch: ViewSettings) => void
  resources?: string[]
  pickResources?: (ids: string[]) => void
}

// FullCalendar's snapDuration subdivides the five-minute slots and also
// affects moves and selections. Quantize only an edge change, before the
// library draws its preview and commits the same mutation on release.
const timedResize: PluginInput = {
  name: 'workspace-calendar',
  deps: [standard.plugin],
  eventDefMutationAppliers: [(event, change) => {
    const { resizeStepMs, durationMs } = event.extendedProps
    if (event.allDay || change.datesDelta || typeof resizeStepMs !== 'number' || typeof durationMs !== 'number') return
    const start = !!change.startDelta
    const delta = change.startDelta ?? change.endDelta
    if (!delta || delta.days || delta.months || delta.years) return
    const instant = start ? 'instantStartDeltaMs' : 'instantEndDeltaMs'
    const distance = change[instant] ?? delta.milliseconds
    const steps = Math.round(Math.abs(distance) / resizeStepMs)
    // Never let rounding collapse the interval. The opposite edge is fixed,
    // even when the original interval was shorter than a single step.
    const shrinking = start ? distance > 0 : distance < 0
    const limit = Math.ceil(durationMs / resizeStepMs) - 1
    const snapped = Math.sign(distance) * (shrinking ? Math.min(steps, limit) : steps) * resizeStepMs
    delta.milliseconds = snapped
    if (change[instant] !== undefined) change[instant] = snapped
  }],
}

function useCalendarSetup(display = initialDisplay, create?: (range: CalendarRange) => void): CalendarSetup {
  const { calendarTiming: [step, minutes], timeZone } = useContext(PreferencesContext)
  const { period, startHour, endHour } = display
  const initialView = { month: 'dayGridMonth', week: 'timeGridWeek', day: 'timeGridDay',
    schedule: 'listMonth', year: 'multiMonthYear' }[period]
  const time = (hour: number) => String(hour).padStart(2, '0') + ':00:00'
  return { ...standard, plugin: timedResize, initialView, allDayHeight: display.allDayHeight, options: { ...standard.options, editable: false,
    ...create && {
      selectable: true, selectMinDistance: 3,
      select: ({ view, start, end, allDay }) => {
        view.calendar.unselect()
        create({ date: start, end, allDay })
      },
      dateClick: ({ date, allDay }) => create(calendarClick(date, allDay, minutes, timeZone)),
    },
    eventDataTransform: event => event.start instanceof Date && event.end instanceof Date && event.durationEditable
      ? { ...event, extendedProps: { ...event.extendedProps, resizeStepMs: step * 60000, durationMs: +event.end - +event.start } }
      : event,
    views: { ...standard.options.views, timeGrid: { ...timeSlots, slotMinTime: time(startHour), slotMaxTime: time(endHour) } } } }
}

type StreamPage = Awaited<ReturnType<typeof loadCalendarStreams>>
type PageRequest = { streams: StreamPage['next']; previous?: StreamPage['scope'] }

// A global event's UI key includes its source. Permissions and commands
// must use the original object, UUID and version from that source.
function useCalendarMoves(sources: Source[], schemas: Screen['schema'][], pages: EventPage[], timeZone: string,
  csrfToken: string, refresh: () => Promise<unknown>, backlog: EventPage[],
  changeDay: (source: Source, id: string, version: number, range: CalendarRange, revert?: () => void) => void) {
  const sourcesByObject = new Map(sources.map(source => [source.object, source]))
  const writable = new Set(sources.filter(source => {
    const fields = schemas.find(schema => schema.object === source.object)?.fields
    return [source.startField, source.endField, source.durationField].every(key => !key || fields?.[key]?.update)
  }))
  const seen = new Set<string>()
  const batches = [...pages, ...backlog].flatMap(({ items, scope }) => {
    const groups = new Map<string, [string, number][]>()
    for (const { source, row } of items) {
      const { object } = sources[source]
      const key = object + ':' + row.id
      if (!writable.has(sources[source]) || seen.has(key)) continue
      seen.add(key)
      const group = groups.get(object) ?? []
      group.push([row.id, row.version])
      groups.set(object, group)
    }
    return Array.from(groups, ([object, versions]) => ({
      object, versions, revision: sourcesByObject.get(object)?.revision ?? scope?.revision, acl: scope?.acl,
    }))
  })
  const rights = useQueries({ queries: batches.map(({ object, versions, revision, acl }) => ({
    ...quiet, queryKey: ['crm', 'calendar-actions', object, revision, versions, acl],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const ids = versions.map(([id]) => id)
      const grants = capabilities.parse(await request('records/' + object + '/capabilities',
        { method: 'POST', csrfToken, body: { ids } }, signal))
      if (grants.revision !== revision) throw new RecordRequestError(409)
      return grants.items.filter(item => item.actions.includes('update')).map(item => [object + ':' + item.id, item.version] as const)
    },
  })) })
  const allowed = new Map(rights.flatMap(page => page.isError ? [] : page.data ?? []))
  const move = useMutation({
    ...quiet,
    mutationFn: async ({ body, idempotencyKey }: { body: object; idempotencyKey: string; revert?: () => void }) =>
      recordRow.parse(await request('presentation/calendar/move', { method: 'POST', body, csrfToken, idempotencyKey })),
    onError: (_, { revert }) => revert?.(),
    onSettled: async () => { await refresh() },
  })
  const display = useFieldDisplay()
  const records = workspaceEntries(sources, pages, timeZone, (source, row, key) => {
    const field = schemas.find(schema => schema.object === source.object)?.fields[key]
    return field ? display(field, displayValues(row, key, field), key) : ''
  }).map(entry => {
    const editable = !move.isPending && entry.fieldsEditable && writable.has(entry.source) && allowed.get(entry.object + ':' + entry.recordId) === entry.version
    return { ...entry, editable, durationEditable: editable && !entry.point }
  })
  function reschedule(id: string, range: CalendarRange, _resource?: string, revert?: () => void) {
    const previous = records.find(item => item.id === id)
    if (!previous?.editable || range.end <= range.date) return revert?.()
    if (range.allDay !== previous.allDay) {
      if (!previous.canChangeDay) return revert?.()
      return changeDay(previous.source, previous.recordId, previous.version, range, revert)
    }
    if (+range.date === +previous.date && +range.end === +previous.end) return revert?.()
    const source = previous.source
    const body = calendarMove(source, { ...previous, id: previous.recordId }, range, timeZone)
    move.mutate({ body, idempotencyKey: crypto.randomUUID(), revert })
  }
  const [retrying, startRetry] = useTransition()
  function retry() {
    move.reset()
    startRetry(async () => {
      await Promise.all([refresh(), ...rights.filter(grant => grant.isError).map(grant => grant.refetch())])
    })
  }
  const queue = backlog.flatMap(page => page.items).map(item => {
    const source = sources[item.source]
    const { row } = item
    const editable = writable.has(source) && (!source.allDayField ||
      schemas.find(schema => schema.object === source.object)?.fields[source.allDayField]?.update === true) &&
      allowed.get(source.object + ':' + row.id) === row.version &&
      [source.startField, source.endField, source.durationField, source.allDayField].every(key =>
        !key || row.ruleStates?.[key]?.visible !== false && row.ruleStates?.[key]?.editable !== false)
    return { ...item, editable }
  })
  return { records, queue, reschedule, retry, retrying, error: rights.find(item => item.error)?.error ?? move.error }
}

function useArrangement({ dark, csrfToken, sources, schemas, pages, calendarKey, canPlan = false, bookingColor,
  open, settings, range, today, refresh, action, sidebarSources = sources, allowBacklog = true }: {
  dark: boolean; csrfToken: string; sources: Source[]; schemas: Screen['schema'][]; pages: EventPage[]
  calendarKey: string; canPlan?: boolean; bookingColor?: string; open: (object: string, id: string) => void
  settings?: () => void; range?: Interval; today: Date; refresh: () => Promise<unknown>
  action: 'arrangeCalendar' | 'arrangeTasks'
  sidebarSources?: Source[]
  allowBacklog?: boolean
}) {
  const { t, input } = usePlanningLabels(dark)
  const { timeZone, calendarTiming: [, minutes] } = useContext(PreferencesContext)
  const client = useQueryClient()
  const streams = allowBacklog ? backlogStreams(sources, schemas) : []
  const [expanded, expand] = useWorkspaceState('calendar.backlog.' + calendarKey, z.boolean(), false)
  const panel = useRef<HTMLElement>(null)
  const queue = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workspace-calendar', 'backlog', sources], enabled: expanded && !!streams.length,
    initialPageParam: streams, refetchInterval: 15000,
    queryFn: ({ pageParam, signal }) => loadBacklog(sources, pageParam, csrfToken, signal),
    getNextPageParam: page => page.next.length ? page.next : undefined,
  })
  const backlog = useCalendarPages(dark, queue, t('refresh'))
  const booking = useBookingBacklog(csrfToken, canPlan && expanded)
  const [reservation, reserve] = useState<{ task: RecordRow; proposed?: Interval }>()
  function refreshBooking() {
    reserve(undefined)
    void refreshTaskViews(client)
  }
  const keyFor = useTaskCommandKey()
  const schedule = useMutation({
    ...quiet,
    mutationFn: async ({ object, id, version, values }: { object: string; id: string; version: number; values: RecordValues }) =>
      recordRow.parse(await request('records/' + object + '/' + id, {
        method: 'PATCH', csrfToken, idempotencyKey: keyFor({ object, id, version, values }), body: { version, values },
      })),
    onSettled: () => refreshTaskViews(client),
  })
  const moves = useCalendarMoves(sources, schemas, pages, timeZone, csrfToken, refresh, expanded ? backlog.pages : [],
    (source, id, version, range, revert) => {
      const schema = schemas.find(item => item.object === source.object)
      if (!schema || !source.allDayField || !schema.fields[source.allDayField]?.update || schedule.isPending) return revert?.()
      // Moving between lanes changes the flag and the interval in one versioned write.
      const next = calendarClick(range.date, range.allDay, minutes, timeZone)
      const values = calendarPreset(schema, source, timeZone, 'update')?.(next)
      if (!values) return revert?.()
      schedule.mutate({ object: source.object, id, version, values }, { onError: () => revert?.() })
    })
  const drop: CalendarSetup['options']['drop'] = ({ draggedEl, date, allDay }) => {
    if (draggedEl.dataset.bookingTask) {
      const task = booking.isSuccess && booking.data.pages.flatMap(page => page.items).find(item => item.id === draggedEl.dataset.bookingTask)
      if (!task) return
      reserve({ task, proposed: { start: date, end: new Date(+date + minutes * 60000) } })
      return
    }
    const item = moves.queue.find(item => item.source === Number(draggedEl.dataset.source) && item.row.id === draggedEl.dataset.calendarRecord)
    if (!item?.editable || schedule.isPending) return
    const source = sources[item.source]
    const schema = schemas.find(schema => schema.object === source.object)!
    const civil = schema.fields[source.startField].attributes[0].kind === 'date'
    const range = calendarClick(date, allDay && (civil || !!source.allDayField), minutes, timeZone)
    const values = calendarPreset(schema, source, timeZone, 'update')?.(range)
    if (values) schedule.mutate({ object: source.object, id: item.row.id, version: item.row.version, values })
  }
  const eventDragStop: CalendarSetup['options']['eventDragStop'] = ({ event, jsEvent }) => {
    if (schedule.isPending || !droppedOnPanel(panel.current, jsEvent)) return
    const row = moves.records.find(item => item.id === event.id)
    if (!row?.editable || !streams.some(stream => sources[stream.index] === row.source)) return
    const { startField, endField, durationField, allDayField } = row.source
    const values = { [startField]: null, ...endField && { [endField]: null },
      ...durationField && { [durationField]: null }, ...allDayField && { [allDayField]: false } }
    expand(true)
    schedule.mutate({ object: row.object, id: row.recordId, version: row.version, values })
  }
  const enabled = canPlan || streams.length > 0
  const toolbar = <CalendarMenu dark={dark} action={action} arrange={enabled ? () => expand(true) : undefined} settings={settings} />
  const options = { defaultTimedEventDuration: { minutes }, allDayMaintainDuration: false, droppable: enabled && expanded, dropAccept: '[data-calendar-record],[data-booking-task]', drop, eventDragStop }
  const alerts = <>
    {reservation && canPlan && booking.isSuccess && booking.data.pages.some(page => page.items.some(row => row.id === reservation.task.id)) &&
      <TaskReservation dark={dark} csrfToken={csrfToken} day={range?.start ?? today} proposed={reservation.proposed}
        dialog={{ task: { ...reservation.task, object: 'Task' } }} close={() => reserve(undefined)} refresh={refreshBooking} done={refreshBooking} />}
    {schedule.error && <CalendarAlert dark={dark} error={schedule.error} retry={() => { schedule.reset(); void refresh() }} />}
  </>
  const sidebar = enabled && expanded && <CalendarBacklog action={action} dark={dark} panel={panel} close={() => expand(false)} csrfToken={csrfToken}
        sources={sidebarSources}
        items={moves.queue} open={open} booking={canPlan ? booking : undefined}
        bookingColor={bookingColor} reserve={task => reserve({ task })}>
        {backlog.failure ?? backlog.notice}
        {!!streams.length && queue.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
        {queue.isSuccess && !moves.queue.length && !queue.hasNextPage && <p>{t('empty')}</p>}
        {queue.hasNextPage && <ButtonControl label={t('loadEvents')} appearance={input}
          disabled={queue.isFetching} onClick={() => void queue.fetchNextPage()} />}
      </CalendarBacklog>
  return { moves, toolbar, options, alerts, sidebar }
}

export function WorkspaceCalendar({ dark, csrfToken, preferences, catalog, available, open, createAt, settings, update, failure, reload }: {
  dark: boolean; csrfToken: string; catalog: CatalogItem[]; available: CalendarSource[]; open: (object: string, id: string) => void
  preferences?: WorkspacePreferences
  createAt?: (range: CalendarRange) => void
  settings: GlobalCalendar; update: (next: GlobalCalendar) => void; failure: unknown; reload: () => void
}) {
  const { context, input, t } = usePlanningLabels(dark)
  const setup = useCalendarSetup(settings.display, createAt)
  const { today, range, rangeOptions, initialView } = useCalendarPosition('main', setup)
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const [dialog, show] = useState<'settings'>()
  const canPlan = bookingAccess(catalog) && canReadBookingBacklog(catalog)
  const active = available.filter(item => !settings.hidden?.includes(calendarSourceKey(item)))
  const sources = workspaceSources(active, settings)
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workspace-calendar', sources, range, timeZone], enabled: !!range && !!sources.length,
    refetchInterval: sources.every(source => source.taskScope) ? 15000 : false,
    initialPageParam: { streams: calendarStreams(sources) } as PageRequest,
    queryFn: ({ pageParam, signal }) =>
      loadCalendarStreams(sources, pageParam.streams, { ...range!, timeZone }, csrfToken, signal, pageParam.previous),
    getNextPageParam: page => page.next.length ? { streams: page.next, previous: page.scope } : undefined,
  })
  const { pages, notice, failure: unavailable } = useCalendarPages(dark, result, t('refresh'))
  usePresentationUpdates(pages.at(-1)?.scope, csrfToken, () => { void result.refetch() })
  const client = useQueryClient()
  const arrangement = useArrangement({ dark, csrfToken, sources, sidebarSources: sources.map(source => ({ ...source,
    color: active.find(item => calendarSourceKey(item) === (source.taskScope ?? source.object))?.color ?? source.color })),
    schemas: active.map(item => item.schema), pages, calendarKey: 'main', canPlan, open, range, today,
    bookingColor: catalog.find(item => item.object === 'Booking')?.color, action: 'arrangeCalendar',
    settings: () => show('settings'), refresh: () => client.invalidateQueries({ queryKey: ['crm', 'workspace-calendar'] }) })
  const { moves } = arrangement
  return <div className="shell-inset shell-inset-top flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto">
    {arrangement.alerts}
    {dialog === 'settings' && <CalendarSettings dark={dark} preferences={preferences}
      initial={settings} close={() => show(undefined)} apply={update} />}
    {!!failure && <CalendarAlert dark={dark} title={t('saveFailed')} retry={reload} />}
    {sources.length < active.length && <Alert dark={dark} tone="warning" title={t('missingField')} />}
    {notice}
    {!result.error && moves.error && <CalendarAlert dark={dark} error={moves.error} retry={moves.retry} busy={moves.retrying} />}
    {(result.isLoading || result.isFetchingNextPage || moves.retrying) && <ShellLoading foreground>{t('loading')}</ShellLoading>}
    {result.hasNextPage && !result.isError && <ButtonControl label={t('loadEvents')} appearance={input}
      className="self-start" disabled={result.isFetching} onClick={() => void result.fetchNextPage()} />}
    <div className="flex min-h-96 min-w-0 flex-1 gap-2">
      <ShellCalendar failure={unavailable} key={settings.display?.period ?? initialDisplay.period} today={today} context={context} records={moves.records} onReschedule={moves.reschedule}
        sourceLabel={item => item.sourceLabel} open={item => open(item.object, item.recordId)}
        setup={{ ...setup, initialView, options: { ...setup.options, ...rangeOptions, timeZone, scrollTime: taskDayStart + ':00',
          ...arrangement.options }, toolbar: arrangement.toolbar }} />
      {arrangement.sidebar}
    </div>
  </div>
}

export function Calendar(props: Props) {
  const { schema, dark } = props
  const { input, primary, t } = usePlanningLabels(dark)
  const mapping = props.options?.calendar ?? defaultMapping(schema)
  const taskScope = props.taskScope && props.taskScope !== 'all' ? props.taskScope : undefined
  const source = taskScope ? taskCalendarSource(schema, taskScope, mapping) : mapping && configuredSource(schema, mapping)
  const columns = props.membersOf && props.options?.extra && new Set(listFields(schema))
  const extra = columns && displayKeys(schema, props.options?.extra ?? []).filter(key => key !== mapping?.titleField && columns.has(key))
  const extraFields = extra && displayProjection(extra, schema).fields
  const order = props.membersOf && props.order && calendarTerms(schema, props.order)
  const canPlan = useBookingAccess() && !taskScope && !props.membersOf && planningObjects.has(schema.object) && !props.criteria?.filter && !props.criteria?.search
  const [editing, edit] = useState(false)
  const member = props.membersOf
  const calendarKey = props.calendarKey ?? (member ? ['relation', member.object, member.id, member.field, schema.object].join('.') : schema.object)
  const [planning, setPlanning] = useWorkspaceState('calendar.planning.' + calendarKey, z.boolean(),
    !mapping || schema.object === 'PlanningResource' && !props.options?.calendar)
  return <FieldSet usage="admin" stretch>
    <div className={`flex min-h-0 flex-1 flex-col gap-2 overflow-auto ${props.membersOf ? 'bg-surface p-3' : ''}`}>
      {(editing || props.settingsOpen) && mapping && <CalendarSettings dark={dark} preferences={props.preferences} viewFilter={props.viewFilter}
        schema={schema} initial={{ display: props.options?.display, objects: { [schema.object]: mapping } }}
        close={() => { edit(false); props.onCloseSettings?.() }} apply={next => {
          setPlanning(false)
          props.updateSettings?.({ display: next.display, calendar: next.objects?.[schema.object] ?? defaultMapping(schema) })
        }} />}
      {canPlan && !!mapping && <div className="flex flex-wrap gap-2">
        <ButtonControl label={t('object')} appearance={planning ? input : primary} aria-pressed={!planning}
          onClick={() => setPlanning(false)} />
        <ButtonControl label={t('planning')} appearance={planning ? primary : input} aria-pressed={planning}
          onClick={() => setPlanning(true)} />
      </div>}
      {canPlan && (planning || !mapping) ? <Planning {...props} calendarKey={calendarKey + '.planning'} /> : source
        ? <ObjectCalendar {...props} settings={props.taskScope && props.updateSettings ? () => edit(true) : undefined} calendarKey={calendarKey} source={{ ...source, criteria: props.criteria, membersOf: props.membersOf, extra, extraFields, order }} />
        : <Alert dark={dark} tone="warning" title={t('missingField')} />}
    </div>
  </FieldSet>
}

function ObjectCalendar({ dark, schema, csrfToken, open, source, options, calendarKey, createAt, settings, taskList, taskScope }: Props & { settings?: () => void; source: Source; calendarKey: string }) {
  const { input, t, context } = usePlanningLabels(dark)
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const preset = calendarPreset(schema, source, timeZone)
  const setup = useCalendarSetup(options?.display, createAt && preset ? range => {
    const values = preset(range)
    if (values) createAt(values)
  } : undefined)
  const { range, rangeOptions, today, initialView } = useCalendarPosition(calendarKey, setup)
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'calendar', schema.object, schema.revision, source, range, timeZone], enabled: !!range,
    initialPageParam: undefined as string | number | undefined,
    refetchInterval: source.taskScope ? 15000 : false,
    queryFn: async ({ signal, pageParam }) => {
      const current = await loadCalendar(source, { ...range!, timeZone }, csrfToken, pageParam, signal)
      if (current.scope && current.scope.revision !== schema.revision) throw new RecordRequestError(409)
      return current
    },
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const { pages, notice, failure: unavailable } = useCalendarPages(dark, result, t('refresh'))
  usePresentationUpdates(pages[0]?.scope, csrfToken, () => { void result.refetch() }, source.membersOf ? 'changes' : 'periodic')
  const arrangement = useArrangement({ dark, csrfToken, sources: [source], schemas: [schema], pages, calendarKey,
    sidebarSources: [{ ...source, label: taskList?.label, color: taskList?.color }], allowBacklog: !!taskScope,
    open: (_, id) => open(id), range, today, action: 'arrangeTasks', settings, refresh: result.refetch })
  const { moves } = arrangement
  return <>
    {result.hasNextPage && !result.isError && <ButtonControl label={t('loadEvents')} appearance={input} disabled={result.isFetching}
      className="self-start" onClick={() => void result.fetchNextPage()} />}
    {(result.isLoading || result.isFetchingNextPage || moves.retrying) && <ShellLoading foreground>{t('loading')}</ShellLoading>}
    {notice}
    {!result.error && moves.error && <CalendarAlert dark={dark} error={moves.error} retry={moves.retry} busy={moves.retrying} />}
    {arrangement.alerts}
    <div className="flex min-h-0 min-w-0 flex-1 gap-2">
      <ShellCalendar failure={unavailable} key={options?.display?.period ?? initialDisplay.period} today={today} context={context} records={moves.records} onReschedule={moves.reschedule}
      open={item => open(item.recordId)}
      setup={{ ...setup, initialView, options: { ...setup.options, ...rangeOptions, timeZone, scrollTime: taskDayStart + ':00',
        ...arrangement.options }, toolbar: arrangement.toolbar }} />
      {arrangement.sidebar}
    </div>
  </>
}
