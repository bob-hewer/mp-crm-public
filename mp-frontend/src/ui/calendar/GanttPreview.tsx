import { Button } from '@base-ui/react/button'
import type { CalendarOptions } from '@fullcalendar/react'
import { canSchedule, ganttOptions, ganttPlugin, taskRows, type GanttConfig, type GanttTask } from '@mp-crm/fullcalendar-gantt'
import '@mp-crm/fullcalendar-gantt/styles.css'
import { IconChevronDown, IconX } from '@tabler/icons-react'
import { addDays, set } from 'date-fns'
import { useCallback, useMemo, useState } from 'react'
import { ButtonControl } from '../ActionControls'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import { color } from '../order-theme'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { textClasses } from '../typography'
import { timelineGroups, timelineOptions, type CalendarPreviewProps, type CalendarSelection } from './calendar-layouts'

const team = {
  arranger: 'cyan', conductor: 'violet', producer: 'violet', drummer: 'teal', guitarist: 'indigo',
  singer: 'blue', editor: 'rose', soundEngineer: 'cyan', artist: 'orange',
} as const

type Step = Omit<GanttTask, 'id' | 'title' | 'color'> & {
  id: CalendarSelection['name']
  parentId?: CalendarSelection['name']
  assignee: keyof typeof team
}

function project(today: Date): Step[] {
  const at = (hours: number, minutes = 0) => set(today, { hours, minutes })
  const day = (offset: number) => addDays(at(12), offset)
  // Longer stages on both sides keep the same project in view across week and year boundaries.
  return [
    { id: 'preparation', assignee: 'conductor', start: day(-150), end: day(-1), deadline: day(0) },
    { id: 'arrangement', parentId: 'preparation', assignee: 'arranger', start: day(-150), end: day(-24), deadline: day(-18) },
    { id: 'band', parentId: 'preparation', assignee: 'conductor', start: day(-16), end: day(-5), predecessors: ['arrangement'] },
    { id: 'demo', parentId: 'preparation', assignee: 'producer', start: day(-4), end: day(-1), predecessors: ['band'] },
    { id: 'recording', assignee: 'producer', start: at(8), end: at(14, 30), deadline: at(15) },
    { id: 'drums', parentId: 'recording', assignee: 'drummer', start: at(8, 30), end: at(10, 30), predecessors: ['demo'] },
    { id: 'guitars', parentId: 'recording', assignee: 'guitarist', start: at(11, 30), end: at(13, 30), predecessors: ['drums'] },
    { id: 'vocal', parentId: 'recording', assignee: 'singer', start: at(10), end: at(12), deadline: at(13, 30) },
    { id: 'takesReady', parentId: 'recording', assignee: 'editor', start: at(14, 30), end: at(14, 30), milestone: true,
      predecessors: ['guitars', 'vocal'] },
    { id: 'postproduction', assignee: 'editor', start: at(15), end: at(23, 30) },
    { id: 'mixing', parentId: 'postproduction', assignee: 'soundEngineer', start: at(15), end: at(17, 30), deadline: at(19),
      predecessors: ['takesReady'] },
    { id: 'review', parentId: 'postproduction', assignee: 'producer', start: at(18, 30), end: at(19, 30), predecessors: ['mixing'] },
    { id: 'mastering', parentId: 'postproduction', assignee: 'editor', start: at(20), end: at(22), deadline: at(23),
      predecessors: ['review'] },
    { id: 'masterReady', parentId: 'postproduction', assignee: 'soundEngineer', start: at(23, 30), end: at(23, 30), milestone: true,
      predecessors: ['mastering'] },
    { id: 'release', assignee: 'producer', start: day(1), end: day(150), deadline: day(180) },
    { id: 'artwork', parentId: 'release', assignee: 'artist', start: day(1), end: day(5), predecessors: ['masterReady'] },
    { id: 'video', parentId: 'release', assignee: 'editor', start: day(7), end: day(23), predecessors: ['artwork'] },
    { id: 'videoEditing', parentId: 'video', assignee: 'editor', start: day(10), end: day(20), deadline: day(22) },
    { id: 'colorGrade', parentId: 'videoEditing', assignee: 'artist', start: day(16), end: day(18), deadline: day(19) },
    { id: 'promotion', parentId: 'release', assignee: 'producer', start: day(31), end: day(150), deadline: day(175),
      predecessors: ['video'] },
  ]
}

function taskTable(
  tasks: readonly Step[], text: CalendarPreviewProps['text'], date: Intl.DateTimeFormat,
): CalendarOptions {
  const byId = new Map<string, Step>(tasks.map(task => [task.id, task]))
  const parents = new Set<string | undefined>(tasks.map(task => task.parentId))
  const compact = new Intl.DateTimeFormat(date.resolvedOptions().locale, {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return {
    resourceColumnsWidth: '38%',
    resourceColumns: [
      { field: 'title', headerContent: text('tasks'), width: 204 },
      { field: 'assignee', headerContent: text('assignee'), width: 136 },
      { field: 'end', headerContent: text('due'), width: 104 },
    ],
    resourceColumnHeaderInnerClass: 'font-semibold! truncate',
    resourceCellClass: 'calendar-timeline-cell cursor-pointer border-s-0! *:w-full',
    resourceCellInnerClass: `m-0! flex h-10 min-w-0 items-center text-record-ink ${textClasses('body', 'sm')}`,
    resourceIndentClass: 'ms-0! me-1! justify-center',
    resourceExpanderClass: 'calendar-stage-expander h-control-xs w-icon-md items-center justify-center text-record-header-ink',
    resourceExpanderContent: ({ isExpanded }) => (
      <IconChevronDown aria-hidden data-expanded={isExpanded} className={`size-icon-sm motion-safe:transition-transform ${isExpanded ? '' : '-rotate-90'}`} />
    ),
    resourceCellContent: ({ resource, field }) => {
      if (!resource) return null
      const task = byId.get(resource.id)
      if (!task) return null
      const title = resource.title
      const parent = parents.has(task.id)
      if (field === 'title') return (
        <Hint content={title} onlyOverflow hoverable={false} trigger={
          <Button type="button" aria-description={parent ? text('taskTreeKeys') : undefined}
            aria-keyshortcuts={parent ? 'ArrowLeft ArrowRight' : undefined}
            className={`cursor-pointer truncate text-start hover:text-record-link hover:underline
              focus-visible:outline-record-selection ${parent ? 'font-semibold' : ''}`}
            onKeyDown={event => {
              if (!parent || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
              // Delegate disclosure to Scheduler so its row positions stay authoritative.
              event.preventDefault()
              event.stopPropagation()
              const toggle = event.currentTarget.closest('[role="rowheader"]')
                ?.querySelector<HTMLElement>('.calendar-stage-expander')
              const expanded = !!toggle?.querySelector('[data-expanded="true"]')
              if (expanded === (event.key === 'ArrowLeft')) toggle?.click()
            }}>{title}</Button>
        } />
      )
      if (field === 'assignee') {
        const name = text(task.assignee)
        return <Hint content={name} onlyOverflow hoverable={false} trigger={<span className="truncate">{name}</span>} />
      }
      // The end follows moves and resizes. The deadline is a separate, fixed point.
      return (
        <Hint content={date.format(task.end)} hoverable={false} trigger={
          <time className="truncate tabular-nums" dateTime={task.end.toISOString()}>{compact.format(task.end)}</time>
        } />
      )
    },
  }
}

export function GanttPreview({ context, text, today, open }: CalendarPreviewProps) {
  const initial = useMemo(() => project(today), [today])
  const [steps, setSteps] = useState(initial)
  // Only dates and links are editable. A new resources array would reset the
  // Scheduler's data source on every drag, even though its tree stays intact.
  const resources = useMemo(() => taskRows(initial.map(({ id, parentId }) => ({
    id, parentId, title: text(id),
  }))), [initial, text])
  const tasks = useMemo(() => steps.map(step => ({
    ...step, title: text(step.id), color: color({ palette: team[step.assignee], shade: '500' }),
  })), [steps, text])
  const records = useMemo(() => tasks.filter(task => !task.milestone).map(task => ({
    ...task, date: task.start, resourceId: task.id, allDay: false,
  })), [tasks])

  const show = useCallback((id: string) => {
    const task = tasks.find(item => item.id === id)
    if (task) open({ ...task, name: task.id, date: task.start, allDay: false })
  }, [tasks, open])
  const move = useCallback((id: string, start: Date, end = start) => {
    setSteps(rows => rows.map(row => row.id === id ? { ...row, start, end } : row))
  }, [])

  const setup = useMemo<CalendarSetup>(() => {
    const date = new Intl.DateTimeFormat(context.locale, { dateStyle: 'medium', timeStyle: 'short', hour12: false })
    const config: GanttConfig = {
      tasks, onOpen: show, onMoveMilestone: move,
      onMoveDeadline: (id, deadline) => {
        setSteps(rows => rows.map(row => row.id === id ? { ...row, deadline } : row))
      },
      onToggleDependency: (from, to) => {
        setSteps(rows => rows.map(row => {
          if (row.id !== to) return row
          const previous = row.predecessors ?? []
          const predecessors = previous.includes(from) ? previous.filter(id => id !== from) : [...previous, from]
          return { ...row, predecessors }
        }))
      },
      renderRemove: (label, remove) => (
        <Hint content={label} hoverable={false} trigger={
          <ButtonControl label={label} iconOnly leading={<IconX />} onClick={remove}
            appearance={{ ...defaultAppearance, dark: context.dark, size: 'xs', tone: 'content', variant: 'subtle' }} />
        } />
      ),
      labels: {
        dependency: (from, to) => text('dependencyLabel', { from, to }),
        milestone: title => text('milestoneLabel', { title }),
        deadline: (title, when) => text('deadlineLabel', { title, date: date.format(when) }),
        start: title => text('dependencyStart', { title }),
        finish: title => text('dependencyFinish', { title }),
        remove: (from, to) => text('removeDependency', { from, to }),
        invalid: text('invalidSchedule'),
      },
    }
    return {
      plugin: ganttPlugin,
      initialView: 'ganttHour',
      timeline: 'gantt',
      rowDates: new Map(tasks.map(task => [task.id, new Date((+task.start + +task.end) / 2)])),
      groups: () => timelineGroups('gantt'),
      options: {
        ...timelineOptions('gantt'), ...ganttOptions(config),
        ...taskTable(tasks, text, date),
        resources, resourceOrder: 'order',
        expandRows: false, displayEventTime: false,
        eventResourceEditable: false,
        eventAllow: (range, event) => !!event && canSchedule(tasks, event.id, range.start, range.end),
        eventInnerClass: 'calendar-event-inner calendar-gantt-bar',
        resourceLaneClass: 'calendar-timeline-lane [&_.calendar-event]:m-0!',
        resourceLaneTopClass: 'h-1.5!',
        resourceLaneBottomClass: 'h-1.5!',
      },
    }
  }, [context.locale, context.dark, tasks, resources, text, show, move])

  return (
    <ShellCalendar context={context} today={today} setup={setup} records={records} open={record => show(record.id)}
      onReschedule={(id, range) => move(id, range.date, range.end)} />
  )
}
