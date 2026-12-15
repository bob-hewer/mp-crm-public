import resourceTimeGrid from '@fullcalendar/react-scheduler/resource-timegrid'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { parseISO } from 'date-fns'
import { useContext, useState } from 'react'
import { getRecord, queryRecords, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { ShellCalendar, type CalendarSetup } from '../ui/shell/ShellCalendar'
import { BookingDialog } from './BookingDialog'
import { resourcePage } from './calendar-model'
import { useCalendarDates, usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen } from './runtime'

function title(row: RecordRow) {
  return typeof row.values.name === 'string' && row.values.name || row.id
}

const setup: CalendarSetup = {
  plugin: resourceTimeGrid,
  initialView: 'resourceTimeGridDay',
  options: { editable: false, dayMinWidth: 140, views: { timeGrid: { slotMinTime: '00:00:00', slotDuration: '00:30:00' } } },
  groups: () => [{ label: 'calendarRange', options: [
    { label: 'day', value: 'resourceTimeGridDay' }, { label: 'week', value: 'resourceTimeGridWeek' },
  ] }],
}

// A saved selection can include items beyond the first page. Fetch only
// those IDs, using the current user's read grants and today's versions.
async function restore(ids: string[], signal: AbortSignal) {
  const rows: RecordRow[] = []
  for (let offset = 0; offset < ids.length; offset += 5) {
    await Promise.all(ids.slice(offset, offset + 5).map(async id => {
      try {
        rows.push(await getRecord('PlanningResource', id, { includeAvatar: false, includeCover: false }, signal))
      } catch (error) {
        if (!(error instanceof RecordRequestError && [403, 404].includes(error.status))) throw error
      }
    }))
  }
  return rows
}

export function Planning({ dark, csrfToken, resources: restored, pickResources }: Screen & {
  resources?: string[]; pickResources?: (ids: string[]) => void
}) {
  const { t, context, input, primary, problem } = usePlanningLabels(dark)
  const { range, rangeOptions, today } = useCalendarDates()
  const { timeZone } = useContext(PreferencesContext)
  const client = useQueryClient()
  const [local, setLocal] = useState<string[]>()
  const [overLimit, warn] = useState(false)
  const [dialog, show] = useState<'new' | RecordRow>()
  const [notice, setNotice] = useState<'releaseDone' | 'saved' | 'missing'>()
  const resources = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'resources'], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords('PlanningResource',
      { includeAvatar: false, includeCover: false, cursor: pageParam, limit: 200 }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const rows = resources.isError ? [] : resources.data?.pages.flatMap(page => page.items) ?? []
  const byId = new Map<string, RecordRow>(rows.map(row => [row.id, row]))
  const picked = [...new Set((pickResources ? restored : local) ?? rows.slice(0, 1).map(row => row.id))]
  const missing = picked.filter(id => !byId.has(id))
  const additional = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'selected', missing], enabled: resources.isSuccess && !!missing.length,
    queryFn: ({ signal }) => restore(missing, signal),
  })
  if (resources.isSuccess && additional.isSuccess) for (const row of additional.data) byId.set(row.id, row)
  const loading = resources.isPending || !!missing.length && resources.isSuccess && additional.isPending
  const ids = picked.filter(id => byId.has(id))
  const selected = ids.map(id => byId.get(id)!)
  const pendingReview = !loading && ids.length !== picked.length
  const valid = !loading && !pendingReview && ids.length > 0 && ids.length <= 100
  function choose(ids: string[]) {
    warn(ids.length > 100)
    if (ids.length <= 100) (pickResources ?? setLocal)(ids)
  }
  const bookings = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'calendar', range, ids],
    enabled: !!range && valid, initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => resourcePage(range!, ids, csrfToken, pageParam, signal),
    getNextPageParam: page => page.nextCursor || undefined,
    refetchInterval: 15000,
  })
  const items = bookings.isError ? [] : bookings.data?.pages.flatMap(page => page.items) ?? []
  const events = items.flatMap(row => {
    const { start, end, resourceId, quantity } = row.values
    if (typeof start !== 'string' || typeof end !== 'string' || typeof resourceId !== 'string' || !ids.includes(resourceId)) return []
    return [{ id: row.id, row, resourceId, title: title(row) + (typeof quantity === 'number' ? ' · ' + quantity : ''),
      date: parseISO(start), end: parseISO(end), allDay: false }]
  })
  const refresh = () => {
    void resources.refetch()
    if (missing.length) void additional.refetch()
    if (range && valid) void bookings.refetch()
  }
  const error = resources.error ?? additional.error ?? bookings.error
  return <>
    <div className="flex flex-wrap items-end gap-2">
      <CrmField label={t('resources')} fieldType="multi_enum" dark={dark}>
        {control => <MultiChoiceControl {...control} items={[...byId.keys()]} emptyLabel={t('none')}
          itemLabels={Object.fromEntries(Array.from(byId.values(), row => [row.id, title(row)]))}
          removeLabel={t('remove')} value={ids} disabled={loading} onValueChange={choose} />}
      </CrmField>
      {resources.hasNextPage && <ButtonControl label={t('loadResources')} appearance={input}
        disabled={resources.isFetching} onClick={() => void resources.fetchNextPage()} />}
      <ButtonControl label={t('booking')} appearance={primary} disabled={!valid || !range}
        onClick={() => { setNotice(undefined); show('new') }} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={refresh} />
      {bookings.hasNextPage && <ButtonControl label={t('loadEvents')} appearance={input}
        disabled={bookings.isFetching} onClick={() => void bookings.fetchNextPage()} />}
    </div>
    {!!error && <Alert tone="error" title={problem(error)} dark={dark} />}
    {overLimit && <Alert tone="warning" title={t('limit')} dark={dark} />}
    {pendingReview && !error && <div className="flex flex-wrap items-center gap-2">
      <Alert dark={dark} tone="warning" title={t('missingResource')} />
      <ButtonControl label={t('keepAvailable')} appearance={input} onClick={() => choose(ids)} />
    </div>}
    {notice && <Alert tone={notice === 'missing' ? 'warning' : 'success'} title={t(notice)} dark={dark} />}
    {events.length < items.length && <Alert tone="warning" title={t('unseen')} dark={dark} />}
    {loading ? <p role="status">{t('loading')}</p> : !valid
      ? <p role="status">{t(ids.length > 100 ? 'limit' : rows.length ? 'choose' : 'none')}</p>
      : <ShellCalendar today={today} context={context} records={events}
          setup={{ ...setup, options: { ...setup.options, ...rangeOptions, timeZone, resources: selected.map(row => ({ id: row.id, title: title(row) })) } }}
          open={({ row }) => {
            if (row.relationAccess?.booking?.canOpen && row.values.bookingId) {
              setNotice(undefined)
              show(row)
            } else setNotice('missing')
          }} />}
    {dialog && range && <BookingDialog dark={dark} csrfToken={csrfToken} resources={selected} day={range.start}
      choices={[...byId.values()]} refresh={refresh}
      bookingId={dialog === 'new' ? undefined : String(dialog.values.bookingId)} close={() => show(undefined)}
      done={result => {
        setNotice(result)
        show(undefined)
        refresh()
        void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })
      }} />}
  </>
}
