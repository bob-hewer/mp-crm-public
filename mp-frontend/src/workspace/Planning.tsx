import resourceTimeGrid from '@fullcalendar/react-scheduler/resource-timegrid'
import { useInfiniteQuery } from '@tanstack/react-query'
import { parseISO } from 'date-fns'
import { useState } from 'react'
import { queryRecords, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { ShellCalendar, type CalendarSetup } from '../ui/shell/ShellCalendar'
import { BookingDialog } from './BookingDialog'
import { resourcePage } from './calendar-model'
import { useCalendarDates, usePlanningLabels } from './planning-labels'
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

export function Planning({ dark, csrfToken }: Screen) {
  const { t, context, input, primary, problem } = usePlanningLabels(dark)
  const { range, datesSet, today } = useCalendarDates()
  const [picked, setPicked] = useState<string[]>()
  const [dialog, show] = useState<'new' | RecordRow>()
  const [notice, setNotice] = useState<'releaseDone' | 'saved' | 'missing'>()
  const resources = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'resources'], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords('PlanningResource',
      { fields: ['name'], includeAvatar: false, includeCover: false, cursor: pageParam, limit: 200 }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const rows = resources.isError ? [] : resources.data?.pages.flatMap(page => page.items) ?? []
  const byId = new Map(rows.map(row => [row.id, row]))
  const ids = (picked ?? rows.slice(0, 1).map(row => row.id)).filter(id => byId.has(id))
  const selected = ids.map(id => byId.get(id)!)
  const valid = ids.length > 0 && ids.length <= 100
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
    if (range && valid) void bookings.refetch()
  }
  const error = resources.error ?? bookings.error
  return <>
    <div className="flex flex-wrap items-end gap-2">
      <CrmField label={t('resources')} fieldType="multi_enum" dark={dark}>
        {control => <MultiChoiceControl {...control} items={[...byId.keys()]} emptyLabel={t('none')}
          itemLabels={Object.fromEntries(rows.map(row => [row.id, title(row)]))}
          removeLabel={t('remove')} value={ids} onValueChange={setPicked} />}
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
    {notice && <Alert tone={notice === 'missing' ? 'warning' : 'success'} title={t(notice)} dark={dark} />}
    {events.length < items.length && <Alert tone="warning" title={t('unseen')} dark={dark} />}
    {resources.isPending ? <p role="status">{t('loading')}</p> : !valid
      ? <p role="status">{t(ids.length > 100 ? 'limit' : rows.length ? 'choose' : 'none')}</p>
      : <ShellCalendar today={today} context={context} records={events}
          setup={{ ...setup, options: { ...setup.options, datesSet, resources: selected.map(row => ({ id: row.id, title: title(row) })) } }}
          open={({ row }) => {
            if (row.relationAccess?.booking?.canOpen && row.values.bookingId) {
              setNotice(undefined)
              show(row)
            } else setNotice('missing')
          }} />}
    {dialog && range && <BookingDialog dark={dark} csrfToken={csrfToken} resources={selected} day={range.start}
      bookingId={dialog === 'new' ? undefined : String(dialog.values.bookingId)} close={() => show(undefined)}
      done={result => { setNotice(result); show(undefined); refresh() }} />}
  </>
}
