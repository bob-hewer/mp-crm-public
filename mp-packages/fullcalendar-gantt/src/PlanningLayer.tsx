import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { connectedEdges, dependencyPath, movePoint, projectTask, taskIndex, type Point, type Row, type Side, type TimeAxis } from './layout'
import { canConnect, canSchedule, type GanttConfig, type GanttTask } from './model'

// Only this layer consumes animation frames. Scheduler keeps its final layout.
export const TimelineScale = createContext(1)

type Port = { id: string; side: Side }
type Drag = { id: string; side: Side | 'milestone' | 'deadline'; origin: Point; cursor?: Point }
type Props = {
  config: GanttConfig
  rows: Row[]
  rowTops: ReadonlyMap<string, number>
  rowHeights: ReadonlyMap<string, number>
  axis: TimeAxis
}

function moveDeadline(task: GanttTask, distance: number, axis: TimeAxis) {
  const date = task.deadline && movePoint(task.deadline, distance, axis)
  return date && date < task.end ? task.end : date
}

export function PlanningLayer({ config, rows, rowTops, rowHeights, axis: base }: Props) {
  // Project only time coordinates during a zoom. Ports, arrow
  // tips, bend radii and the routing clearances all stay in screen pixels.
  const scale = useContext(TimelineScale)
  const axis = scale === 1 ? base : {
    ...base, width: base.width * scale, snapWidth: base.snapWidth * scale,
    project: (date: Date) => base.project(date) * scale,
  }
  const { labels, tasks, onToggleDependency, onMoveMilestone, onMoveDeadline, onOpen } = config
  const arrowId = useId()
  const canvas = useRef<HTMLDivElement>(null)
  const suppressClick = useRef(false)
  const [selected, setSelected] = useState<Port>()
  const [link, setLink] = useState<{ from: string; to: string }>()
  const [drag, setDrag] = useState<Drag>()
  const [invalid, setInvalid] = useState(false)

  const index = useMemo(() => taskIndex(tasks), [tasks])
  const { byId } = index
  // Use one geometry for the drag preview, both ports, slack and all incident
  // links. The original task graph stays unchanged until a valid drop.
  const items = rows.flatMap(row => {
    const task = byId.get(row.id)
    if (!task) return []
    let current = row.preview ? { ...task, ...row.preview } : task
    if (drag?.id === task.id && drag.cursor) {
      const dx = drag.cursor.x - drag.origin.x
      if (drag.side === 'milestone') {
        const point = movePoint(task.start, dx, axis)
        if (point) current = { ...task, start: point, end: point }
      } else if (drag.side === 'deadline') {
        const deadline = moveDeadline(task, dx, axis)
        if (deadline) current = { ...task, deadline }
      }
    }
    return [projectTask(current, row, axis)]
  })
  const positions = new Map(items.map(item => [item.task.id, item]))
  const edges = connectedEdges(positions, index, axis, rowTops, rowHeights)
  const active = selected && positions.get(selected.id)?.[selected.side] ? selected : undefined

  const hasInteraction = !!(selected || drag || invalid || link)
  useEffect(() => {
    if (!hasInteraction) return
    function cancel(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setSelected(undefined)
        setLink(undefined)
        setDrag(undefined)
        setInvalid(false)
        suppressClick.current = true
      }
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !canvas.current?.contains(event.target)) {
        setSelected(undefined)
        setLink(undefined)
        setInvalid(false)
      }
    }
    document.addEventListener('keydown', cancel)
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('keydown', cancel)
      document.removeEventListener('pointerdown', outside)
    }
  }, [hasInteraction])

  function pair(a: Port, b: Port) {
    setSelected(undefined)
    const [from, to] = a.side === 'finish' ? [a.id, b.id] : [b.id, a.id]
    const existing = byId.get(to)?.predecessors?.includes(from)
    if (a.side === b.side || (!existing && !canConnect(tasks, from, to))) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    onToggleDependency(from, to)
  }

  function choose(port: Port) {
    setLink(undefined)
    if (suppressClick.current) return
    setInvalid(false)
    if (!active || active.side === port.side) {
      setSelected(active?.id === port.id ? undefined : port)
      return
    }
    pair(active, port)
  }

  function position(event: ReactPointerEvent) {
    const rect = canvas.current!.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function grab(event: ReactPointerEvent<HTMLButtonElement>, id: string, side: Drag['side']) {
    if (event.button !== 0 || !event.isPrimary) return
    setLink(undefined)
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    setInvalid(false)
    suppressClick.current = false
    setDrag({ id, side, origin: position(event) })
  }

  function move(event: ReactPointerEvent) {
    if (!drag || !event.isPrimary) return
    const cursor = position(event)
    if (!drag.cursor && Math.hypot(cursor.x - drag.origin.x, cursor.y - drag.origin.y) < 4) return
    suppressClick.current = true
    setSelected(undefined)
    setDrag({ ...drag, cursor })
  }

  function findTarget(source: Port, cursor: Point) {
    const side = source.side === 'finish' ? 'start' : 'finish'
    return items.find(item => {
      const port = item[side]
      return item.task.id !== source.id && port && Math.hypot(port.x - cursor.x, port.y - cursor.y) <= 14
    })
  }

  function drop(event: ReactPointerEvent) {
    setDrag(undefined)
    if (!drag?.cursor) return
    const cursor = position(event)
    if (drag.side === 'deadline') {
      const task = byId.get(drag.id)
      if (!task?.deadline) return
      const date = moveDeadline(task, cursor.x - drag.origin.x, axis)
      if (date && +date !== +task.deadline) onMoveDeadline(task.id, date)
      return
    }
    if (drag.side === 'milestone') {
      const task = byId.get(drag.id)
      if (!task) return
      const start = movePoint(task.start, cursor.x - drag.origin.x, axis)
      if (!start || !canSchedule(tasks, task.id, start, start)) setInvalid(true)
      else if (+start !== +task.start) onMoveMilestone(task.id, start)
      return
    }
    const side = drag.side === 'finish' ? 'start' : 'finish'
    const target = findTarget({ id: drag.id, side: drag.side }, cursor)
    if (target) pair({ id: drag.id, side: drag.side }, { id: target.task.id, side })
  }

  const sourcePort = drag?.cursor && (drag.side === 'start' || drag.side === 'finish')
    ? { id: drag.id, side: drag.side } : null
  const origin = sourcePort && positions.get(sourcePort.id)?.[sourcePort.side]
  const target = sourcePort && drag?.cursor && findTarget(sourcePort, drag.cursor)
  const targetSide = sourcePort?.side === 'finish' ? 'start' : 'finish'
  const guide = target?.[targetSide] ?? drag?.cursor
  const fromId = sourcePort?.side === 'finish' ? sourcePort.id : target?.task.id
  const toId = sourcePort?.side === 'start' ? sourcePort.id : target?.task.id
  const allowed = useMemo(() => fromId && toId &&
    (byId.get(toId)?.predecessors?.includes(fromId) || canConnect(tasks, fromId, toId)), [fromId, toId, tasks, byId])
  const chosenEdge = link && edges.find(edge => edge.from.id === link.from && edge.to.id === link.to)
  const handle = chosenEdge && (positions.get(chosenEdge.from.id)?.finish ?? chosenEdge.start)
  const firstTop = rows[0]?.top ?? 0
  const height = rows.reduce((max, row) => Math.max(max, row.top + row.height), 0)

  return (
    <div ref={canvas} className="mp-gantt" style={{ height, width: axis.width }}
      onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setDrag(undefined)}
      onKeyDown={() => { suppressClick.current = false }}>
      {items.map(({ task, deadline, y }) => deadline && task.deadline && (
        <span key={task.id} className="mp-gantt-reserve" data-deadline={task.id}
          style={{ left: deadline.left, top: y, width: deadline.right - deadline.left }}>
          {deadline.line && (
            <button type="button" className="mp-gantt-deadline" aria-label={labels.deadline(task.title, task.deadline)}
              onPointerDown={event => grab(event, task.id, 'deadline')}
              onClick={() => { if (!suppressClick.current) onOpen(task.id) }}
              onKeyDown={event => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                event.preventDefault()
                event.stopPropagation()
                const date = moveDeadline(task, event.key === 'ArrowLeft' ? -axis.snapWidth : axis.snapWidth, axis)
                if (date) onMoveDeadline(task.id, date)
              }} />
          )}
        </span>
      ))}
      <svg className="mp-gantt-links" width={axis.width} height={height - firstTop}
        style={{ top: firstTop }} viewBox={`0 ${firstTop} ${axis.width} ${height - firstTop}`}>
        <defs>
          <marker id={arrowId} markerUnits="userSpaceOnUse" markerWidth="7" markerHeight="8"
            refX="7" refY="4" orient="auto">
            <path d="M0 0 L7 4 L0 8 Z" fill="currentColor" />
          </marker>
        </defs>
        {edges.map(({ from, to: task, start, finish }) => {
          const id = from.id
          const chosen = link?.from === id && link.to === task.id
          const selectLink = () => {
            setSelected(undefined)
            setInvalid(false)
            setLink(chosen ? undefined : { from: id, to: task.id })
          }
          return (
            <path key={JSON.stringify([id, task.id])} data-from={id} data-to={task.id}
              d={dependencyPath(finish, start, items)} markerEnd={`url(#${arrowId})`}
              className="mp-gantt-link" role="button" tabIndex={0}
              aria-label={labels.dependency(from.title, task.title)} aria-pressed={chosen} onClick={selectLink}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ' || event.key === 'Delete') {
                  event.preventDefault()
                  if (event.key === 'Delete') {
                    setLink(undefined)
                    onToggleDependency(id, task.id)
                  } else selectLink()
                }
              }} />
          )
        })}
        {origin && guide && (
          <path className="mp-gantt-guide" d={`M${origin.x},${origin.y} L${guide.x},${guide.y}`} />
        )}
      </svg>
      {items.map(item => {
        const { task, diamond, y } = item
        if (diamond == null && !item.start && !item.finish) return null
        const blocked = diamond != null && drag?.id === task.id && drag.side === 'milestone'
          && !canSchedule(tasks, task.id, task.start, task.end)
        return (
          <div className="mp-gantt-task" key={task.id}>
            {diamond != null && (
              <button type="button" className="mp-gantt-point" data-milestone={task.id}
                style={{ left: diamond, top: y, color: blocked ? 'var(--color-danger)' : task.color }} aria-label={labels.milestone(task.title)}
                onPointerDown={event => grab(event, task.id, 'milestone')}
                onClick={() => { if (!suppressClick.current) onOpen(task.id) }}>
                <svg aria-hidden="true" width="100%" height="100%"><rect /></svg>
              </button>
            )}
            {(['start', 'finish'] as const).map(side => {
              const point = item[side]
              if (!point) return null
              return (
                <button type="button" key={side} className="mp-gantt-port" data-task={task.id} data-side={side}
                  data-drop={target === item && side === targetSide ? (allowed ? 'allowed' : 'blocked') : undefined}
                  aria-label={labels[side](task.title)} aria-pressed={active?.id === task.id && active.side === side}
                  style={{ left: point.x, top: point.y, color: task.color }}
                  onPointerDown={event => grab(event, task.id, side)}
                  onClick={() => choose({ id: task.id, side })} />
              )
            })}
          </div>
        )
      })}
      {chosenEdge && handle && (
        <div className="mp-gantt-remove" style={{
          left: Math.min(axis.width - 15, handle.x + 14),
          top: handle.y + (handle.y < height - 32 ? 17 : -17),
        }}>
          {config.renderRemove(labels.remove(chosenEdge.from.title, chosenEdge.to.title), () => {
            setLink(undefined)
            onToggleDependency(chosenEdge.from.id, chosenEdge.to.id)
          })}
        </div>
      )}
      {invalid && <span role="alert" className="mp-gantt-invalid">{labels.invalid}</span>}
    </div>
  )
}
