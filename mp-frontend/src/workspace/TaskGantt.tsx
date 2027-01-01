import { timelineSteps } from '@mp-crm/fullcalendar-gantt'
import { IconRefresh } from '@tabler/icons-react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useCallback, useMemo, useTransition } from 'react'
import { z } from 'zod'
import { queryRecords, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { GanttView } from '../ui/calendar/GanttView'
import { timelineScale } from '../ui/calendar/timeline-scale'
import { TimelineNavigation } from '../ui/calendar/useTimelineViewport'
import { useCalendarLabels } from '../ui/calendar/calendar-labels'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useViewData } from './useViewData'
import { CalendarAlert } from './CalendarFeedback'
import { resourcePage, type Interval } from './calendar-model'
import { calendarAnchor, useCalendarDates, usePlanningLabels } from './planning-labels'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'
import { changesForPlan, ganttModel, occupancyWindows, resourceModel } from './task-gantt'
import type { TaskRights } from './task-model'
import { useTaskPlan } from './task-plan'
import { isWipOnly, sectionIdOf, useResourceSections } from './useResourceSections'
import { useWorkspaceState, useWorkspaceStorage } from './workspace-state'

const panesSchema = z.strictObject({
  treeOpen: z.boolean(), resourcesOpen: z.boolean(), hidden: z.array(z.string().min(1).max(64)),
})
const viewportSchema = z.strictObject({
  date: calendarAnchor, span: z.number().positive(), step: z.enum(timelineSteps), interval: z.number().positive(),
})

type Props = Screen & {
  scope: string
  open: (id: string) => void
  rows: RecordRow[]
  grants: TaskRights
  catalog: CatalogItem[]
  combined: boolean
  reload: () => void
  loading: boolean
  more?: () => void
  total?: number
}

function uniqueRows(pages?: { items: RecordRow[] }[]) {
  return [...new Map(pages?.flatMap(page => page.items.map(row => [row.id, row] as const))).values()]
}

type OccupancyCursor = { index: number; cursor?: string }

function useResourceRows({ combined, catalog, csrfToken }: Props, range?: Interval) {
  const subject = useSubject()
  const canRead = (name: string) => combined && catalog.some(item => item.object === name && item.actions.includes('read'))
  const resources = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'lanes', subject], enabled: canRead('PlanningResource'),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords('PlanningResource',
      { includeAvatar: false, includeCover: false, limit: 100, cursor: pageParam }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const visibleResources = useViewData(resources)
  const pages = resources.isEnabled ? visibleResources?.pages : undefined
  const rows = useMemo(() => uniqueRows(pages).filter(row => !row.bookingRestricted), [pages])
  const sections = useResourceSections(csrfToken, rows.some(sectionIdOf))
  const loading = sections.isEnabled && sections.isPending
  const ids = useMemo(() => loading ? [] : rows.filter(row => !isWipOnly(row, sections.data)).map(row => row.id),
    [rows, loading, sections.data])
  const windows = useMemo(() => range ? occupancyWindows(range, ids) : [], [range, ids])
  const readBookings = canRead('Occupancy') && windows.length > 0
  const bookings = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'timeline', subject, range, ids], enabled: readBookings,
    initialPageParam: { index: 0 } as OccupancyCursor,
    queryFn: async ({ pageParam, signal }) => {
      const { cursor, index } = pageParam
      const batch = windows[index]
      const page = await resourcePage(batch, batch.ids, csrfToken, cursor, signal)
      if (cursor && page.nextCursor === cursor) throw new RecordRequestError(409)
      return page
    },
    getNextPageParam: (page, _, { index }): OccupancyCursor | undefined => {
      if (page.nextCursor) return { index, cursor: page.nextCursor }
      if (index + 1 < windows.length) return { index: index + 1 }
    },
    refetchInterval: 15000,
  })
  const visibleBookings = useViewData(bookings)
  const calendar = readBookings ? visibleBookings?.pages : undefined
  // An occupancy may span the boundary of two adjacent query periods.
  const entries = useMemo(() => uniqueRows(calendar), [calendar])
  return { resources, rows, bookings, entries, readBookings, sections, pages, calendar }
}

export function TaskGantt(props: Props) {
  const { open, schema, csrfToken, dark, rows, grants, combined, reload, loading, more, total } = props
  const { t, i18n, action } = useLabels(dark)
  const { context, t: planning } = usePlanningLabels(dark)
  const labels = useCalendarLabels(context.locale)
  const text = useCallback((key: string) => i18n._('tasks.' + key), [i18n])
  const { today, range, rangeOptions } = useCalendarDates()
  const [panes, setPanes] = useWorkspaceState('tasks.panes.' + props.scope, panesSchema,
    { treeOpen: true, resourcesOpen: true, hidden: [] })
  const storage = useWorkspaceStorage()
  const positionKey = (combined ? 'tasks.planning.' : 'tasks.gantt.') + props.scope
  const navigation = useMemo(() => {
    const saved = storage.read(positionKey, viewportSchema)
    return {
      initial: saved && { date: new Date(saved.date), scale: timelineScale(saved.span, saved.step, saved.interval) },
      remember({ step, span, interval }: ReturnType<typeof timelineScale>, date: Date) {
        storage.write(positionKey, { step, span, interval, date: date.getTime() })
      },
    }
  }, [storage, positionKey])
  const project = useMemo(() => ganttModel(rows), [rows])
  const lanes = useResourceRows(props, range)
  const { resources, bookings, sections } = lanes
  const data = useMemo(() => resourceModel(project, lanes.rows, lanes.entries, text, sections.data, !resources.hasNextPage),
    [project, lanes.rows, lanes.entries, text, sections.data, resources.hasNextPage])
  const assigneeName = useCallback((original?: string, proposal?: string) =>
    data.titles.get(proposal ?? '') ?? data.titles.get(original ?? '') ?? '', [data])
  const [refreshing, startRefresh] = useTransition()
  const { busy, propose, refresh, feedback } = useTaskPlan({
    schema, dark, csrfToken, records: project.records, grants, loading,
    reload() {
      reload()
      startRefresh(async () => {
        await Promise.all([resources.isEnabled && resources.refetch(), sections.isEnabled && sections.refetch(),
          lanes.readBookings && bookings.refetch()])
      })
    },
  })
  const failed = [resources, bookings].find(query => query.isEnabled && query.isError)
  const retry = () => {
    const accepted = failed === resources ? lanes.pages : lanes.calendar
    if (accepted && failed?.isFetchNextPageError) void failed.fetchNextPage()
    else void failed?.refetch()
  }
  const partial = !!more || project.incomplete
  const editable = project.tasks.some(task => grants.get(task.id)?.actions.includes('update'))
  return <>
    <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
      {more && <span role="status">{text('partial')} · {rows.length}{total !== undefined && ' / ' + total}</span>}
      {more && <ButtonControl label={t('more')} appearance={action} disabled={busy} onClick={more} />}
      {project.tasks.length !== rows.length && <span>{text('unscheduled')} · {rows.length - project.tasks.length}</span>}
      {project.incomplete && <span role="status">{text('missingLinks')}</span>}
      {resources.hasNextPage && !resources.isError && <ButtonControl label={planning('loadResources')} appearance={action}
        disabled={resources.isFetching} onClick={() => void resources.fetchNextPage()} />}
      {bookings.hasNextPage && !bookings.isError && <ButtonControl label={planning('loadEvents')} appearance={action}
        disabled={bookings.isFetching} onClick={() => void bookings.fetchNextPage()} />}
      {combined && <span role="status">{text('visibleOccupancy')}</span>}
      {lanes.entries.length > data.reservations.length && <span>{planning('unseen')}</span>}
      {(refreshing || bookings.isLoading || resources.isLoading || sections.isLoading ||
        bookings.isFetchingNextPage || resources.isFetchingNextPage) &&
        <ShellLoading foreground>{t('loading')}</ShellLoading>}
      <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={busy} onClick={refresh} />
    </div>
    {feedback}
    {failed && <CalendarAlert dark={dark} error={failed.error} retry={retry} busy={failed.isFetching} />}
    {!project.tasks.length && !combined ? <p role="status" className="p-3">{text('noScheduled')}</p> :
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        <TimelineNavigation value={navigation}>
          <GanttView context={context} today={today} tasks={data.tasks} assigneeName={assigneeName} text={labels}
            open={open} onPropose={next => propose(changesForPlan(schema, { ...project, tasks: data.tasks }, next, grants, data.users))}
            canAuto={editable && !partial} panes={panes} onPanesChange={setPanes}
            catalog={combined ? data : undefined} reservations={data.reservations} onResourceDates={rangeOptions.datesSet} />
        </TimelineNavigation>
      </div>}
  </>
}
