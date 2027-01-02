import { RowActionMenu } from '../ui/ActionMenu'
import { Draggable } from '@fullcalendar/react/interaction'
import { IconX } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { maxTaskDepth } from '@mp-crm/fullcalendar-gantt'
import { getRecordFields, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { colorAccent } from '../ui/catalog-colors'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { useBookingBacklog } from './BookingBacklog'
import type { EventPage, Source } from './calendar-model'
import { usePlanningLabels } from './planning-labels'
import { quiet, useSubject } from './runtime'

type Item = EventPage['items'][number] & { editable: boolean }
type Entry = { row: RecordRow; name: string; color?: string; source?: number; booking?: boolean; open: () => void }

function parent(row: RecordRow) {
  const id = row.values.parentTaskId
  if (typeof id === 'string' && row.ruleStates?.parentTask?.visible !== false && row.relationAccess?.parentTask?.canOpen !== false) return id
}

// Fetch only missing ancestors. A scheduled ancestor is context, never a
// draggable unscheduled task. Do not expose captions through denied links.
async function ancestors(ids: string[], csrfToken: string, signal: AbortSignal) {
  const result = new Map<string, RecordRow>()
  let pending = ids
  for (let depth = 1; depth < maxTaskDepth && pending.length; depth++) {
    const next = new Set<string>()
    for (let i = 0; i < pending.length; i += 4) {
      await Promise.all(pending.slice(i, i + 4).map(async id => {
        if (result.has(id)) return
        try {
          const row = await getRecordFields('Task', id, ['name', 'parentTask'], csrfToken, signal)
          result.set(id, row)
          const above = parent(row)
          if (above) next.add(above)
        } catch (error) {
          if (!(error instanceof RecordRequestError && [403, 404].includes(error.status))) throw error
        }
      }))
    }
    pending = [...next]
  }
  return Array.from(result.values())
}

function Entries({ entries, csrfToken, open, dark }: {
  entries: Entry[]; csrfToken: string; open: (id: string) => void; dark: boolean
}) {
  const { t, problem } = usePlanningLabels(dark)
  const rows = new Map(entries.map(entry => [entry.row.id, entry]))
  const missing = Array.from(new Set(entries.flatMap(({ row }) => {
    const id = parent(row)
    return id && !rows.has(id) ? [id] : []
  }))).sort()
  const context = useQuery({
    ...quiet, queryKey: ['crm', 'workspace-calendar', 'ancestors', useSubject(), missing], enabled: !!missing.length,
    queryFn: ({ signal }) => ancestors(missing, csrfToken, signal),
  })
  if (context.isLoading) return <ShellLoading>{t('loading')}</ShellLoading>
  for (const row of context.isSuccess ? context.data : []) {
    if (rows.has(row.id)) continue
    const name = row.ruleStates?.name?.visible !== false && row.values.name
    rows.set(row.id, { row, name: typeof name === 'string' && name || t('task'), color: entries[0]?.color, open: () => open(row.id) })
  }
  const children = new Map<string, Entry[]>()
  for (const entry of rows.values()) {
    const id = parent(entry.row)
    const key = id && rows.has(id) ? id : ''
    children.set(key, [...children.get(key) ?? [], entry])
  }
  function branch(id: string, depth: number): ReactNode {
    if (depth >= maxTaskDepth) return null
    return children.get(id)?.map(item => {
      const accent = colorAccent(item.color) ?? 'var(--color-record-selection)'
      return <li key={item.row.id} className="min-w-0">
        <button type="button" data-booking-task={item.booking ? item.row.id : undefined}
          data-calendar-record={item.source !== undefined ? item.row.id : undefined} data-source={item.source}
          className="block w-full truncate rounded-[3px] border-0 px-[5px] py-px text-start text-xs leading-4 text-record-ink select-none hover:brightness-95 data-calendar-record:cursor-grab data-booking-task:cursor-grab"
          style={{ backgroundColor: 'color-mix(in srgb, ' + accent + ' 22%, var(--color-record-row))' }}
          onClick={item.open}>{item.name}</button>
        {children.has(item.row.id) && <ul className="mt-1 grid gap-1 ps-4">{branch(item.row.id, depth + 1)}</ul>}
      </li>
    })
  }
  return <>
    {context.isError && <Alert dark={dark} tone="error" title={problem(context.error)} />}
    <ul className="grid gap-1">{branch('', 0)}</ul>
  </>
}

export function droppedOnPanel(panel: HTMLElement | null, event: MouseEvent | TouchEvent) {
  const point = 'changedTouches' in event ? event.changedTouches[0] : event
  const box = panel?.getBoundingClientRect()
  return !!point && !!box && point.clientX >= box.left && point.clientX <= box.right &&
    point.clientY >= box.top && point.clientY <= box.bottom
}

type Arrangement = 'arrangeCalendar' | 'arrangeTasks' | 'arrangeBookings'

export function CalendarMenu({ dark, action, arrange, settings }: {
  dark: boolean; action: Arrangement; arrange?: () => void; settings?: () => void
}) {
  const { t } = usePlanningLabels(dark)
  if (!arrange && !settings) return null
  return <RowActionMenu horizontal label={t('calendarActions')} items={[
    ...(arrange ? [{ id: 'arrange', label: t(action), onClick: arrange }] : []),
    ...(settings ? [{ id: 'settings', label: t('calendarSettings'), onClick: settings }] : []),
  ]} />
}

export function CalendarBacklog({ dark, action, panel, close, sources, items, open, children, booking, reserve, csrfToken, bookingColor }: {
  dark: boolean; action: Arrangement; panel: RefObject<HTMLElement | null>; close: () => void; csrfToken: string
  sources: Source[]; items: Item[]; open: (object: string, id: string) => void; children?: ReactNode
  booking?: ReturnType<typeof useBookingBacklog>; reserve: (task: RecordRow) => void; bookingColor?: string
}) {
  const { t, input, problem } = usePlanningLabels(dark)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const drag = new Draggable(body.current!, {
      itemSelector: '[data-calendar-record],[data-booking-task]', eventData: () => ({ create: false }),
    })
    return () => drag.destroy()
  }, [])
  const title = t(action)
  const tasks = booking?.isSuccess ? booking.data.pages.flatMap(page => page.items) : []
  const tree = { dark, csrfToken, open: (id: string) => open('Task', id) }
  return <aside ref={panel} aria-label={title} className="flex w-[300px] max-w-full shrink-0 flex-col overflow-hidden border-s border-record-divider bg-record-row">
    <div className="flex items-center justify-between px-3 py-2">
      <h3 className="font-semibold">{title}</h3>
      <ButtonControl label={t('close')} appearance={{ ...input, size: 'sm' }} iconOnly leading={<IconX />} onClick={close} />
    </div>
    <div ref={body} className="min-h-0 overflow-auto px-3 pb-3">
      {(['calendarTasks', 'calendarEvents'] as const).map(group => {
        const indices = sources.flatMap((source, index) => (source.object === 'Task') === (group === 'calendarTasks') &&
          items.some(item => item.source === index) ? [index] : [])
        if (!indices.length) return null
        return <section key={group}>
          <h4 className="mb-2 font-semibold">{t(group)}</h4>
          {indices.map(index => {
            const source = sources[index]
            const rows = items.filter(item => item.source === index)
            return <details key={source.taskScope ?? source.object} open className="mb-3">
              <summary className="mb-1 cursor-pointer truncate font-medium">{source.label ?? source.object} · {rows.length}</summary>
              <Entries {...tree} entries={rows.map(({ row, editable }) => {
                const field = source.titleField
                const name = field && row.ruleStates?.[field]?.visible !== false && row.values[field]
                return { row, name: typeof name === 'string' && name || source.label || source.object,
                  color: source.color, source: editable ? index : undefined, open: () => open(source.object, row.id) }
              })} />
            </details>
          })}
        </section>
      })}
      {children}
      {booking && <details open className="mt-3">
        <summary className="mb-2 cursor-pointer font-semibold">{t('calendarBookings')} · {tasks.length}</summary>
        {booking.isError ? <Alert dark={dark} tone="error" title={problem(booking.error)} /> :
          booking.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
            !tasks.length ? <p>{t('queueEmpty')}</p> : <Entries {...tree} entries={tasks.map(row => {
              const name = row.ruleStates?.name?.visible !== false && row.values.name
              const list = sources.find(source => source.taskScope && source.taskScope === row.values.listId)
              return { row, name: typeof name === 'string' && name || t('task'), booking: true,
                color: list?.color ?? bookingColor, open: () => reserve(row) }
            })} />}
        {booking.hasNextPage && <ButtonControl label={t('loadTasks')} appearance={input} disabled={booking.isFetching}
          onClick={() => void booking.fetchNextPage()} />}
      </details>}
    </div>
  </aside>
}
