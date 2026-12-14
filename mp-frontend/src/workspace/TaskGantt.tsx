import type { GanttTask } from '@mp-crm/fullcalendar-gantt'
import { IconRefresh } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo, useState } from 'react'
import { queryRecords, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { GanttView } from '../ui/calendar/GanttView'
import { useCalendarLabels } from '../ui/calendar/calendar-labels'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { TaskPlanReview, taskIssueText, type TaskPreview } from './TaskPlanReview'
import { resourcePage, type Interval } from './calendar-model'
import { useCalendarDates, usePlanningLabels } from './planning-labels'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'
import { changesForPlan, ganttModel, occupancyWindows, resourceModel, type TaskRights } from './task-gantt'
import { taskPlan, type TaskChange } from './task-model'

type Props = Screen & {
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
  const pages = resources.isSuccess ? resources.data.pages : undefined
  const rows = useMemo(() => uniqueRows(pages), [pages])
  const ids = useMemo(() => rows.map(row => row.id), [rows])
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
  const calendar = readBookings && bookings.isSuccess ? bookings.data.pages : undefined
  // An occupancy may span the boundary of two adjacent query periods.
  const entries = useMemo(() => uniqueRows(calendar), [calendar])
  return { resources, rows, bookings, entries, readBookings }
}

export function TaskGantt(props: Props) {
  const { open, schema, csrfToken, dark, rows, grants, combined, reload, loading, more, total } = props
  const { t, i18n, action, problem } = useLabels(dark)
  const { context, t: planning, input, primary } = usePlanningLabels(dark)
  const labels = useCalendarLabels(context.locale)
  const text = useCallback((key: string) => i18n._('tasks.' + key), [i18n])
  const { today, range, rangeOptions } = useCalendarDates()
  const project = useMemo(() => ganttModel(rows), [rows])
  const lanes = useResourceRows(props, range)
  const { resources, bookings } = lanes
  const data = useMemo(() => resourceModel(project, lanes.rows, lanes.entries, text), [project, lanes.rows, lanes.entries, text])
  const assigneeName = useCallback((original?: string, proposal?: string) =>
    data.users.get(proposal ?? '') ?? data.users.get(original ?? '') ?? '', [data])
  const client = useQueryClient()
  const [notice, setNotice] = useState<string>()
  const preview = useMutation({
    ...quiet,
    mutationFn: async (changes: TaskChange[]): Promise<TaskPreview> => ({
      changes, rows: await taskPlan(changes, csrfToken), key: crypto.randomUUID(),
    }),
  })
  const apply = useMutation({
    ...quiet,
    mutationFn: (proposal: TaskPreview) => taskPlan(proposal.changes, csrfToken, proposal.key),
    onSuccess() {
      preview.reset()
      for (const key of ['task-workspace', 'tasks', 'rights', 'planning', 'calendar']) {
        void client.invalidateQueries({ queryKey: ['crm', key] })
      }
    },
  })
  const proposal = preview.data
  const stale = proposal?.changes.some(change => {
    const grant = grants.get(change.id)
    return project.records.get(change.id)?.version !== change.version ||
      grant?.version !== change.version || !grant.actions.includes('update')
  })
  const busy = loading || apply.isPending || preview.isPending
  function propose(next: readonly GanttTask[]) {
    if (busy || proposal) return false
    const changes = changesForPlan(schema, project, next, grants, data.users)
    setNotice(undefined)
    preview.reset()
    apply.reset()
    if (!changes || changes.length > 200) {
      setNotice(changes ? 'planLimit' : 'planUnavailable')
      return false
    }
    if (changes.length) preview.mutate(changes)
    return true
  }
  function refresh() {
    setNotice(undefined)
    preview.reset()
    apply.reset()
    reload()
    if (resources.isEnabled) void resources.refetch()
    if (lanes.readBookings) void bookings.refetch()
  }
  function failure(error: unknown) {
    return <Alert dark={dark} tone="error" title={problem(error)}
      description={error instanceof RecordRequestError ? taskIssueText(error.issues, i18n) : undefined} />
  }
  const resourceError = resources.error ?? bookings.error
  const partial = !!more || project.incomplete
  const editable = project.tasks.some(task => grants.get(task.id)?.actions.includes('update'))
  const conflict = apply.error instanceof RecordRequestError && apply.error.status === 409
  return <>
    <div className="flex flex-wrap items-center gap-2 px-2 text-sm text-muted">
      {more && <span role="status">{text('partial')} · {rows.length}{total !== undefined && ' / ' + total}</span>}
      {more && <ButtonControl label={t('more')} appearance={action} disabled={busy} onClick={more} />}
      {project.tasks.length !== rows.length && <span>{text('unscheduled')} · {rows.length - project.tasks.length}</span>}
      {project.incomplete && <span role="status">{text('missingLinks')}</span>}
      {resources.hasNextPage && <ButtonControl label={planning('loadResources')} appearance={action}
        disabled={resources.isFetching} onClick={() => void resources.fetchNextPage()} />}
      {bookings.hasNextPage && <ButtonControl label={planning('loadEvents')} appearance={action}
        disabled={bookings.isFetching} onClick={() => void bookings.fetchNextPage()} />}
      {combined && <span role="status">{text('visibleOccupancy')}</span>}
      {lanes.entries.length > data.reservations.length && <span>{planning('unseen')}</span>}
      {(busy || bookings.isFetching || resources.isFetching) && <span role="status">{t('loading')}</span>}
      <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
        disabled={busy} onClick={refresh} />
    </div>
    {notice && <Alert dark={dark} tone="warning" title={text(notice)} />}
    {preview.error && failure(preview.error)}
    {resourceError && failure(resourceError)}
    {!project.tasks.length && !combined ? <p role="status" className="p-3">{text('noScheduled')}</p> :
      <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2">
        <GanttView context={context} today={today} tasks={project.tasks} assigneeName={assigneeName} text={labels}
          open={open} onPropose={propose} canAuto={editable && !partial}
          catalog={combined ? data : undefined} reservations={data.reservations} onResourceDates={rangeOptions.datesSet} />
      </div>}
    {proposal && <Modal open onClose={() => {
      if (apply.isPending) return
      if (stale || conflict) refresh()
      else preview.reset()
    }} title={text('preview')}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3">
        {stale ? <Alert dark={dark} tone="warning" title={t('conflict')} /> :
          <TaskPlanReview schema={schema} preview={proposal} source={id => project.records.get(id)?.values} />}
        {apply.error && failure(apply.error)}
        <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-divider bg-surface py-2">
          {stale || conflict ? <ButtonControl label={t('reload')} appearance={primary} onClick={refresh} /> : <>
            <ButtonControl label={t('cancel')} appearance={input} disabled={apply.isPending} onClick={() => preview.reset()} />
            <ButtonControl label={text('confirm')} appearance={primary} disabled={busy} onClick={() => apply.mutate(proposal)} />
          </>}
        </div>
      </div>
    </Modal>}
  </>
}
