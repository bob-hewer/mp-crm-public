import { Draggable } from '@fullcalendar/react/interaction'
import { IconGripVertical } from '@tabler/icons-react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useContext, useEffect, useRef } from 'react'
import { page, request, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { projectedRange } from './booking-model'
import { usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { quiet, useSubject } from './runtime'
import type { CatalogItem } from './schema'

export function canReadBookingBacklog(items: CatalogItem[]) {
  return ['Task', 'TaskBoard'].every(object => items.some(item => item.object === object && item.actions.includes('read')))
}

export function useBookingBacklog(csrfToken: string, enabled: boolean, source = '') {
  const filter = source.startsWith('list:') ? { listId: source.slice(5) } : source ? { sourceObject: source } : {}
  return useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'backlog', useSubject(), filter], enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => page.parse(await request('planning/backlog', {
      method: 'POST', csrfToken, body: { limit: 200, cursor: pageParam, ...filter },
    }, signal)),
    getNextPageParam: page => page.nextCursor || undefined,
    refetchInterval: 15000,
  })
}

export function BookingBacklog({ dark, backlog, open }: {
  dark: boolean; backlog: ReturnType<typeof useBookingBacklog>; open: (task: RecordRow) => void
}) {
  const { t, context, input, problem } = usePlanningLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const formatter = new Intl.DateTimeFormat(context.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone })
  const tasks = backlog.isSuccess ? backlog.data.pages.flatMap(page => page.items) : []
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    // The calendar only proposes a slot. Only the reservation command can
    // create an event or change the task's requested dates.
    const drag = new Draggable(panel.current!, {
      itemSelector: '[data-booking-task]', eventData: el => ({ create: false, duration: Number(el.dataset.duration) }),
    })
    return () => drag.destroy()
  }, [])
  return <aside ref={panel} aria-label={t('bookingBacklog')} className="flex max-h-52 min-h-0 shrink-0 flex-col gap-2 md:max-h-none md:w-72">
    <h3 className="font-semibold">{t('bookingBacklog')}</h3>
    {!!tasks.length && <p className="text-sm text-muted">{t('queueHint')}</p>}
    {backlog.isError ? <Alert dark={dark} tone="error" title={problem(backlog.error)} /> :
      backlog.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
        <RecordList readOnly label={t('bookingBacklog')} emptyLabel={t('queueEmpty')} data={tasks}
          rowId={task => task.id} onRowOpen={open}>
          {task => {
            const range = projectedRange(task)
            const title = task.ruleStates?.name?.visible !== false && typeof task.values.name === 'string' ? task.values.name : t('task')
            return <div data-booking-task={task.id} data-duration={range ? +range.end - +range.start : 3600000}
              className="flex min-w-0 flex-1 cursor-default items-center gap-1 select-none">
              <IconGripVertical aria-hidden className="size-icon-sm shrink-0 text-muted" />
              <RecordLine layout={range ? 'twoLines' : 'singleLine'} title={title}
                tags={range && <span className="truncate">{formatter.formatRange(range.start, range.end)}</span>}
                onOpen={() => open(task)} />
            </div>
          }}
        </RecordList>}
    {backlog.hasNextPage && <ButtonControl label={t('loadTasks')} appearance={input} disabled={backlog.isFetching}
      onClick={() => void backlog.fetchNextPage()} />}
  </aside>
}
