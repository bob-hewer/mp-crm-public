import { Button } from '@base-ui/react/button'
import { assignmentOptions, ganttPlugin, type GanttTask, type Reservation, type TaskDragConfig } from '@mp-crm/fullcalendar-gantt'
import { IconChevronDown } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { taskTimelineOptions, timelineGroups, timelineResources, type CalendarPreviewProps, type Shift } from './calendar-layouts'

export function PlanningPane({ label, expanded, toggle, children }: {
  label: string
  expanded: boolean
  toggle: () => void
  children: ReactNode
}) {
  const panel = useRef<HTMLElement>(null)
  const scroll = useRef(0)
  const scroller = () => panel.current?.querySelector('[data-timeline-canvas=body]')?.parentElement
  useLayoutEffect(() => {
    if (!expanded || !scroll.current) return
    const frame = requestAnimationFrame(() => {
      const area = scroller()
      if (area) area.scrollTop = scroll.current
    })
    return () => cancelAnimationFrame(frame)
  }, [expanded])
  return (
    <section ref={panel} aria-label={label} className={expanded ? 'flex min-h-64 flex-1 flex-col' : 'shrink-0'}>
      <Button type="button" aria-expanded={expanded} onClick={() => {
        if (expanded) scroll.current = scroller()?.scrollTop ?? 0
        toggle()
      }}
        className="flex h-control-sm shrink-0 cursor-pointer items-center gap-1 self-start rounded-md px-2 text-sm font-semibold hover:bg-record-hover">
        <IconChevronDown aria-hidden className={`size-icon-sm motion-safe:transition-transform ${expanded ? '' : '-rotate-90'}`} />
        {label}
      </Button>
      {expanded && children}
    </section>
  )
}

export type SharedBooking = Reservation & { id: string; title: string }

type Props = Pick<CalendarPreviewProps, 'context' | 'today' | 'text'> & {
  setup: Pick<CalendarSetup, 'timelineLink' | 'toolbar' | 'hideToolbar'>
  drag: TaskDragConfig & { reportInvalid: (invalid: boolean) => void; onOpen: (id: string) => void }
  people: { id: string; title: string; eventColor: string; order: number; shift?: Shift }[]
  limits: ReadonlyMap<string, number>
  reservations: readonly SharedBooking[]
  tasks: readonly GanttTask[]
}

// Resource lanes are Scheduler's own event stacks. Keeping resource IDs stable
// lets Scheduler retain measurements when only a task's dates change.
export function AssignmentTimeline({ context, today, text, setup, drag, tasks, limits, people, reservations }: Props) {
  const fixed = useMemo(() => reservations.flatMap(entry =>
    !entry.milestone && entry.start < entry.end
      ? [{ ...entry, id: 'reserved:' + entry.id, date: entry.start, resourceId: entry.assignee, allDay: false }]
      : []), [reservations])
  const reserved = useMemo(() => new Set(fixed.map(entry => entry.id)), [fixed])
  const records = useMemo(() => [
    ...tasks.flatMap(task => task.assignee && !task.milestone && task.start < task.end
      ? [{ ...task, date: task.start, resourceId: task.assignee, allDay: false }]
      : []),
    ...fixed,
  ], [tasks, fixed])
  const resourcesForView = useMemo(() => timelineResources(people, person => person.shift), [people])
  const options = useMemo<CalendarSetup['options']>(() => ({
    ...taskTimelineOptions(true, reserved), ...assignmentOptions(drag),
    eventOrder: 'start,position', eventOrderStrict: false,
    eventDidMount: ({ el, event }) => {
      if (reserved.has(event.id)) {
        el.dataset.reserved = event.id
        el.setAttribute('aria-disabled', 'true')
      } else el.dataset.taskId = event.id
    },
    resourceLaneClass: 'calendar-timeline-lane [&_.calendar-event]:mx-0! [&_.calendar-event]:my-0.5! [&_.calendar-event]:touch-none',
    resourceLaneTopClass: 'h-1! w-px!',
    resourceLaneBottomClass: 'h-1! w-px!',
    resourceColumns: [{ field: 'title', headerContent: text('assignee') }],
    resourceColumnHeaderInnerClass: 'font-semibold! truncate',
    resourceCellClass: 'calendar-timeline-cell border-s-0! *:w-full',
    resourceCellInnerClass: 'm-0! flex min-w-0 items-center px-2 text-sm text-record-ink',
    resourceCellContent: ({ resource }) => {
      if (!resource) return null
      const limit = limits.get(resource.id) ?? 1
      return (
        <span className="calendar-assignee flex min-w-0 items-center gap-2"
          style={{ '--parallel-limit': limit } as CSSProperties}>
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: resource.eventColor }} />
          <span className="truncate">{resource.title}</span>
          <span className="sr-only">{text('parallelLimit', { limit: String(limit) })}</span>
        </span>
      )
    },
  }), [drag, text, limits, reserved])
  return (
    <ShellCalendar context={context} today={today} records={records} open={record => {
      if (!reserved.has(record.id)) drag.onOpen(record.id)
    }}
      setup={{ ...setup, options, resourcesForView, initialView: 'ganttHour', timeline: 'gantt', plugin: ganttPlugin, groups: () => timelineGroups('gantt') }} />
  )
}
