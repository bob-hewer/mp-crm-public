import { Button } from '@base-ui/react/button'
import { Popover } from '@base-ui/react/popover'
import { assignmentOptions, ganttPlugin, taskResourceIds, type GanttTask, type Reservation, type ResourceDragConfig, type WorkingHours } from '@mp-crm/fullcalendar-gantt'
import { IconChevronDown, IconFilter } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ButtonControl } from '../ActionControls'
import { CheckboxControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { ShellCalendar, type CalendarSetup } from '../shell/ShellCalendar'
import { TimelineHandle, TimelineRows, useTimelineOrder } from './TimelineRows'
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

export type Resource = {
  id: string
  title: string
  category: { id: string; title: string }
  eventColor: string
  hours?: WorkingHours
}

const groupBy = (row: Resource) => row.category.id

export function useResourceView(filters?: { hidden: readonly string[]; setHidden: (ids: string[]) => void }) {
  const order = useTimelineOrder()
  const [hidden, setHidden] = useState<readonly string[]>([])
  return { order, ...(filters ?? { hidden, setHidden }) }
}

type Props = Pick<CalendarPreviewProps, 'context' | 'today' | 'text'> & {
  view: ReturnType<typeof useResourceView>
  setup?: Pick<CalendarSetup, 'timelineLink' | 'toolbar' | 'hideTimelineHeader' | 'heading'>
  drag: ResourceDragConfig & { onOpen: (id: string) => void }
  resources: Resource[]
  limits: ReadonlyMap<string, number>
  reservations?: readonly SharedBooking[]
  datesSet?: CalendarSetup['options']['datesSet']
  tasks: readonly (GanttTask & { allDay?: boolean })[]
}

const emptyBookings: SharedBooking[] = []

type CategoryProps = Pick<Props, 'view' | 'context' | 'text'> & { categories: ReadonlyMap<string, string> }

function CategoryFilter({ view: { hidden, setHidden }, categories, context, text }: CategoryProps) {
  const portal = useContext(ControlPortalContext)
  const appearance = { ...defaultAppearance, dark: context.dark, size: 'sm', fontSize: 'sm', tone: 'content', variant: 'ghost' } as const
  const entries = Array.from(categories)
  const filtered = entries.some(([id]) => hidden.includes(id))
  return (
    <Popover.Root>
      <Popover.Trigger render={<ButtonControl label={text('categories')} leading={<IconFilter />}
        appearance={filtered ? { ...appearance, tone: 'accent', variant: 'soft' } : appearance} />} />
      <Popover.Portal container={portal}>
        <Popover.Positioner align="start" sideOffset={4} className="z-20">
          <Popover.Popup aria-label={text('categories')}
            className={`grid min-w-44 max-h-(--available-height) max-w-(--available-width) gap-0.5 overflow-auto rounded-lg p-1 outline-none ${popupSurface}`}>
            {entries.map(([id, title]) => (
              <CheckboxControl key={id} appearance={{ ...appearance, tone: 'accent', variant: 'none' }} checked={!hidden.includes(id)} label={title}
                onCheckedChange={checked => setHidden(checked ? hidden.filter(key => key !== id) : [...hidden, id])} />
            ))}
            <div className="flex gap-1 border-t border-record-divider pt-1">
              <ButtonControl label={text('showCategories')} appearance={appearance} disabled={!filtered} onClick={() => setHidden([])} />
              <ButtonControl label={text('hideCategories')} appearance={appearance} disabled={entries.every(([id]) => hidden.includes(id))}
                onClick={() => setHidden(entries.map(([id]) => id))} />
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function ResourceTimeline(props: Props) {
  const { resources, view, text, context, setup, drag } = props
  const categories = useMemo(() => new Map(resources.map(({ category }) => [category.id, category.title])), [resources])
  const groupedDrag = useMemo(() => ({
    ...drag, categoryByResource: new Map(resources.map(row => [row.id, groupBy(row)])),
  }), [drag, resources])
  const heading = <>
    {setup?.heading}
    <CategoryFilter categories={categories} view={view} text={text} context={context} />
    {categories.size > 0 && [...categories.keys()].every(id => view.hidden.includes(id)) &&
      <span role="status" className="px-2 text-sm text-muted">{text('hiddenCategories')}</span>}
  </>
  return (
    <TimelineRows rows={resources} order={view.order} groupBy={groupBy}>
      {rows => <ResourceTable {...props} resources={rows} categories={categories} drag={groupedDrag} setup={{ ...setup, heading }} />}
    </TimelineRows>
  )
}

function ResourceTable({ context, today, text, setup, view, categories, drag, tasks, limits, resources, reservations = emptyBookings, datesSet }: Props & CategoryProps) {
  const fixed = useMemo(() => reservations.flatMap(entry =>
    !entry.milestone && entry.start < entry.end
      ? [{ ...entry, id: 'reserved:' + entry.id, date: entry.start, resourceIds: taskResourceIds(entry), allDay: false }]
      : []), [reservations])
  const reserved = useMemo(() => new Set(fixed.map(entry => entry.id)), [fixed])
  const records = useMemo(() => [
    ...tasks.flatMap(task => !task.milestone && task.start < task.end
      ? [{ ...task, date: task.start, resourceIds: taskResourceIds(task), allDay: task.allDay ?? false }]
      : []),
    ...fixed,
  ], [tasks, fixed])
  // Preserve Scheduler's row measurements when only event dates change.
  // Filter the projection only. Keep the full order, shift and capacity data for hidden resources.
  const resourcesForView = useMemo(() => timelineResources(resources.flatMap((row, order) =>
    view.hidden.includes(row.category.id) ? [] : [{ ...row, order, categoryId: row.category.id }])), [resources, view.hidden])
  const options = useMemo<CalendarSetup['options']>(() => ({
    ...timelineOptions('mpTimeline', reserved), ...assignmentOptions(drag), datesSet,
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
    resourceColumns: [{ field: 'title', headerContent: text('resource') }],
    resourceGroupField: 'categoryId',
    resourceGroupHeaderClass: 'calendar-category bg-record-header! text-record-header-ink!',
    resourceGroupLaneClass: 'calendar-category-lane bg-record-header!',
    resourceGroupHeaderInnerClass: 'm-0! text-sm! font-semibold!',
    resourceIndentClass: 'ms-1! me-1! min-w-icon-md justify-center',
    resourceExpanderClass: 'calendar-category-expander h-control-sm w-icon-md items-center justify-center',
    resourceExpanderContent: ({ isExpanded }) => (
      <IconChevronDown aria-hidden className={`size-icon-sm motion-safe:transition-transform ${isExpanded ? '' : '-rotate-90'}`} />
    ),
    resourceGroupHeaderContent: ({ fieldValue }) => (
      <Button type="button" className="h-control-sm cursor-pointer truncate text-start focus-visible:outline-record-selection"
        onClick={event => event.currentTarget.closest('.calendar-category')?.querySelector<HTMLElement>('.calendar-category-expander')?.click()}>
        {categories.get(fieldValue)}
      </Button>
    ),
    resourceColumnHeaderInnerClass: 'font-semibold! truncate',
    resourceCellClass: 'calendar-timeline-cell border-s-0! *:w-full',
    resourceCellInnerClass: 'm-0! flex min-w-0 items-center px-2 text-sm text-record-ink',
    resourceCellContent: ({ resource }) => {
      if (!resource) return null
      const limit = limits.get(resource.id)
      return (
        <span className="calendar-assignee calendar-resource flex min-w-0 items-center gap-2"
          style={{ '--parallel-limit': limit } as CSSProperties}>
          <TimelineHandle id={resource.id} />
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: resource.eventColor }} />
          <span className="truncate">{resource.title}</span>
          {limit !== undefined && <span className="sr-only">{text('parallelLimit', { limit: String(limit) })}</span>}
        </span>
      )
    },
  }), [drag, text, categories, datesSet, limits, reserved])
  return (
    <ShellCalendar context={context} today={today} records={records} open={record => {
      if (!reserved.has(record.id)) drag.onOpen(record.id)
    }}
      setup={{ ...setup, options, resourcesForView, initialView: 'mpTimelineHour', timeline: 'mpTimeline', plugin: ganttPlugin, groups: () => timelineGroups('mpTimeline') }} />
  )
}
