import type { PluginInput } from '@fullcalendar/react'
import { IconSettings } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueries } from '@tanstack/react-query'
import { useContext, useState, useTransition, type ReactNode } from 'react'
import { z } from 'zod'
import { useFieldDisplay } from './field-display'
import { displayProjection, displayValues } from './display-path'
import { displayKeys, listFields, type RelationTable } from './schema'
import { PreferencesContext } from './preferences'
import { recordRow, RecordRequestError, request, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { standard } from '../ui/calendar/calendar-layouts'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellCalendar, timeSlots, type CalendarSetup } from '../ui/shell/ShellCalendar'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { CalendarRange } from '../ui/shell/shell-records'
import {
  calendarClick, calendarMove, calendarPreset, calendarSourceKey, calendarStreams, calendarTerms, configuredSource, defaultMapping, initialDisplay, loadCalendar,
  loadCalendarStreams, planningObjects, taskCalendarSource, workspaceEntries, type Source, type EventPage, type CalendarSource, type GlobalCalendar,
} from './calendar-model'
import { CalendarSettings } from './CalendarSettings'
import { useBookingAccess } from './useBookingAccess'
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
  csrfToken: string, refresh: () => Promise<unknown>) {
  const sourcesByObject = new Map(sources.map(source => [source.object, source]))
  const writable = new Set(schemas.flatMap(schema => {
    const source = sourcesByObject.get(schema.object)
    if (!source || !schema.fields[source.startField].update || source.endField && !schema.fields[source.endField].update ||
      source.durationField && !schema.fields[source.durationField].update) return []
    return [schema.object]
  }))
  const seen = new Set<string>()
  const batches = pages.flatMap(({ items, scope }) => {
    const groups = new Map<string, [string, number][]>()
    for (const { source, row } of items) {
      const { object } = sources[source]
      const key = object + ':' + row.id
      if (!writable.has(object) || seen.has(key)) continue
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
    const editable = !move.isPending && entry.fieldsEditable && allowed.get(entry.object + ':' + entry.recordId) === entry.version
    return { ...entry, editable, durationEditable: editable && !entry.point }
  })
  function reschedule(id: string, range: CalendarRange, _resource?: string, revert?: () => void) {
    const previous = records.find(item => item.id === id)
    if (!previous?.editable || range.end <= range.date || range.allDay !== previous.allDay) return revert?.()
    if (+range.date === +previous.date && +range.end === +previous.end) return revert?.()
    const source = sourcesByObject.get(previous.object)!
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
  return { records, reschedule, retry, retrying, error: rights.find(item => item.error)?.error ?? move.error }
}

export function WorkspaceCalendar({ dark, csrfToken, preferences, available, open, createAt, settings, update, failure, reload }: {
  dark: boolean; csrfToken: string; available: CalendarSource[]; open: (object: string, id: string) => void
  preferences?: WorkspacePreferences
  createAt?: (range: CalendarRange) => void
  settings: GlobalCalendar; update: (next: GlobalCalendar) => void; failure: unknown; reload: () => void
}) {
  const { context, input, t, problem } = usePlanningLabels(dark)
  const setup = useCalendarSetup(settings.display, createAt)
  const { today, range, rangeOptions, initialView } = useCalendarPosition('main', setup)
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const [dialog, show] = useState(false)
  const active = available.filter(item => !settings.hidden?.includes(calendarSourceKey(item)))
  const sources = active.flatMap(({ schema, label, color, taskScope }) => {
    const mapping = settings.objects?.[schema.object] ?? (taskScope ? undefined : defaultMapping(schema))
    const fields = mapping && settings.colorByObject !== false ? { ...mapping, colorField: undefined } : mapping
    const source = taskScope ? taskCalendarSource(schema, taskScope, fields) : fields && configuredSource(schema, fields)
    return source ? [{ ...source, label, color: settings.colorByObject === false ? undefined : color }] : []
  })
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workspace-calendar', sources, range, timeZone], enabled: !!range && !!sources.length,
    refetchInterval: sources.every(source => source.taskScope) ? 15000 : false,
    initialPageParam: { streams: calendarStreams(sources) } as PageRequest,
    queryFn: ({ pageParam, signal }) =>
      loadCalendarStreams(sources, pageParam.streams, { ...range!, timeZone }, csrfToken, signal, pageParam.previous),
    getNextPageParam: page => page.next.length ? { streams: page.next, previous: page.scope } : undefined,
  })
  const pages = result.isError ? [] : result.data?.pages ?? []
  usePresentationUpdates(pages.at(-1)?.scope, csrfToken, () => { void result.refetch() })
  const moves = useCalendarMoves(sources, active.map(item => item.schema), pages, timeZone, csrfToken, result.refetch)
  const error = result.error ?? moves.error
  return <div className="shell-inset shell-inset-top flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto">
    {dialog && <CalendarSettings dark={dark} preferences={preferences} global sources={available.filter(item => !item.taskScope)}
      initial={settings} close={() => show(false)} apply={update} />}
    {!!failure && <div className="flex flex-wrap items-center gap-2">
      <Alert dark={dark} tone="error" title={t('saveFailed')} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={reload} />
    </div>}
    {sources.length < active.length && <Alert dark={dark} tone="warning" title={t('missingField')} />}
    {!!error && <div className="flex flex-wrap items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={moves.retry} />
    </div>}
    {(result.isLoading || result.isFetchingNextPage || moves.retrying) && <ShellLoading foreground>{t('loading')}</ShellLoading>}
    {result.hasNextPage && !result.isError && <ButtonControl label={t('loadEvents')} appearance={input}
      className="self-start" disabled={result.isFetching} onClick={() => void result.fetchNextPage()} />}
    <ShellCalendar key={settings.display?.period ?? initialDisplay.period} today={today} context={context} records={moves.records} onReschedule={moves.reschedule}
      sourceLabel={item => item.sourceLabel} open={item => open(item.object, item.recordId)}
      setup={{ ...setup, initialView, options: { ...setup.options, ...rangeOptions, timeZone, scrollTime: taskDayStart + ':00' },
        toolbar: <ButtonControl label={t('calendarSettings')} appearance={{ ...input, size: 'sm' }} iconOnly
          leading={<IconSettings />} onClick={() => show(true)} /> }} />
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
  const member = props.membersOf
  const calendarKey = props.calendarKey ?? (member ? ['relation', member.object, member.id, member.field, schema.object].join('.') : schema.object)
  const [planning, setPlanning] = useWorkspaceState('calendar.planning.' + calendarKey, z.boolean(),
    !mapping || schema.object === 'PlanningResource' && !props.options?.calendar)
  return <FieldSet usage="admin" stretch>
    <div className={`flex min-h-0 flex-1 flex-col gap-2 overflow-auto ${props.membersOf ? 'bg-surface p-3' : ''}`}>
      {props.settingsOpen && props.onCloseSettings && mapping && <CalendarSettings dark={dark} preferences={props.preferences} viewFilter={props.viewFilter}
        sources={[{ schema, label: schema.object }]} initial={{ display: props.options?.display, objects: { [schema.object]: mapping } }}
        close={props.onCloseSettings} apply={next => {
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
        ? <ObjectCalendar {...props} calendarKey={calendarKey} source={{ ...source, criteria: props.criteria, membersOf: props.membersOf, extra, extraFields, order }} />
        : <Alert dark={dark} tone="warning" title={t('missingField')} />}
    </div>
  </FieldSet>
}

function ObjectCalendar({ dark, schema, csrfToken, open, source, options, calendarKey, createAt }: Props & { source: Source; calendarKey: string }) {
  const { input, t, context, problem } = usePlanningLabels(dark)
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
  usePresentationUpdates(result.data?.pages[0]?.scope, csrfToken, () => { void result.refetch() }, source.membersOf ? 'changes' : 'periodic')
  const moves = useCalendarMoves([source], [schema], result.isError ? [] : result.data?.pages ?? [], timeZone,
    csrfToken, result.refetch)
  const error = result.error ?? moves.error
  return <>
    {result.hasNextPage && <ButtonControl label={t('loadEvents')} appearance={input} disabled={result.isFetching}
      className="self-start" onClick={() => void result.fetchNextPage()} />}
    {(result.isLoading || result.isFetchingNextPage || moves.retrying) && <ShellLoading foreground>{t('loading')}</ShellLoading>}
    {!!error && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={moves.retry} />
    </div>}
    <ShellCalendar key={options?.display?.period ?? initialDisplay.period} today={today} context={context} records={moves.records} onReschedule={moves.reschedule}
      open={item => open(item.recordId)}
      setup={{ ...setup, initialView, options: { ...setup.options, ...rangeOptions, timeZone, scrollTime: taskDayStart + ':00' } }} />
  </>
}
