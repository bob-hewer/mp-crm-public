import { useLayoutEffect, useMemo, useRef } from 'react'
import type { Row, TimeAxis } from './layout'
import type { TaskDragConfig } from './model'
import { useTaskDrag } from './useTaskDrag'

export interface ResourceDragConfig extends TaskDragConfig {
  categoryByResource?: ReadonlyMap<string, string>
  reportInvalid: (invalid: boolean) => void
}

// Scheduler stacks the proposed events and measures their lanes. Only the
// pointer gesture and the time projection are shared with the task tree.
export function ResourceDragLayer({ config, rows, axis }: {
  config: ResourceDragConfig
  rows: Row[]
  axis: TimeAxis
}) {
  const origin = useRef<HTMLDivElement>(null)
  const byId = useMemo(() => {
    const index = new Map(config.tasks.map(task => [task.id, task]))
    return (id: string) => index.get(id)
  }, [config.tasks])
  useLayoutEffect(() => config.onSnapChange(axis.snapDuration), [config, axis.snapDuration])
  useTaskDrag(origin, axis, config, byId, config.reportInvalid, { resourceRows: rows, categoryByResource: config.categoryByResource })
  return <div ref={origin} aria-hidden style={{ position: 'absolute', top: 0, left: 0 }} />
}
