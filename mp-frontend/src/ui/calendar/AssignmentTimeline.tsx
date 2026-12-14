import { Button } from '@base-ui/react/button'
import { assignmentOptions, ganttPlugin, workload, type GanttTask, type TaskDragConfig } from '@mp-crm/fullcalendar-gantt'
import { IconChevronDown } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { Hint } from '../Hint'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { taskTimelineOptions, timelineGroups, type CalendarPreviewProps } from './calendar-layouts'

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

type Props = Pick<CalendarPreviewProps, 'context' | 'today' | 'text'> & {
  setup: Pick<CalendarSetup, 'timelineLink' | 'toolbar' | 'hideToolbar'>
  drag: TaskDragConfig & { reportInvalid: (invalid: boolean) => void; onOpen: (id: string) => void }
  people: { id: string; title: string; eventColor: string; order: number }[]
  limits: ReadonlyMap<string, number>
  tasks: readonly GanttTask[]
}

// Resource lanes are Scheduler's own event stacks. Keeping resource IDs stable
// lets Scheduler retain measurements when only a task's dates change.
export function AssignmentTimeline({ context, today, text, setup, drag, tasks, limits, people }: Props) {
  const records = useMemo(() => tasks.flatMap(task =>
    task.assignee && !task.milestone && task.start < task.end
      ? [{ ...task, date: task.start, resourceId: task.assignee, allDay: false }]
      : []), [tasks])
  const counts = useMemo(() => workload(tasks, limits), [tasks, limits])
  const options = useMemo<CalendarSetup['options']>(() => ({
    ...taskTimelineOptions(true), ...assignmentOptions(drag),
    resources: people,
    eventOrder: 'start,position', eventOrderStrict: false,
    eventDidMount: ({ el, event }) => { el.dataset.taskId = event.id },
    resourceLaneClass: 'calendar-timeline-lane [&_.calendar-event]:mx-0! [&_.calendar-event]:my-0.5! [&_.calendar-event]:touch-none',
    resourceLaneTopClass: 'h-1! w-px!',
    resourceLaneBottomClass: 'h-1! w-px!',
    resourceColumns: [
      { field: 'title', headerContent: text('assignee') },
      { field: 'load', width: 104, headerContent: (
        <Hint content={text('loadHint')} trigger={<span>{text('wip')}</span>} />
      ) },
    ],
    resourceColumnHeaderInnerClass: 'font-semibold! truncate',
    resourceCellClass: 'calendar-timeline-cell border-s-0! *:w-full',
    resourceCellInnerClass: 'm-0! flex min-h-10 min-w-0 items-center px-2 text-sm text-record-ink',
    resourceCellContent: ({ resource, field }) => {
      if (!resource) return null
      if (field === 'title') return (
        <span className="flex min-w-0 items-center gap-2">
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: resource.eventColor }} />
          <span className="truncate">{resource.title}</span>
        </span>
      )
      const load = counts.get(resource.id)
      return load && (
        <Hint content={text('loadHint')} trigger={
          <span data-wip={resource.id} className={`rounded-md px-2 py-0.5 text-xs font-medium tabular-nums ${
            load.peak >= load.limit ? 'bg-record-selection/10 text-record-selection' : 'bg-record-header text-record-header-ink'
          }`}>{load.peak} / {load.limit}</span>
        } />
      )
    },
  }), [drag, people, text, counts])
  return (
    <ShellCalendar context={context} today={today} records={records} open={record => drag.onOpen(record.id)}
      setup={{ ...setup, options, initialView: 'ganttHour', timeline: 'gantt', plugin: ganttPlugin, groups: () => timelineGroups('gantt') }} />
  )
}
