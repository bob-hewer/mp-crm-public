import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { page, request, type RecordProjection, type RecordRow } from '../records'
import { readRelationMembers } from '../relations'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { BookingDialog } from './BookingDialog'
import { isClosedTask, projectedRange, relatedRows } from './booking-model'
import type { Interval } from './calendar-model'
import { usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { catalogQuery, quiet, useSubject } from './runtime'
import { taskRequests } from './schema'
import { useCardDisplay } from './useCardRelations'
import { bookingBoard, useBoardResources } from './useBoardResources'
import { usePlanningResources, useSelectedResources } from './usePlanningResources'
import { resourceName, sectionIdOf, useResourceSections } from './useResourceSections'

type Props = { dark: boolean; csrfToken: string; task: RecordProjection & RecordRow; writable: boolean; pending?: boolean }
type Dialog = { task: Props['task']; bookingId?: string }

function requested(task: Props['task']) {
  const ids: string[] = []
  for (const field of taskRequests) {
    if (task.ruleStates?.[field]?.visible === false || !Array.isArray(task.values[field])) continue
    for (const member of readRelationMembers(task, field, 'many', '') ?? []) {
      if (member.canOpen) ids.push(member.id)
    }
  }
  return ids
}

export function TaskReservation({ dark, csrfToken, dialog, day, proposed, resourceIds, close, refresh, done }: Pick<Props, 'dark' | 'csrfToken'> & {
  dialog: Dialog; day?: Date; proposed?: Interval; resourceIds?: string[]
  close: () => void; refresh: () => void; done: (status: 'releaseDone' | 'saved') => void
}) {
  const { t, input, problem } = usePlanningLabels(dark)
  const { bookingId, task } = dialog
  const board = useBoardResources(bookingBoard(task), csrfToken)
  const ids = bookingId ? [] : board.automatic ? [...board.ids] : (resourceIds ?? requested(task)).filter(id => board.ids.has(id))
  const { resources, additional, selected, byId, loading, inaccessible, sections, skippedWip } =
    usePlanningResources(csrfToken, ids.length <= 100 ? ids : [])
  const error = board.error ?? resources.error ?? additional.error
  if (error) return <div className="flex items-center gap-2">
    <Alert dark={dark} tone="error" title={problem(error)} />
    <ButtonControl label={t('close')} appearance={input} onClick={close} />
  </div>
  if (loading || board.loading) return <ShellLoading>{t('loading')}</ShellLoading>
  return <BookingDialog dark={dark} csrfToken={csrfToken} resources={selected} choices={[...byId.values()]}
    sections={sections} skippedWip={skippedWip} missingResources={inaccessible || ids.length > 100}
    task={task} day={day ?? new Date()} proposed={proposed} bookingId={bookingId}
    moreResources={resources.hasNextPage ? { busy: resources.isFetching, load: () => void resources.fetchNextPage() } : undefined}
    refresh={refresh} close={close} done={done} />
}

function TimeWindow({ row }: { row: RecordRow }) {
  const { i18n } = useLingui()
  const { timeZone } = useContext(PreferencesContext)
  const range = projectedRange(row)
  return range && <span className="text-sm text-muted">{new Intl.DateTimeFormat(i18n.locale,
    { dateStyle: 'medium', timeStyle: 'short', timeZone }).formatRange(range.start, range.end)}</span>
}

function Slots({ booking, csrfToken, dark }: Pick<Props, 'csrfToken' | 'dark'> & { booking: RecordRow }) {
  const { t, problem } = usePlanningLabels(dark)
  const slots = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'slots', booking.id, booking.version],
    queryFn: ({ signal }) => relatedRows('Occupancy', 'booking', booking.id, csrfToken, signal),
  })
  const ids = slots.data?.flatMap(row => row.ruleStates?.resource?.visible !== false && row.relationAccess?.resource?.canOpen &&
    typeof row.values.resourceId === 'string' ? [row.values.resourceId] : []) ?? []
  const resources = useSelectedResources(ids)
  const sections = useResourceSections(csrfToken, !!resources.data?.some(sectionIdOf))
  const titles = new Map(resources.data?.map(row => [row.id, resourceName(row, sections.data)]))
  if (slots.error) return <Alert dark={dark} tone="warning" title={problem(slots.error)} />
  return <ul>{slots.data?.map(row => <li key={row.id} className="flex flex-wrap gap-x-2">
    <span>{row.ruleStates?.resource?.visible === false ? t('resource') :
      (row.relationAccess?.resource?.canOpen && typeof row.values.resourceId === 'string' && titles.get(row.values.resourceId))
        || (typeof row.values.resourceName === 'string' ? row.values.resourceName : t('resource'))}</span>
    <TimeWindow row={row} />
    {row.ruleStates?.quantity?.visible !== false && typeof row.values.quantity === 'number' &&
      <span>{t('units')} · {row.values.quantity}</span>}
  </li>)}</ul>
}

export default function TaskResources({ dark, csrfToken, task, writable, pending }: Props) {
  const { context, t, input, primary, problem } = usePlanningLabels(dark)
  const client = useQueryClient()
  const catalog = useQuery({ ...catalogQuery(useSubject(), context.locale), refetchOnMount: false })
  const read = (key: string) => !catalog.isError && !!catalog.data?.items.some(item => item.object === key && item.actions.includes('read'))
  const [dialog, show] = useState<Dialog>()
  const [notice, setNotice] = useState<'releaseDone' | 'saved'>()
  const assignments = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'assignments', task.id, task.version], enabled: read('Booking'),
    queryFn: async ({ signal }) => page.parse(await request('planning/assignments',
      { method: 'POST', csrfToken, body: { taskId: task.id } }, signal)),
  })
  const display = useCardDisplay(read('Booking') ? [task.id, catalog.data?.revision] : undefined,
    assignments.isSuccess ? assignments.data : undefined, assignments.isPending)
  if (catalog.error) return <Alert dark={dark} tone="error" title={problem(catalog.error)} />
  if (!read('Booking')) return null
  const canBook = writable && task.ruleStates?.start?.editable !== false && task.ruleStates?.end?.editable !== false &&
    read('Occupancy') && read('PlanningResource')
  const closed = isClosedTask(task)
  // Booking.task is unique. An incomplete or failed read cannot establish
  // whether the user should be offered creation or the existing reservation.
  const locked = pending || assignments.isPending
  const canCreate = canBook && !closed && display && !display.items.length && !display.nextCursor
  const start = (bookingId?: string) => {
    if (locked || !assignments.isSuccess) return
    setNotice(undefined)
    // Keep the version presented to the user even if another tab changes
    // the task while availability is being checked.
    show({ task, bookingId })
  }
  const refresh = () => {
    show(undefined)
    void client.invalidateQueries({ queryKey: ['crm', 'planning'] })
  }
  return <>
    <div className="flex flex-wrap items-center gap-2" inert={locked}>
      {canCreate &&
        <ButtonControl label={t('booking')} appearance={primary} disabled={!!dialog || assignments.isFetching}
          className={assignments.isPending ? 'data-disabled:opacity-100!' : undefined} onClick={() => start()} />}
      <ButtonControl label={t('refresh')} appearance={input} disabled={assignments.isFetching}
        className={display && assignments.isPending ? 'data-disabled:opacity-100!' : undefined} onClick={refresh} />
    </div>
    {canBook && <p className="text-sm text-muted">{t('workloadHint')}</p>}
    {notice && <Alert dark={dark} tone="success" title={t(notice)} />}
    {assignments.isPending && !display && <ShellLoading>{t('loading')}</ShellLoading>}
    {assignments.error && <Alert dark={dark} tone="error" title={problem(assignments.error)} />}
    {display && !display.items.length && <p className="text-sm text-muted">{t('empty')}</p>}
    {display?.items.map(row => <div key={row.id} inert={locked} className="grid gap-1 border-t border-divider py-2">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{row.ruleStates?.name?.visible !== false && typeof row.values.name === 'string' ? row.values.name : t('Booking')}</strong>
        <TimeWindow row={row} />
        {canBook && row.values.taskId === task.id && row.ruleStates?.task?.visible !== false && row.relationAccess?.task?.canOpen &&
          <ButtonControl label={t(closed ? 'release' : 'manage')} appearance={input} disabled={!!dialog} onClick={() => start(row.id)} />}
      </div>
      {read('Occupancy') && <Slots booking={row} csrfToken={csrfToken} dark={dark} />}
    </div>)}
    {display?.nextCursor && <Alert dark={dark} tone="warning" title={t('unseen')} />}
    {dialog && canBook && !pending && dialog.task.id === task.id && <TaskReservation dark={dark} csrfToken={csrfToken} dialog={dialog}
      close={() => show(undefined)} refresh={refresh} done={result => {
        setNotice(result)
        refresh()
        void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })
      }} />}
  </>
}
