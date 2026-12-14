import type { PluginInput } from '@fullcalendar/react'
import resourceTimeline from '@fullcalendar/react-scheduler/resource-timeline'
import { PlanningLayer } from './PlanningLayer'
import type { GanttConfig } from './model'

export { canConnect, canSchedule, type GanttConfig, type GanttTask } from './model'

export function ganttOptions(config: GanttConfig) {
  return { mpGantt: { component: PlanningLayer, config } }
}

export const ganttPlugin: PluginInput = {
  name: 'mp-gantt',
  deps: [resourceTimeline],
  optionRefiners: { mpGantt: (value: ReturnType<typeof ganttOptions>['mpGantt']) => value },
  views: {
    ganttDay: { type: 'resourceTimelineDay' },
    ganttWeek: { type: 'resourceTimelineWeek' },
    ganttMonth: { type: 'resourceTimelineMonth' },
    ganttYear: { type: 'resourceTimelineYear' },
  },
}
