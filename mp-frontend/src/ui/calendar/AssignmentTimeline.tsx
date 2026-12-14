import { Button } from '@base-ui/react/button'
import { assignmentOptions, ganttPlugin, type GanttTask, type Reservation, type ResourceDragConfig, type WorkingHours } from '@mp-crm/fullcalendar-gantt'
import { IconChevronDown } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { TimelineHandle, TimelineRows, type useTimelineOrder } from './TimelineRows'
import { timelineOptions, timelineGroups, timelineResources, type CalendarPreviewProps } from './calendar-layouts'

export function PlanningPane({ label, expanded, toggle, children, fitRows }: {
  label: string
  expanded: boolean
  fitRows?: boolean
  toggle: () => void
  children: (heading: ReactNode) => ReactNode
}) {
  const panel = useRef<HTMLElement>(null)
  const scroll = useRef(0)
  const button = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const scroller = () => panel.current?.querySelector('[data-timeline-canvas=body]')?.parentElement
  useLayoutEffect(() => {
    // The heading moves between the collapsed pane and the calendar toolbar.
    if (restoreFocus.current) button.current?.focus({ preventScroll: true })
    restoreFocus.current = false
    if (!expanded || !scroll.current) return
    const frame = requestAnimationFrame(() => {
      const area = scroller()
      if (area) area.scrollTop = scroll.current
    })
    return () => cancelAnimationFrame(frame)
  }, [expanded])
  const heading = (
    <Button ref={button} type="button" aria-expanded={expanded} onClick={() => {
      restoreFocus.current = document.activeElement === button.current
      if (expanded) scroll.current = scroller()?.scrollTop ?? 0
      toggle()
    }}
      className="flex h-control-sm shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-sm font-semibold hover:bg-record-hover">
      <IconChevronDown aria-hidden className={`size-icon-sm motion-safe:transition-transform ${expanded ? '' : '-rotate-90'}`} />
      {label}
    </Button>
  )
  return (
    <section ref={panel} aria-label={label} className={expanded
      ? `flex flex-1 flex-col ${fitRows ? 'calendar-fit-rows min-h-0 max-h-max' : 'min-h-64'}`
      : 'shrink-0'}>
      {expanded ? children(heading) : heading}
    </section>
  )
}

export type SharedBooking = Reservation & { id: string; title: string; color: string }

type Props = Pick<CalendarPreviewProps, 'context' | 'today' | 'text'> & {
  heading: string
  order?: ReturnType<typeof useTimelineOrder>
  setup?: Pick<CalendarSetup, 'timelineLink' | 'toolbar' | 'hideTimelineHeader' | 'heading'>
  drag: ResourceDragConfig & { onOpen: (id: string) => void }
  resources: { id: string; title: string; eventColor: string; order: number; hours: WorkingHours }[]
  limits: ReadonlyMap<string, number>
  reservations?: readonly SharedBooking[]
  tasks: readonly (GanttTask & { allDay?: boolean })[]
}

const emptyBookings: SharedBooking[] = []

export function ResourceTimeline(props: Props) {
  return (
    <TimelineRows rows={props.resources} order={props.order}>
      {resources => <ResourceTable {...props} resources={resources} />}
    </TimelineRows>
  )
}

function ResourceTable({ context, today, text, setup, heading, drag, tasks, limits, resources, reservations = emptyBookings }: Props) {
  const fixed = useMemo(() => reservations.flatMap(entry =>
    !entry.milestone && entry.start < entry.end
      ? [{ ...entry, id: 'reserved:' + entry.id, date: entry.start, resourceId: entry.assignee, allDay: false }]
      : []), [reservations])
  const reserved = useMemo(() => new Set(fixed.map(entry => entry.id)), [fixed])
  const records = useMemo(() => [
    ...tasks.flatMap(task => task.assignee && !task.milestone && task.start < task.end
      ? [{ ...task, date: task.start, resourceId: task.assignee, allDay: task.allDay ?? false }]
      : []),
    ...fixed,
  ], [tasks, fixed])
  // Preserve Scheduler's row measurements when only event dates change.
  const resourcesForView = useMemo(() => timelineResources(resources), [resources])
  const options = useMemo<CalendarSetup['options']>(() => ({
    ...timelineOptions('mpTimeline', reserved), ...assignmentOptions(drag),
    eventOrder: 'start,position', eventOrderStrict: false,
    eventDidMount: ({ el, event }) => {
      if (reserved.has(event.id)) {
        el.dataset.reserved = event.id
        el.setAttribute('aria-disabled', 'true')
      } else el.dataset.taskId = event.id
    },
    resourceLaneClass: 'calendar-timeline-lane calendar-capacity-lane [&_.calendar-event]:mx-0! [&_.calendar-event]:my-0.5! [&_.calendar-event]:touch-none',
    resourceLaneTopClass: 'h-1! w-px!',
    resourceLaneBottomClass: 'h-1! w-px!',
    resourceColumns: [{ field: 'title', headerContent: heading }],
    resourceColumnHeaderInnerClass: 'font-semibold! truncate',
    resourceCellClass: 'calendar-timeline-cell border-s-0! *:w-full',
    resourceCellInnerClass: 'm-0! flex min-w-0 items-center px-2 text-sm text-record-ink',
    resourceCellContent: ({ resource }) => {
      if (!resource) return null
      const limit = limits.get(resource.id) ?? 1
      return (
        <span className="calendar-assignee calendar-resource flex min-w-0 items-center gap-2"
          style={{ '--parallel-limit': limit } as CSSProperties}>
          <TimelineHandle id={resource.id} />
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: resource.eventColor }} />
          <span className="truncate">{resource.title}</span>
          <span className="sr-only">{text('parallelLimit', { limit: String(limit) })}</span>
        </span>
      )
    },
  }), [drag, text, heading, limits, reserved])
  return (
    <ShellCalendar context={context} today={today} records={records} open={record => {
      if (!reserved.has(record.id)) drag.onOpen(record.id)
    }}
      setup={{ ...setup, options, resourcesForView, initialView: 'mpTimelineHour', timeline: 'mpTimeline', plugin: ganttPlugin, groups: () => timelineGroups('mpTimeline') }} />
  )
}
