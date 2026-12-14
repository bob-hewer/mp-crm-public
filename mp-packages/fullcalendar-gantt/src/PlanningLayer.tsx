import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
import { connectedEdges, dependencyPath, movePoint, projectTask, taskIndex, type Point, type Row, type Side, type TimeAxis } from './layout'
import { canConnect, type GanttConfig } from './model'
import { useTaskDrag } from './useTaskDrag'

// Only this layer consumes animation frames. Scheduler keeps its final layout.
export const TimelineScale = createContext<{
  readScale: () => number
  subscribe: (listener: () => void) => () => void
}>({ readScale: () => 1, subscribe: () => () => {} })

type Port = { id: string; side: Side }
type Drag = { id: string; side: Side; origin: Point; cursor?: Point }
type Props = {
  config: GanttConfig
  rows: Row[]
  rowTops: ReadonlyMap<string, number>
  rowHeights: ReadonlyMap<string, number>
  axis: TimeAxis
}

export function PlanningLayer({ config, rows, rowTops, rowHeights, axis: base }: Props) {
  // Project only time coordinates during a zoom. Ports, arrow
  // tips, bend radii and the routing clearances all stay in screen pixels.
  const motion = useContext(TimelineScale)
  const scale = useSyncExternalStore(motion.subscribe, motion.readScale)
  const axis = useMemo(() => scale === 1 ? base : {
    ...base, width: base.width * scale, snapWidth: base.snapWidth * scale,
    project: (date: Date) => base.project(date) * scale,
  }, [base, scale])
  const { labels, tasks, onToggleDependency, onEdit, onOpen } = config
  const arrowId = useId()
  const canvas = useRef<HTMLDivElement>(null)
  const suppressClick = useRef(false)
  const [selected, setSelected] = useState<Port>()
  const [link, setLink] = useState<{ from: string; to: string }>()
  const [drag, setDrag] = useState<Drag>()
  const [invalid, setInvalid] = useState(false)

  // Dependency edits and enabling auto-scheduling use the same snap as dragging.
  useLayoutEffect(() => config.onSnapChange(base.snapDuration), [config, base.snapDuration])

  const lookup = useMemo(() => taskIndex(tasks), [tasks])
  const source = useMemo(() => lookup(tasks), [lookup, tasks])
  const preview = useTaskDrag(canvas, axis, config, source.byId, setInvalid, { externalPreview: config.externalPreview })
  // Moving the free end of a new link only changes the guide. Keep the existing
  // routes until a row, obstacle or the projection itself changes.
  const { byId, items, positions, edges } = useMemo(() => {
    const index = preview && preview !== tasks ? lookup(preview) : source
    const items = rows.flatMap(row => {
      const task = index.byId(row.id)
      return task ? [projectTask(task, row, axis)] : []
    })
    const positions = new Map(items.map(item => [item.task.id, item]))
    const edges = connectedEdges(positions, index, axis, rowTops, rowHeights)
      .map(edge => ({ ...edge, path: dependencyPath(edge.finish, edge.start, items) }))
    return { byId: index.byId, items, positions, edges }
  }, [preview, tasks, lookup, source, rows, axis, rowTops, rowHeights])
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
    const existing = byId(to)?.predecessors?.includes(from)
    if (a.side === b.side || (!existing && !canConnect(tasks, from, to))) {
      setInvalid(true)
      return
    }
    setInvalid(!onToggleDependency(from, to))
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
    const side = drag.side === 'finish' ? 'start' : 'finish'
    const target = findTarget({ id: drag.id, side: drag.side }, cursor)
    if (target) pair({ id: drag.id, side: drag.side }, { id: target.task.id, side })
  }

  const sourcePort = drag?.cursor
    ? { id: drag.id, side: drag.side } : null
  const origin = sourcePort && positions.get(sourcePort.id)?.[sourcePort.side]
  const target = sourcePort && drag?.cursor && findTarget(sourcePort, drag.cursor)
  const targetSide = sourcePort?.side === 'finish' ? 'start' : 'finish'
  const guide = target?.[targetSide] ?? drag?.cursor
  const fromId = sourcePort?.side === 'finish' ? sourcePort.id : target?.task.id
  const toId = sourcePort?.side === 'start' ? sourcePort.id : target?.task.id
  const allowed = useMemo(() => fromId && toId &&
    (byId(toId)?.predecessors?.includes(fromId) || canConnect(tasks, fromId, toId)), [fromId, toId, tasks, byId])
  const chosenEdge = link && edges.find(edge => edge.from.id === link.from && edge.to.id === link.to)
  const handle = chosenEdge && (positions.get(chosenEdge.from.id)?.finish ?? chosenEdge.start)
  const firstTop = rows[0]?.top ?? 0
  const height = rows.reduce((max, row) => Math.max(max, row.top + row.height), 0)

  return (
    <div ref={canvas} className="mp-gantt" style={{ height, width: axis.width }}
      onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setDrag(undefined)}
      onKeyDown={() => { suppressClick.current = false }}>
      {items.map(({ task, deadline, y }) => deadline && task.deadline && (
        <span key={task.id} className="mp-gantt-reserve" data-deadline={task.id} data-tight={deadline.tight || undefined}
          style={{ left: deadline.left, top: y, width: deadline.right - deadline.left }}>
          {deadline.line && (
            <button type="button" className="mp-gantt-deadline" aria-label={labels.deadline(task.title, task.deadline)}
              onClick={() => onOpen(task.id)}
              onKeyDown={event => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                event.preventDefault()
                event.stopPropagation()
                const date = movePoint(task.deadline!, event.key === 'ArrowLeft' ? -axis.snapWidth : axis.snapWidth, axis)
                if (date) setInvalid(!onEdit({ id: task.id, start: task.start, end: task.end,
                  deadline: date < task.end ? task.end : date }))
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
        {edges.map(({ from, to: task, path }) => {
          const id = from.id
          const chosen = link?.from === id && link.to === task.id
          const selectLink = () => {
            setSelected(undefined)
            setInvalid(false)
            setLink(chosen ? undefined : { from: id, to: task.id })
          }
          return (
            <path key={JSON.stringify([id, task.id])} data-from={id} data-to={task.id}
              d={path} markerEnd={`url(#${arrowId})`}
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
        const { task, diamond, y, bar } = item
        const mirror = bar && task !== source.byId(task.id)
        if (!mirror && diamond == null && !item.start && !item.finish) return null
        return (
          <div className="mp-gantt-task" key={task.id}>
            {mirror && (
              <div aria-hidden className="mp-gantt-preview" data-preview={task.id}
                style={{ left: bar.left, width: bar.width, top: y, '--event-accent': task.color } as React.CSSProperties}>
                {config.renderBar(task)}
              </div>
            )}
            {diamond != null && (
              <button type="button" className="mp-gantt-point" data-milestone={task.id}
                style={{ left: diamond, top: y, color: task.color }} aria-label={labels.milestone(task.title)}
                onClick={() => onOpen(task.id)}>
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
      {(invalid || preview === null) && <span role="alert" className="mp-gantt-invalid">{labels.invalid}</span>}
    </div>
  )
}
