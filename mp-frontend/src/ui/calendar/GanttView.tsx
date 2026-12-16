import { Button } from '@base-ui/react/button'
import type { CalendarOptions } from '@fullcalendar/react'
import {
  canReparent, createCapacitySchedule, ganttOptions, ganttPlugin, maxTaskDepth, taskRows,
  type GanttConfig, type GanttTask, type TaskEdit, type TimeAxis, type WorkingHours,
} from '@mp-crm/fullcalendar-gantt'
import '@mp-crm/fullcalendar-gantt/styles.css'
import { IconChevronDown, IconX } from '@tabler/icons-react'
import { memo, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ButtonControl } from '../ActionControls'
import { SwitchControl } from '../ValueControls'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { textClasses } from '../typography'
import { TimelineHandle, TimelineRows, useTimelineOrder } from './TimelineRows'
import { ResourceTimeline, PlanningPane, useResourceView, type Resource, type SharedBooking } from './AssignmentTimeline'
import { createTimelineLink } from './useTimelineViewport'
import {
  resizeGrip, timelineOptions, timelineGroups, type CalendarPreviewProps,
} from './calendar-layouts'

// Keep the task tree and its event source stable during either gesture.
function previewCells() {
  const listeners = new Set<() => void>()
  let changed = new Map<string, GanttTask>()
  return {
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
  task: GanttTask
  assigneeName: (id: string | undefined, proposal?: string) => string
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

function Assignee({ task, assigneeName, preview }: CellProps) {
  const who = useSyncExternalStore(preview.subscribe, () => preview.task(task.id)?.assignee)
  const name = assigneeName(task.assignee, who)
  return <Hint content={name} onlyOverflow hoverable={false} trigger={<span className="truncate">{name}</span>} />
}

const TaskCell = memo(function TaskCell(props: CellProps) {
  const { task, title, parent, field, text } = props
  if (field === 'title') return (
    <Hint content={title} onlyOverflow hoverable={false} trigger={
      <Button type="button" data-record-title="" aria-description={parent ? text('taskTreeKeys') : undefined}
        aria-keyshortcuts={parent ? 'ArrowLeft ArrowRight' : undefined}
        className={`cursor-default truncate text-start link-hover-record-link hover:underline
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
  tasks: readonly GanttTask[], assigneeName: CellProps['assigneeName'], preview: CellProps['preview'], text: CalendarPreviewProps['text'], date: Intl.DateTimeFormat,
): CalendarOptions {
  const byId = new Map<string, GanttTask>(tasks.map(task => [task.id, task]))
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
        <TaskCell task={task} assigneeName={assigneeName} title={resource.title} field={field} parent={parents.has(task.id)}
          text={text} date={date} compact={compact} preview={preview} />
      </>
    },
  }
}

type ResourceCatalog = {
  rows: Resource[]
  limits: ReadonlyMap<string, number>
  hours?: ReadonlyMap<string, WorkingHours>
}

type Panes = { treeOpen: boolean; resourcesOpen: boolean; hidden: string[] }

type Props<T extends GanttTask> = Pick<CalendarPreviewProps, 'context' | 'today' | 'text'> & {
  tasks: readonly T[]
  assigneeName: CellProps['assigneeName']
  open: (id: string) => void
  onPropose: (tasks: readonly T[]) => boolean
  catalog?: ResourceCatalog
  reservations?: readonly SharedBooking[]
  resourceLaneDidMount?: CalendarOptions['resourceLaneDidMount']
  onResourceDates?: CalendarOptions['datesSet']
  enforceCapacity?: boolean
  canAuto?: boolean
  panes?: Panes
  onPanesChange?: (panes: Panes) => void
}

const noBookings: readonly SharedBooking[] = []
const noCapacity: ReadonlyMap<string, number> = new Map()

export function GanttView<T extends GanttTask>({ context, text, today, tasks, assigneeName, open, onPropose,
  catalog, reservations = noBookings, resourceLaneDidMount, onResourceDates, enforceCapacity, canAuto = true,
  panes, onPanesChange }: Props<T>) {
  const combined = !!catalog
  const taskOrder = useTimelineOrder()
  const [timelineLink] = useState(createTimelineLink)
  const [local, setLocal] = useState<Panes>({ treeOpen: true, resourcesOpen: true, hidden: [] })
  const settings = panes ?? local
  const update = onPanesChange ?? setLocal
  const { treeOpen, resourcesOpen, hidden } = settings
  const resourceView = useResourceView({ hidden, setHidden: ids => update({ ...settings, hidden: ids }) })
  const [draft, setDraft] = useState<{ tasks: readonly GanttTask[]; fromResources: boolean }>()
  const [enabled, setAuto] = useState(false)
  const auto = canAuto && enabled
  const snap = useRef<TimeAxis['snapDuration'] | null>(null)
  const [failed, setFailed] = useState(false)
  const [preview] = useState(previewCells)
  const resources = useMemo(() => taskRows(tasks), [tasks])
  const records = useMemo(() => tasks.filter(task => !task.milestone).map(task => ({
    ...task, date: task.start, resourceId: task.id, allDay: false,
  })), [tasks])

  // A partial occupancy projection is useful for display only. Local scheduling
  // with capacity requires a complete set of reservations and work calendars.
  const capacity = enforceCapacity && catalog ? catalog.limits : noCapacity
  const hours = enforceCapacity ? catalog?.hours : undefined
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
      onOpen: open,
      plan: propose,
      onPreview: projectChanges(false),
      onEdit(edit) {
        const next = propose(edit)
        if (!next) return false
        if (next !== tasks && !onPropose(next)) return false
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
        return onPropose(next)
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
        invalid: text(combined && enforceCapacity ? 'noSlot' : 'invalidSchedule'),
      },
    }
    const resourceDrag = {
      tasks, autoSchedule: auto, onSnapChange: config.onSnapChange, plan: propose,
      onOpen: config.onOpen, onEdit: config.onEdit, onPreview: projectChanges(true), reportInvalid: setFailed,
    }
    return { config, date, resourceDrag }
  }, [auto, capacity, combined, context.dark, context.locale, enforceCapacity, hours, onPropose, open, plan, preview, reservations, tasks, text])

  const toolbar = (
    <div className="relative">
      <SwitchControl label={text('autoSchedule')} checked={auto} disabled={!canAuto}
        appearance={{ ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark: context.dark }}
        onCheckedChange={enabled => {
          const next = enabled ? snap.current && plan(null, true, snap.current) : tasks
          setFailed(!next)
          if (!next) return
          if (next !== tasks && !onPropose(next)) return false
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
      resourceLaneDidMount,
      ...taskTable(tasks, assigneeName, preview, text, date),
      resourceLaneClass: 'calendar-timeline-lane [&_.calendar-event]:m-0! [&_.calendar-event]:touch-none',
      resourceLaneTopClass: 'h-1.5! w-px!',
      resourceLaneBottomClass: 'h-1.5! w-px!',
    },
  }), [assigneeName, config, date, preview, resourceLaneDidMount, tasks, text])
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
      return onPropose(next)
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
      <PlanningPane label={text('gantt')} fitRows={!resourcesOpen} expanded={treeOpen} toggle={() => update({ ...settings, treeOpen: !treeOpen })}>
        {gantt}
      </PlanningPane>
      <PlanningPane label={text('assignments')} expanded={resourcesOpen} toggle={() => update({ ...settings, resourcesOpen: !resourcesOpen })}>
        {heading => <ResourceTimeline context={context} today={today} text={text} limits={catalog.limits} resources={catalog.rows} datesSet={onResourceDates}
          view={resourceView}
          drag={resourceDrag} reservations={reservations} tasks={draft?.tasks ?? tasks} setup={{ toolbar, timelineLink, heading, hideTimelineHeader: treeOpen }} />}
      </PlanningPane>
    </div>
  )
}
