import { canSchedule, ganttOptions, ganttPlugin, type GanttConfig, type GanttTask } from '@mp-crm/fullcalendar-gantt'
import '@mp-crm/fullcalendar-gantt/styles.css'
import { IconX } from '@tabler/icons-react'
import { addDays, set } from 'date-fns'
import { useCallback, useMemo, useState } from 'react'
import { ButtonControl } from '../ActionControls'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import { color } from '../order-theme'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import {
  studioLabel, studios, timeline, timelineGroups, type CalendarPreviewProps, type CalendarSelection,
} from './calendar-layouts'

type Step = Omit<GanttTask, 'id' | 'title' | 'color'> & {
  id: CalendarSelection['name']
  room: CalendarSelection['room']
}

function project(today: Date): Step[] {
  const at = (hours: number, minutes = 0) => set(today, { hours, minutes })
  const day = (offset: number) => addDays(at(12), offset)
  // Longer stages on both sides keep the same project in view across week and year boundaries.
  return [
    { id: 'arrangement', room: 'mix', start: day(-150), end: day(-24), deadline: day(-18) },
    { id: 'band', room: 'rehearsal', start: day(-16), end: day(-5), predecessors: ['arrangement'] },
    { id: 'demo', room: 'studioA', start: day(-4), end: day(-1), predecessors: ['band'] },
    { id: 'drums', room: 'studioB', start: at(8, 30), end: at(10, 30), predecessors: ['demo'] },
    { id: 'guitars', room: 'rehearsal', start: at(11, 30), end: at(13, 30), predecessors: ['drums'] },
    { id: 'vocal', room: 'studioA', start: at(10), end: at(12), deadline: at(13, 30) },
    { id: 'takesReady', room: 'production', start: at(14, 30), end: at(14, 30), milestone: true,
      predecessors: ['guitars', 'vocal'] },
    { id: 'mixing', room: 'mix', start: at(15), end: at(17, 30), deadline: at(19), predecessors: ['takesReady'] },
    { id: 'review', room: 'hall', start: at(18, 30), end: at(19, 30), predecessors: ['mixing'] },
    { id: 'mastering', room: 'production', start: at(20), end: at(22), deadline: at(23), predecessors: ['review'] },
    { id: 'masterReady', room: 'mix', start: at(23, 30), end: at(23, 30), milestone: true, predecessors: ['mastering'] },
    { id: 'artwork', room: 'production', start: day(1), end: day(5), predecessors: ['masterReady'] },
    { id: 'video', room: 'hall', start: day(7), end: day(23), predecessors: ['artwork'] },
    { id: 'promotion', room: 'production', start: day(31), end: day(150), deadline: day(175), predecessors: ['video'] },
  ]
}

export function GanttPreview({ context, text, today, open }: CalendarPreviewProps) {
  const [steps, setSteps] = useState(() => project(today))
  const tasks = useMemo(() => steps.map(step => ({
    ...step, title: text(step.id), color: color({ palette: studios[step.room], shade: '500' }),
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
      initialView: 'ganttDay',
      groups: () => timelineGroups('gantt'),
      options: {
        ...timeline, ...ganttOptions(config),
        views: {
          ganttDay: { ...timeline.views.resourceTimelineDay, displayEventTime: false },
          ganttWeek: timeline.views.resourceTimelineWeek,
          ganttMonth: timeline.views.resourceTimelineMonth,
          ganttYear: timeline.views.resourceTimelineYear,
        },
        expandRows: false, displayEventTime: false,
        eventResourceEditable: false,
        eventAllow: (range, event) => !!event && canSchedule(tasks, event.id, range.start, range.end),
        eventInnerClass: 'calendar-event-inner calendar-gantt-bar',
        resourceColumnsWidth: 184,
        resourceColumnHeaderContent: text('tasks'),
        resourceCellInnerClass: 'my-0! flex h-13 min-w-0 items-center',
        // Match the theme's bottom lane gutter to center event endpoints on the row.
        resourceLaneTopClass: 'h-3',
        resourceLaneBottomClass: 'h-3',
        resourceCellContent: ({ resource }) => resource && studioLabel(resource, resource.extendedProps.room),
        resourceOrder: 'order',
        // FullCalendar's event filter would drop milestones and rows with only a visible deadline.
        refetchResourcesOnNavigate: true,
        resources: ({ start, end }, done) => {
          const visible = tasks.filter(task => {
            if (!start || !end) return true
            if (task.start >= end) return false
            if (task.deadline && task.deadline >= start) return true
            return task.milestone ? task.start >= start : task.end > start
          })
          done(visible.map(({ id, title, room, color }, order) => ({
            id, title, order, eventColor: color, room: text(room),
          })))
        },
      },
    }
  }, [context.locale, context.dark, tasks, text, show, move])

  return (
    <ShellCalendar context={context} today={today} setup={setup} records={records} open={record => show(record.id)}
      onReschedule={(id, range) => move(id, range.date, range.end)} />
  )
}
