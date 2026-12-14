import type { CalendarOptions } from '@fullcalendar/react'
import { IconSettings } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueries } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { PreferencesContext } from './preferences'
import { recordRow, RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { standard } from '../ui/calendar/calendar-layouts'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellCalendar, timeSlots } from '../ui/shell/ShellCalendar'
import type { CalendarRange } from '../ui/shell/shell-records'
import {
  calendarEntry, calendarMove, calendarStreams, configuredSource, defaultMapping, initialDisplay, loadCalendar,
  loadCalendarStreams, planningObjects, workspaceEntries, type Source, type CalendarSource, type GlobalCalendar,
} from './calendar-model'
import { CalendarSettings } from './CalendarSettings'
import { Planning } from './Planning'
import { useCalendarDates, usePlanningLabels } from './planning-labels'
import { usePresentationUpdates } from './presentation'
import { quiet, capabilities, type Screen } from './runtime'
import type { Criteria } from './board-model'
import type { ViewSettings } from './record-view-settings'

type Props = Screen & {
  open: (id: string) => void
  criteria?: Criteria
  settingsOpen?: boolean
  onCloseSettings?: () => void
  options?: ViewSettings
  updateSettings?: (patch: ViewSettings) => void
  resources?: string[]
  pickResources?: (ids: string[]) => void
}

function calendarSetup(rangeOptions: CalendarOptions, display = initialDisplay) {
  const { period, startHour, endHour } = display
  const initialView = { month: 'dayGridMonth', week: 'timeGridWeek', day: 'timeGridDay',
    schedule: 'listMonth', year: 'multiMonthYear' }[period]
  const time = (hour: number) => String(hour).padStart(2, '0') + ':00:00'
  return { ...standard, initialView, options: { ...standard.options, ...rangeOptions, editable: false,
    views: { ...standard.options.views, timeGrid: { ...timeSlots, slotMinTime: time(startHour), slotMaxTime: time(endHour) } } } }
}

type StreamPage = Awaited<ReturnType<typeof loadCalendarStreams>>
type PageRequest = { streams: StreamPage['next']; previous?: StreamPage['scope'] }

export function WorkspaceCalendar({ dark, csrfToken, available, open, settings, update, failure, reload }: {
  dark: boolean; csrfToken: string; available: CalendarSource[]; open: (object: string, id: string) => void
  settings: GlobalCalendar; update: (next: GlobalCalendar) => void; failure: unknown; reload: () => void
}) {
  const { context, input, t, problem } = usePlanningLabels(dark)
  const { today, range, rangeOptions } = useCalendarDates()
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const [dialog, show] = useState(false)
  const active = available.filter(item => !settings.hidden?.includes(item.schema.object))
  const sources = active.flatMap(({ schema, label, color }) => {
    const mapping = settings.objects?.[schema.object] ?? defaultMapping(schema)
    if (!mapping) return []
    const source = configuredSource(schema, settings.colorByObject === false ? mapping : { ...mapping, colorField: undefined })
    return source ? [{ ...source, label, color: settings.colorByObject === false ? undefined : color }] : []
  })
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workspace-calendar', sources, range, timeZone], enabled: !!range && !!sources.length,
    initialPageParam: { streams: calendarStreams(sources) } as PageRequest,
    queryFn: ({ pageParam, signal }) =>
      loadCalendarStreams(sources, pageParam.streams, { ...range!, timeZone }, csrfToken, signal, pageParam.previous),
    getNextPageParam: page => page.next.length ? { streams: page.next, previous: page.scope } : undefined,
  })
  const pages = result.isError ? [] : result.data?.pages ?? []
  usePresentationUpdates(pages.at(-1)?.scope, csrfToken, () => { void result.refetch() })
  const records = workspaceEntries(sources, pages, timeZone)
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto bg-surface p-3">
    {dialog && <CalendarSettings dark={dark} global sources={available} initial={settings} close={() => show(false)} apply={update} />}
    {!!failure && <div className="flex flex-wrap items-center gap-2">
      <Alert dark={dark} tone="error" title={t('saveFailed')} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={reload} />
    </div>}
    {sources.length < active.length && <Alert dark={dark} tone="warning" title={t('missingField')} />}
    {result.isError && <div className="flex flex-wrap items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(result.error)} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={() => void result.refetch()} />
    </div>}
    {result.isFetching && <span role="status">{t('loading')}</span>}
    {result.hasNextPage && !result.isError && <ButtonControl label={t('loadEvents')} appearance={input}
      className="self-start" disabled={result.isFetching} onClick={() => void result.fetchNextPage()} />}
    <ShellCalendar key={settings.display?.period ?? initialDisplay.period} today={today} context={context} records={records}
      sourceLabel={item => item.sourceLabel} open={item => open(item.object, item.recordId)}
      setup={{ ...calendarSetup({ ...rangeOptions, timeZone, scrollTime: taskDayStart + ':00' }, settings.display),
        toolbar: <ButtonControl label={t('calendarSettings')} appearance={{ ...input, size: 'sm' }} iconOnly
          leading={<IconSettings />} onClick={() => show(true)} /> }} />
  </div>
}

export function Calendar(props: Props) {
  const { schema, dark } = props
  const { input, primary, t } = usePlanningLabels(dark)
  const mapping = props.options?.calendar ?? defaultMapping(schema)
  const source = mapping && configuredSource(schema, mapping)
  const canPlan = planningObjects.has(schema.object) && !props.criteria?.filter && !props.criteria?.search
  const [planning, setPlanning] = useState(!mapping || schema.object === 'PlanningResource' && !props.options?.calendar)
  return <FieldSet usage="admin" stretch>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto bg-surface p-3">
      {props.settingsOpen && props.onCloseSettings && mapping && <CalendarSettings dark={dark}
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
      {canPlan && planning ? <Planning {...props} /> : source
        ? <ObjectCalendar {...props} source={{ ...source, criteria: props.criteria }} />
        : <Alert dark={dark} tone="warning" title={t('missingField')} />}
    </div>
  </FieldSet>
}

function ObjectCalendar({ dark, schema, csrfToken, open, source, options }: Props & { source: Source }) {
  const { input, t, context, problem } = usePlanningLabels(dark)
  const { range, rangeOptions, today } = useCalendarDates()
  const { timeZone, taskDayStart } = useContext(PreferencesContext)
  const { startField, endField: end } = source
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'calendar', schema.revision, source, range, timeZone], enabled: !!range,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => {
      const current = await loadCalendar(source, { ...range!, timeZone }, csrfToken, pageParam, signal)
      if (current.scope.revision !== schema.revision) throw new RecordRequestError(409)
      return current
    },
    getNextPageParam: page => page.nextCursor || undefined,
  })
  usePresentationUpdates(result.data?.pages[0]?.scope, csrfToken, () => { void result.refetch() })
  const writable = schema.fields[startField].update && (!end || schema.fields[end].update)
  // Verify actions against each page's IDs and versions. Never substitute
  // a newer capability version into a move of an older calendar event.
  const pages = result.isError ? [] : result.data?.pages ?? []
  const rights = useQueries({ queries: writable ? pages.filter(page => page.items.length).map(page => ({
    ...quiet, queryKey: ['crm', 'calendar-actions', schema.object, schema.revision,
      page.items.map(({ row }) => [row.id, row.version]), page.scope.acl],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const ids = page.items.map(item => item.row.id)
      const grants = capabilities.parse(await request('records/' + schema.object + '/capabilities',
        { method: 'POST', csrfToken, body: { ids } }, signal))
      if (grants.revision !== schema.revision) throw new RecordRequestError(409)
      return grants.items
    },
  })) : [] })
  const allowed = new Map(rights.flatMap(page => page.isError ? [] :
    page.data?.filter(item => item.actions.includes('update')).map(item => [item.id, item.version] as const) ?? []))
  const move = useMutation({
    ...quiet,
    mutationFn: async ({ body, idempotencyKey }: { body: object; idempotencyKey: string; revert?: () => void }) =>
      recordRow.parse(await request('presentation/calendar/move', { method: 'POST', body, csrfToken, idempotencyKey })),
    onError: (_, { revert }) => revert?.(),
    onSettled: async () => { await result.refetch() },
  })
  const entries = pages.flatMap(page => page.items.flatMap(item => {
    const entry = calendarEntry(source, item, timeZone)
    if (!entry) return []
    const states = item.row.ruleStates
    const editable = !move.isPending && allowed.get(entry.id) === entry.version && states?.[startField]?.editable !== false &&
      (!end || states?.[end]?.visible !== false && states?.[end]?.editable !== false)
    return [{ ...entry, editable, durationEditable: editable && !entry.point }]
  }))
  const records = Array.from(new Map(entries.map(item => [item.id, item])).values())
  const permissions = new Map(records.map(row => [row.id, row]))
  function reschedule(id: string, range: CalendarRange, _resource?: string, revert?: () => void) {
    const previous = permissions.get(id)
    if (!previous?.editable || range.end <= range.date || range.allDay !== previous.allDay) return revert?.()
    move.mutate({ body: calendarMove(source, previous, range, timeZone), idempotencyKey: crypto.randomUUID(), revert })
  }
  const error = result.error ?? rights.find(item => item.error)?.error ?? move.error
  return <>
    {result.hasNextPage && <ButtonControl label={t('loadEvents')} appearance={input} disabled={result.isFetching}
      className="self-start" onClick={() => void result.fetchNextPage()} />}
    {result.isFetching && <span role="status">{t('loading')}</span>}
    {!!error && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={() => {
        move.reset()
        void result.refetch()
        for (const grant of rights) void grant.refetch()
      }} />
    </div>}
    <ShellCalendar key={options?.display?.period ?? initialDisplay.period} today={today} context={context} records={records}
      open={item => open(item.id)} onReschedule={reschedule}
      setup={calendarSetup({ ...rangeOptions, timeZone, scrollTime: taskDayStart + ':00' }, options?.display)} />
  </>
}
