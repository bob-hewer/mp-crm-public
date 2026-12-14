import { Button } from '@base-ui/react/button'
import type { CalendarOptions } from '@fullcalendar/react'
import {
  canReparent, createCapacitySchedule, ganttOptions, ganttPlugin, maxTaskDepth, taskRows,
  type GanttConfig, type GanttTask, type TaskEdit, type TimeAxis,
} from '@mp-crm/fullcalendar-gantt'
import '@mp-crm/fullcalendar-gantt/styles.css'
import { IconChevronDown, IconX } from '@tabler/icons-react'
import { addDays, set } from 'date-fns'
import { memo, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ButtonControl } from '../ActionControls'
import { SwitchControl } from '../ValueControls'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { textClasses } from '../typography'
import { TimelineHandle, TimelineRows, useTimelineOrder } from './TimelineRows'
import { ResourceTimeline, PlanningPane, useResourceView, type SharedBooking } from './AssignmentTimeline'
import { isAssignee, previewResources, type team } from './sample-resources'
import { createTimelineLink } from './useTimelineViewport'
import {
  resizeGrip, taskColor, timelineOptions, timelineGroups,
  type CalendarPreviewProps, type CalendarSelection, type TaskAppearance,
} from './calendar-layouts'

export type PlanningAssignments = readonly { task: string; resource: string; suffix: string }[]

type Sample = Omit<GanttTask, 'id' | 'title' | 'color'> & TaskAppearance & {
  id: CalendarSelection['name']
  assignee: keyof typeof team
}

type Step = Omit<GanttTask, 'title' | 'color'> & TaskAppearance & {
  name: CalendarSelection['name']
  suffix?: string
  assignee: string
}

function project(today: Date, assignments?: PlanningAssignments): Step[] {
  const at = (hours: number, minutes = 0) => set(today, { hours, minutes })
  const day = (offset: number) => addDays(at(12), offset)
  // Longer stages on both sides keep the same project in view across week and year boundaries.
  const sample: Sample[] = [
    { id: 'preparation', board: 'recording', assignee: 'conductor', start: day(-150), end: day(-1), deadline: day(0) },
    { id: 'arrangement', board: 'recording', parentId: 'preparation', assignee: 'arranger', start: day(-150), end: day(-24), deadline: day(-18) },
    { id: 'band', board: 'recording', parentId: 'preparation', assignee: 'conductor', start: day(-16), end: day(-5), predecessors: ['arrangement'] },
    { id: 'demo', board: 'recording', parentId: 'preparation', assignee: 'producer', start: day(-4), end: day(-1), predecessors: ['band'] },
    { id: 'recording', board: 'recording', assignee: 'producer', start: at(8), end: at(14, 30), deadline: at(17) },
    { id: 'drums', board: 'recording', parentId: 'recording', assignee: 'drummer', start: at(8, 30), end: at(10, 30), predecessors: ['demo'] },
    { id: 'guitars', board: 'recording', palette: 'cyan', parentId: 'recording', assignee: 'guitarist', start: at(11, 30), end: at(13, 30), predecessors: ['drums'] },
    { id: 'vocal', board: 'recording', palette: 'rose', parentId: 'recording', assignee: 'singer', start: at(10), end: at(12), deadline: at(13, 30) },
    { id: 'takesReady', board: 'recording', parentId: 'recording', assignee: 'editor', start: at(14, 30), end: at(14, 30), milestone: true,
      predecessors: ['guitars', 'vocal'] },
    { id: 'postproduction', board: 'postproduction', assignee: 'editor', start: at(15), end: at(23, 30) },
    { id: 'mixing', board: 'postproduction', parentId: 'postproduction', assignee: 'soundEngineer', start: at(15), end: at(17, 30), deadline: at(19),
      predecessors: ['takesReady'] },
    { id: 'review', board: 'postproduction', parentId: 'postproduction', assignee: 'producer', additionalResourceIds: ['studioA', 'recorder'],
      start: at(18, 30), end: at(19, 30), predecessors: ['mixing'] },
    { id: 'mastering', board: 'postproduction', parentId: 'postproduction', assignee: 'editor', start: at(20), end: at(22), deadline: at(23),
      predecessors: ['review'] },
    { id: 'masterReady', board: 'postproduction', parentId: 'postproduction', assignee: 'soundEngineer', start: at(23, 30), end: at(23, 30), milestone: true,
      predecessors: ['mastering'] },
    { id: 'release', board: 'release', assignee: 'producer', start: day(1), end: day(150), deadline: day(180) },
    { id: 'artwork', board: 'release', parentId: 'release', assignee: 'artist', start: day(1), end: day(5), predecessors: ['masterReady'] },
    { id: 'video', board: 'release', parentId: 'release', assignee: 'editor', start: day(7), end: day(23), predecessors: ['artwork'] },
    { id: 'videoEditing', board: 'release', parentId: 'video', assignee: 'editor', start: day(10), end: day(20), deadline: day(22) },
    { id: 'colorGrade', board: 'release', parentId: 'videoEditing', assignee: 'artist', start: day(16), end: day(18), deadline: day(19) },
    { id: 'promotion', board: 'release', parentId: 'release', assignee: 'producer', start: day(31), end: day(150), deadline: day(175),
      predecessors: ['video'] },
  ]
  const steps: Step[] = sample.map(task => ({ ...task, name: task.id }))
  if (assignments?.length) {
    const { start, end, board, palette } = sample.find(task => task.id === 'guitars')!
    for (const { task, resource, suffix } of assignments) {
      steps.push({ id: task, name: 'guitars', suffix, board, palette, assignee: resource, start, end })
    }
  }
  return steps
}

function projectResources(text: CalendarPreviewProps['text'], today: Date, assignments?: PlanningAssignments) {
  const catalog = previewResources(text, today, 'people')
  if (!assignments?.length) return catalog
  const template = catalog.rows.find(row => row.id === 'guitarist')!
  const category = { id: 'sessions', title: text('guitars') }
  const rows = assignments.map(({ resource: id, suffix }) => {
    catalog.limits.set(id, template.limit)
    catalog.hours.set(id, template.hours)
    return { ...template, category, id, title: template.title + suffix }
  })
  return { ...catalog, rows: [...catalog.rows, ...rows] }
}

// Keep the task tree and its event source stable during either gesture.
function previewCells(assignments?: PlanningAssignments) {
  const suffixes = new Map(assignments?.map(row => [row.resource, row.suffix]))
  const listeners = new Set<() => void>()
  let changed = new Map<string, GanttTask>()
  return {
    owner(current: string, proposal?: string) {
      const id = proposal && (isAssignee(proposal) || suffixes.has(proposal)) ? proposal : current
      return isAssignee(id) ? { assignee: id, resourceSuffix: '' } :
        { assignee: 'guitarist' as const, resourceSuffix: suffixes.get(id) ?? '' }
    },
    task: (id: string) => changed.get(id),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    show(tasks: readonly GanttTask[]) {
      changed = new Map(tasks.map(t => [t.id, t]))
      for (const listener of listeners) listener()
    },
  }
}

type CellProps = {
  task: Step
  title: string
  parent: boolean
  field?: string
  text: CalendarPreviewProps['text']
  date: Intl.DateTimeFormat
  compact: Intl.DateTimeFormat
  preview: ReturnType<typeof previewCells>
}

const Finish = memo(function Finish({ task, date, compact, preview }: CellProps) {
  const end = useSyncExternalStore(preview.subscribe, () => preview.task(task.id)?.end ?? task.end)
  return (
    <Hint content={date.format(end)} hoverable={false} trigger={
      <time className="truncate tabular-nums" dateTime={end.toISOString()}>{compact.format(end)}</time>
    } />
  )
})

function Assignee({ task, text, preview }: CellProps) {
  const who = useSyncExternalStore(preview.subscribe, () => preview.task(task.id)?.assignee)
  const { assignee, resourceSuffix } = preview.owner(task.assignee, who)
  const name = text(assignee) + resourceSuffix
  return <Hint content={name} onlyOverflow hoverable={false} trigger={<span className="truncate">{name}</span>} />
}

const TaskCell = memo(function TaskCell(props: CellProps) {
  const { task, title, parent, field, text } = props
  if (field === 'title') return (
    <Hint content={title} onlyOverflow hoverable={false} trigger={
      <Button type="button" data-record-title="" aria-description={parent ? text('taskTreeKeys') : undefined}
        aria-keyshortcuts={parent ? 'ArrowLeft ArrowRight' : undefined}
        className={`cursor-default truncate text-start hover:text-record-link hover:underline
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
  if (field === 'assignee') return <Assignee {...props} />
  return <Finish {...props} />
})

function taskTable(
  tasks: readonly Step[], preview: CellProps['preview'], text: CalendarPreviewProps['text'], date: Intl.DateTimeFormat,
): CalendarOptions {
  const byId = new Map<string, Step>(tasks.map(task => [task.id, task]))
  const parents = new Set<string | undefined>(tasks.map(task => task.parentId))
  const compact = new Intl.DateTimeFormat(date.resolvedOptions().locale, {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return {
    resourceColumns: [
      { field: 'title', headerContent: text('tasks'), width: 204 },
      { field: 'assignee', headerContent: text('assignee'), width: 136 },
      { field: 'end', headerContent: text('due'), width: 104 },
    ],
    resourceColumnHeaderInnerClass: 'font-semibold! truncate',
    resourceCellClass: 'calendar-timeline-cell border-s-0! *:w-full',
    resourceCellInnerClass: `m-0! flex h-10 min-w-0 items-center text-record-ink ${textClasses('body', 'sm')}`,
    // Reserve the first expander before Scheduler measures it. A zero-width
    // indent would resize the observed title again in the same frame.
    resourceIndentClass: 'ms-0! me-1! min-w-icon-md justify-center',
    resourceExpanderClass: 'calendar-stage-expander h-control-xs w-icon-md items-center justify-center text-record-header-ink',
    resourceExpanderContent: ({ isExpanded }) => (
      <IconChevronDown aria-hidden data-expanded={isExpanded} className={`size-icon-sm motion-safe:transition-transform ${isExpanded ? '' : '-rotate-90'}`} />
    ),
    resourceCellContent: ({ resource, field }) => {
      const task = resource && byId.get(resource.id)
      return task && <>
        {field === 'title' && <TimelineHandle id={resource.id} />}
        <TaskCell task={task} title={resource.title} field={field} parent={parents.has(task.id)}
          text={text} date={date} compact={compact} preview={preview} />
      </>
    },
  }
}

export function GanttPreview({ context, text, today, open, combined = false, assignments }: CalendarPreviewProps & {
  combined?: boolean; assignments?: PlanningAssignments
}) {
  const taskOrder = useTimelineOrder()
  const resourceView = useResourceView()
  const [timelineLink] = useState(createTimelineLink)
  const firstView = useRef(true)
  const [treeOpen, setTreeOpen] = useState(true)
  const [resourcesOpen, setResourcesOpen] = useState(true)
  const [draft, setDraft] = useState<{ tasks: readonly GanttTask[]; fromResources: boolean }>()
  const catalog = useMemo(() => combined ? projectResources(text, today, assignments) : undefined, [combined, text, today, assignments])
  const hours = catalog?.hours
  const reservations = useMemo<SharedBooking[]>(() => {
    if (!combined) return []
    const at = (hours: number, minutes = 0) => set(today, { hours, minutes })
    return [
      { id: 'broadcast/podcast', color: taskColor({ board: 'broadcasts' }), title: text('otherBroadcast', { title: text('podcast') }),
        assignee: 'producer', start: at(8, 30), end: at(11) },
      { id: 'broadcast/voiceover', color: taskColor({ board: 'broadcasts' }), title: text('otherBroadcast', { title: text('voiceover') }),
        assignee: 'singer', start: at(18), end: at(21) },
    ]
  }, [combined, text, today])
  const [steps, setSteps] = useState<readonly Step[]>(() => project(today, assignments))
  const [auto, setAuto] = useState(false)
  const snap = useRef<TimeAxis['snapDuration'] | null>(null)
  const [failed, setFailed] = useState(false)
  const [preview] = useState(() => previewCells(assignments))
  const tasks = useMemo(() => steps.map(step => ({
    ...step, title: text(step.name) + (step.suffix ?? ''), color: taskColor(step),
  })), [steps, text])
  const resources = useMemo(() => taskRows(tasks), [tasks])
  const records = useMemo(() => tasks.filter(task => !task.milestone).map(task => ({
    ...task, date: task.start, resourceId: task.id, allDay: false,
  })), [tasks])

  const capacity = useMemo(() => catalog?.limits ?? new Map<string, number>(), [catalog])
  const plan = useMemo(() => createCapacitySchedule(tasks, capacity, reservations, hours), [tasks, capacity, reservations, hours])
  const { config, date, resourceDrag } = useMemo(() => {
    const date = new Intl.DateTimeFormat(context.locale, { dateStyle: 'medium', timeStyle: 'short', hour12: false })
    const propose = (edit: TaskEdit) => snap.current && plan(edit, auto, snap.current)
    function projectChanges(fromResources: boolean) {
      return (changes: readonly GanttTask[], proposal?: readonly GanttTask[]) => {
        preview.show(changes)
        if (!combined) return
        if (!proposal) return setDraft(undefined)
        setDraft({ tasks: proposal, fromResources })
      }
    }
    const config: GanttConfig = {
      tasks, autoSchedule: auto,
      onSnapChange(duration) { snap.current = duration },
      onOpen(id) {
        const task = tasks.find(item => item.id === id)
        if (task) open({ ...task, ...preview.owner(task.assignee), date: task.start, allDay: false, extraFields: catalog?.extraFields(task) })
      },
      plan: propose,
      onPreview: projectChanges(false),
      onEdit(edit) {
        const next = propose(edit)
        if (!next) return false
        if (next !== tasks) setSteps(next)
        setFailed(false)
        return true
      },
      onToggleDependency(from, to) {
        const linked = tasks.map(row => {
          if (row.id !== to) return row
          const previous = row.predecessors ?? []
          const predecessors = previous.includes(from) ? previous.filter(id => id !== from) : [...previous, from]
          return { ...row, predecessors }
        })
        const next = auto ? snap.current && createCapacitySchedule(linked, capacity, reservations, hours)(null, true, snap.current) : linked
        if (!next) return false
        setFailed(false)
        setSteps(next)
        return true
      },
      renderBar: task => (
        <span className="calendar-gantt-bar">
          <span className={resizeGrip + ' start-0!'} />
          <span className="calendar-event-content block min-w-0 text-xs leading-4">
            <span className="calendar-event-title block truncate">{task.title}</span>
          </span>
          <span className={resizeGrip + ' end-0!'} />
        </span>
      ),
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
        invalid: text(combined ? 'noSlot' : 'invalidSchedule'),
      },
    }
    const resourceDrag = {
      tasks, autoSchedule: auto, onSnapChange: config.onSnapChange, plan: propose,
      onOpen: config.onOpen, onEdit: config.onEdit, onPreview: projectChanges(true), reportInvalid: setFailed,
    }
    return { config, date, resourceDrag }
  }, [auto, capacity, catalog, combined, context.dark, context.locale, hours, open, plan, preview, reservations, tasks, text])

  const toolbar = (
    <div className="relative">
      <SwitchControl label={text('autoSchedule')} checked={auto}
        appearance={{ ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark: context.dark }}
        onCheckedChange={enabled => {
          const next = enabled ? snap.current && plan(null, true, snap.current) : tasks
          setFailed(!next)
          if (!next) return
          if (next !== tasks) setSteps(next)
          setAuto(enabled)
        }} />
      {failed && <span role="alert" className="absolute start-0 top-full z-10 rounded-md border border-danger bg-danger-surface p-2 text-sm text-danger">
        {config.labels.invalid}
      </span>}
    </div>
  )
  const externalPreview = draft?.fromResources ? draft.tasks : undefined
  const tree = useMemo<CalendarSetup>(() => ({
    plugin: ganttPlugin,
    initialView: 'ganttHour',
    timeline: 'gantt',
    rowDates: new Map(tasks.map(task => [task.id, new Date((+task.start + +task.end) / 2)])),
    groups: () => timelineGroups('gantt'),
    options: {
      ...timelineOptions('gantt'), ...ganttOptions(config),
      // Start the paired demo on today's recording session alongside its assignees.
      resourceLaneDidMount({ el, resource }) {
        if (!combined || !firstView.current || resource.id !== 'recording') return
        requestAnimationFrame(() => {
          const body = el.closest<HTMLElement>('[data-timeline-canvas=body]')
          if (!body?.isConnected || !firstView.current) return
          firstView.current = false
          body.parentElement!.scrollTop = el.getBoundingClientRect().top - body.getBoundingClientRect().top
        })
      },
      ...taskTable(tasks, preview, text, date),
      resourceLaneClass: 'calendar-timeline-lane [&_.calendar-event]:m-0! [&_.calendar-event]:touch-none',
      resourceLaneTopClass: 'h-1.5! w-px!',
      resourceLaneBottomClass: 'h-1.5! w-px!',
    },
  }), [combined, config, date, preview, tasks, text])
  const options = useMemo(() => externalPreview
    ? { ...tree.options, ...ganttOptions({ ...config, externalPreview }) }
    : tree.options, [tree.options, config, externalPreview])

  const hierarchy = {
    maxDepth: maxTaskDepth - 1,
    canNest: (id: string, parent: string) => canReparent(tasks, id, parent),
    reparent(id: string, parentId?: string) {
      const parent = tasks.find(task => task.id === parentId)
      if (!canReparent(tasks, id, parentId)) return false
      const moved = tasks.map(task => task.id === id ? { ...task, parentId: parent?.id } : task)
      const next = auto ? snap.current && createCapacitySchedule(moved, capacity, reservations, hours)(null, true, snap.current) : moved
      setFailed(!next)
      if (!next) return false
      setSteps(next)
      return true
    },
  }
  const gantt = (heading?: CalendarSetup['heading']) => (
    <TimelineRows rows={resources} order={taskOrder} hierarchy={hierarchy}>
      {rows => <ShellCalendar context={context} today={today} records={records} open={record => config.onOpen(record.id)}
        setup={{ ...tree, options: { ...options, resources: rows }, toolbar, heading, timelineLink: combined ? timelineLink : undefined }} />}
    </TimelineRows>
  )
  if (!catalog) return gantt()

  return (
    <div className="flex min-h-64 flex-1 flex-col gap-2">
      <PlanningPane label={text('gantt')} fitRows={!resourcesOpen} expanded={treeOpen} toggle={() => setTreeOpen(value => !value)}>
        {gantt}
      </PlanningPane>
      <PlanningPane label={text('assignments')} expanded={resourcesOpen} toggle={() => setResourcesOpen(value => !value)}>
        {heading => <ResourceTimeline context={context} today={today} text={text} limits={capacity} resources={catalog.rows}
          view={resourceView}
          drag={resourceDrag} reservations={reservations} tasks={draft?.tasks ?? tasks} setup={{ toolbar, timelineLink, heading, hideTimelineHeader: treeOpen }} />}
      </PlanningPane>
    </div>
  )
}
