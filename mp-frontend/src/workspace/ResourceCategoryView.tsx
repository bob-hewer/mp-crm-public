import { Tabs } from '@base-ui/react/tabs'
import { IconCalendar, IconChartGantt, IconList, IconRefresh, IconSettings } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { page, request, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CalendarToolbarContext, ViewTab, ViewTabList } from '../ui/ViewTabs'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { ShellCalendar } from '../ui/shell/ShellCalendar'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useViewData } from './useViewData'
import { CalendarAlert, useCalendarPages } from './CalendarFeedback'
import { ViewError } from './ViewError'
import { useBookingAccess } from './useBookingAccess'
import { Planning, planningSetup } from './Planning'
import { useCalendarPosition, usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels, useSubject } from './runtime'
import { useWorkspaceState } from './workspace-state'
import { categoryName, resourceLimit, resourceName, sectionIdOf } from './useResourceSections'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  category: RecordRow; open: (object: string, id: string) => void; createAction?: ReactNode
}

// Keep one page across all three views. The WIP predicate needs one
// membership clause per resource and the query contract allows 64 nodes.
const pageSize = 50
const categoryView = z.enum(['list', 'timeline', 'calendar'])

export default function ResourceCategoryView({ dark, csrfToken, category, open, createAction }: Props) {
  const subject = useSubject()
  const client = useQueryClient()
  const { t, action } = useLabels(dark)
  const { t: label } = usePlanningLabels(dark)
  const wip = category.values.kind === 'person' && category.ruleStates?.kind?.visible !== false &&
    category.ruleStates?.requiresPresence?.visible !== false && category.values.requiresPresence === false
  const scheduling = useBookingAccess() || wip
  const [saved, change] = useWorkspaceState('resources.view.' + category.id, categoryView, 'list')
  const view = scheduling ? saved : 'list'
  const calendarKey = 'resources.' + category.id + '.' + view
  const [history, navigate] = useState<string[]>([])
  const cursor = history.at(-1)
  const query = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'category', subject, category.id, category.version, cursor],
    queryFn: async ({ signal }) => {
      const body = { filter: { op: 'has', field: 'section', value: category.id },
        cursor, limit: pageSize, includeAvatar: false, includeCover: false }
      return page.parse(await request('records/PlanningResource/query', { method: 'POST', csrfToken, body }, signal))
    },
  })
  const data = useViewData(query)
  const next = data?.nextCursor
  const sections = new Map([[category.id, category]])
  const rows = data?.items.filter(row => sectionIdOf(row) === category.id) ?? []
  function refresh() {
    void query.refetch()
    if (wip && view !== 'list') void client.invalidateQueries({ queryKey: ['crm', 'planning', 'role-tasks', subject] })
  }
  const tools = <>
    {cursor && <ButtonControl label={label('previousResources')} appearance={action}
      onClick={() => navigate(history.slice(0, -1))} />}
    {next && !history.includes(next) && <ButtonControl label={label('nextResources')} appearance={action}
      onClick={() => navigate([...history, next])} />}
    {!query.isError && (view === 'list' || wip || !rows.length) && <ButtonControl label={label('refresh')}
      appearance={action} iconOnly leading={<IconRefresh />} disabled={query.isFetching} onClick={refresh} />}
    <ButtonControl label={label('categorySettings')} appearance={action} iconOnly leading={<IconSettings />}
      onClick={() => open('ResourceSection', category.id)} />
  </>
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const inset = view === 'list' ? 'shell-list' : 'shell-inset shell-inset-top'
  const calendarBar = view !== 'list' && rows.length > 0
  return <Tabs.Root value={view} onValueChange={value => change(categoryView.parse(value))}
    className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <ViewTabList data-shell="views" dark={dark} calendarRef={calendarBar ? setToolbar : undefined} label={categoryName(category)} reveal={view} tools={tools} endActions={createAction}>
      <ViewTab active={view === 'list'} value="list" name={t('list')} icon={IconList} />
      {scheduling && <ViewTab active={view === 'timeline'} value="timeline" name={label('timeline')} icon={IconChartGantt} />}
      {scheduling && <ViewTab active={view === 'calendar'} value="calendar" name={t('calendar')} icon={IconCalendar} />}
    </ViewTabList>
    <Tabs.Panel value={view} className={`${inset} flex min-h-0 flex-1 flex-col gap-2`}>
      <CalendarToolbarContext value={calendarBar ? toolbar : undefined}>
        {query.isError && data && <CalendarAlert dark={dark} error={query.error} retry={refresh} busy={query.isFetching} />}
        {query.isError && !data ? <ViewError dark={dark} error={query.error} retry={refresh} busy={query.isFetching} retryLabel={label('refresh')} /> :
          query.isPending ? <ShellLoading>{label('loading')}</ShellLoading> :
          !rows.length ? <p role="status">{label('none')}</p> : view === 'list' ?
            <RecordList readOnly onRowOpen={row => open('PlanningResource', row.id)}
              label={categoryName(category)} emptyLabel={label('none')} data={rows} rowId={row => row.id}>
              {row => {
                const limit = resourceLimit(row, sections)
                const zone = row.ruleStates?.timeZone?.visible !== false && row.values.timeZone
                const kind = row.ruleStates?.kind?.visible !== false && row.values.kind
                return <RecordLine title={resourceName(row)} layout="twoLines" onOpen={() => open('PlanningResource', row.id)}
                  reference={null} person={null} amount={null} date={typeof zone === 'string' && zone}
                  detail={typeof limit === 'number' && label(wip ? 'taskWipLimit' : 'wipLimit') + ' · ' + limit}
                  status={(kind === 'person' || kind === 'place' || kind === 'equipment') && label(kind)} />
              }}
            </RecordList> : wip ?
            <RoleTasks key={view} calendarKey={calendarKey} dark={dark} csrfToken={csrfToken} open={open} rows={rows} timeline={view === 'timeline'} /> :
            <Planning key={view + history.length} calendarKey={calendarKey} dark={dark} csrfToken={csrfToken}
              scope={{ category, resources: rows, refresh }} timeline={view === 'timeline'} />}
      </CalendarToolbarContext>
    </Tabs.Panel>
  </Tabs.Root>
}

function RoleTasks({ dark, csrfToken, rows, timeline, open, calendarKey }: Pick<Props, 'dark' | 'csrfToken' | 'open'> & {
  rows: RecordRow[]; timeline: boolean; calendarKey: string
}) {
  const subject = useSubject()
  const { t, context, input } = usePlanningLabels(dark)
  const setup = planningSetup(timeline, t('resources'))
  const { range, rangeOptions, today, initialView } = useCalendarPosition(calendarKey, setup)
  const { timeZone } = useContext(PreferencesContext)
  const ids = rows.map(row => row.id)
  const tasks = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'role-tasks', subject, ids, range],
    enabled: !!range, initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const filter = { op: 'and', args: [
        { op: 'or', args: ids.map(value => ({ op: 'has', field: 'requestedPerformers', value })) },
        { op: 'lt', field: 'start', value: range!.end.toISOString() },
        { op: 'gt', field: 'end', value: range!.start.toISOString() },
      ] }
      const body = { filter, cursor: pageParam, limit: 200, includeAvatar: false, includeCover: false }
      return page.parse(await request('records/Task/query', { method: 'POST', csrfToken, body }, signal))
    },
    getNextPageParam: part => part.nextCursor || undefined,
  })
  const { pages, notice, failure } = useCalendarPages(dark, tasks, t('refresh'))
  const events = pages.flatMap(part => part.items.flatMap(row => {
    const { start, end, requestedPerformers } = row.values
    if (['start', 'end', 'requestedPerformers'].some(key => row.ruleStates?.[key]?.visible === false) ||
      typeof start !== 'string' || typeof end !== 'string' || !(Date.parse(start) < Date.parse(end)) ||
      !Array.isArray(requestedPerformers)) return []
    const resourceIds = requestedPerformers.flatMap(role => role && typeof role === 'object' && !Array.isArray(role) &&
      role.canOpen === true && typeof role.id === 'string' && ids.includes(role.id) ? [role.id] : [])
    if (!resourceIds.length) return []
    const title = row.ruleStates?.name?.visible !== false && typeof row.values.name === 'string' && row.values.name || row.id
    return [{ id: row.id, resourceIds, title, date: new Date(start), end: new Date(end), allDay: false }]
  }))
  return <>
    <p className="text-sm text-muted">{t('categoryWip')}</p>
    {notice}
    {tasks.hasNextPage && !tasks.isError && <ButtonControl label={t('loadTasks')} appearance={input}
      disabled={tasks.isFetching} onClick={() => void tasks.fetchNextPage()} />}
    <ShellCalendar failure={failure} today={today} context={context} records={events} open={event => open('Task', event.id)}
      setup={{ ...setup, initialView, options: { ...setup.options, ...rangeOptions, timeZone,
        resources: rows.map(row => ({ id: row.id, title: resourceName(row) })) } }} />
  </>
}
