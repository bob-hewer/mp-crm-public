import type { PluginInput } from '@fullcalendar/react'
import resourceTimeline from '@fullcalendar/react-scheduler/resource-timeline'
import { PlanningLayer } from './PlanningLayer'
import type { TimeAxis } from './layout'
import { ResourceDragLayer, type ResourceDragConfig } from './ResourceDragLayer'
import type { GanttConfig } from './model'

export type { ResourceDragConfig }
export { TimelineScale } from './PlanningLayer'
export { type TimeAxis, dependencyRoute, movePoint, projectTask } from './layout'
export { createSchedule, type ScheduleEdit } from './schedule'
export { createCapacitySchedule } from './capacity'
export { workload, saturatedRanges, canPlaceDuring, type Reservation, type WorkingHours } from './workload'
export { canConnect, canReparent, maxTaskDepth, taskResourceIds, taskRows, type GanttConfig, type GanttTask, type TaskEdit, type TaskDragConfig } from './model'

export function ganttOptions(config: GanttConfig) {
  return { mpGantt: { component: PlanningLayer, config } }
}

export function assignmentOptions(config: ResourceDragConfig) {
  return { mpGantt: { component: ResourceDragLayer, config } }
}

export type TimelineViewport = {
  center: Date
  snap?: { fraction: number; duration: TimeAxis['snapDuration'] }
  visibleSlots?: number
  overscan?: number
  hideHeader?: boolean
  onScroll: (center: Date, rebase: boolean) => void
  onColumnsResize?: (fraction: number, finished: boolean) => void
}

export const timelineSteps = ['Hour', 'Day', 'Week', 'Month', 'Year'] as const

// The built-in named views carry a fixed duration which takes precedence over
// visibleRange. Both families need the bare timeline renderer instead.
function timelineViews(prefix: string) {
  return Object.fromEntries(timelineSteps.map(step => [prefix + step, { type: 'resourceTimeline' }]))
}

export const timelinePlugin: PluginInput = {
  name: 'mp-timeline',
  deps: [resourceTimeline],
  optionRefiners: { mpTimeline: (value: TimelineViewport) => value },
  views: timelineViews('mpTimeline'),
}

export const ganttPlugin: PluginInput = {
  name: 'mp-gantt',
  deps: [timelinePlugin],
  optionRefiners: { mpGantt: (value: ReturnType<typeof ganttOptions | typeof assignmentOptions>['mpGantt']) => value },
  views: timelineViews('gantt'),
}
