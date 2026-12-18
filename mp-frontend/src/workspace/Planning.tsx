import resourceTimeGrid from '@fullcalendar/react-scheduler/resource-timegrid'
import resourceTimeline from '@fullcalendar/react-scheduler/resource-timeline'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { parseISO } from 'date-fns'
import { useContext, useState } from 'react'
import { z } from 'zod'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { ShellCalendar, type CalendarSetup } from '../ui/shell/ShellCalendar'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { BookingDialog } from './BookingDialog'
import { usePlanningResources, type ResourceScope } from './usePlanningResources'
import { categoryOf, resourceName } from './useResourceSections'
import { resourcePage } from './calendar-model'
import { useCalendarPosition, usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen } from './runtime'
import { useWorkspaceState } from './workspace-state'

const resourceSelection = z.guid().array().max(100).nullable()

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

const timelineSetup: CalendarSetup = {
  plugin: resourceTimeline,
  initialView: 'resourceTimelineDay',
  options: { editable: false },
  groups: () => [{ label: 'calendarRange', options: [
    { label: 'day', value: 'resourceTimelineDay' }, { label: 'week', value: 'resourceTimelineWeek' },
    { label: 'month', value: 'resourceTimelineMonth' },
  ] }],
}

export function planningSetup(timeline: boolean, resourceTitle: string): CalendarSetup {
  if (!timeline) return setup
  return { ...timelineSetup, options: { ...timelineSetup.options, resourceColumnHeaderContent: resourceTitle } }
}

export function Planning({ dark, csrfToken, resources: restored, pickResources, scope, timeline = false, calendarKey }: Pick<Screen, 'dark' | 'csrfToken'> & {
  schema?: Screen['schema']
  resources?: string[]; pickResources?: (ids: string[]) => void
  scope?: ResourceScope; timeline?: boolean; calendarKey?: string
}) {
  const { t, context, input, primary, problem } = usePlanningLabels(dark)
  const view = planningSetup(timeline, t('resources'))
  const { range, rangeOptions, today, initialView } = useCalendarPosition(calendarKey ?? 'planning', view)
  const { timeZone } = useContext(PreferencesContext)
  const client = useQueryClient()
  // An object calendar already stores resource IDs with its view settings.
  // A category picker is local to the resources on the current page.
  const [local, setLocal] = useWorkspaceState('calendar.resources.' + (calendarKey ?? 'planning') +
    '.' + (scope?.resources[0]?.id ?? ''), resourceSelection, null)
  const [overLimit, warn] = useState(false)
  const [dialog, show] = useState<'new' | RecordRow>()
  const [notice, setNotice] = useState<'releaseDone' | 'saved' | 'missing'>()
  const selection = pickResources ? restored : local ?? undefined
  const { resources, additional, loading, selected, ids, byId, pendingReview, sections, reload } =
    usePlanningResources(csrfToken, selection, scope)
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
    const resource = byId.get(resourceId)
    const role = resource && categoryOf(resource, sections) ? resourceName(resource, sections) : ''
    return [{ id: row.id, row, resourceId, title: [title(row), role, typeof quantity === 'number' && quantity].filter(Boolean).join(' · '),
      date: parseISO(start), end: parseISO(end), allDay: false }]
  })
  const refresh = () => {
    reload()
    if (range && valid) void bookings.refetch()
  }
  const error = scope ? bookings.error : resources.error ?? additional.error ?? bookings.error
  return <>
    <div className="flex flex-wrap items-end gap-2">
      <CrmField label={t('resources')} fieldType="multi_enum" dark={dark}>
        {control => <MultiChoiceControl {...control} items={[...byId.keys()]} emptyLabel={t('none')}
          itemLabels={Object.fromEntries(Array.from(byId.values(), row => [row.id, resourceName(row, sections)]))}
          removeLabel={t('remove')} value={ids} disabled={loading} onValueChange={choose} />}
      </CrmField>
      {!scope && resources.hasNextPage && <ButtonControl label={t('loadResources')} appearance={input}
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
    {loading ? <ShellLoading>{t('loading')}</ShellLoading> : !valid
      ? <p role="status">{t(ids.length > 100 ? 'limit' : byId.size ? 'choose' : 'none')}</p>
      : <ShellCalendar key={view.initialView} today={today} context={context} records={events}
          setup={{ ...view, initialView, options: { ...view.options, ...rangeOptions, timeZone,
            resources: selected.map(row => ({ id: row.id, title: resourceName(row, sections) })) } }}
          open={({ row }) => {
            if (row.relationAccess?.booking?.canOpen && row.values.bookingId) {
              setNotice(undefined)
              show(row)
            } else setNotice('missing')
          }} />}
    {dialog && range && <BookingDialog dark={dark} csrfToken={csrfToken}
      resources={scope && !selection && selected.length > 1 ? [] : selected} day={range.start}
      choices={[...byId.values()]} sections={sections} refresh={refresh}
      bookingId={dialog === 'new' ? undefined : String(dialog.values.bookingId)} close={() => show(undefined)}
      done={result => {
        setNotice(result)
        show(undefined)
        refresh()
        void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })
      }} />}
  </>
}
