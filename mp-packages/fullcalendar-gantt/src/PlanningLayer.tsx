import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { dependencyPath, movePoint, projectTask, type Point, type Row, type Side, type TimeAxis } from './layout'
import { canConnect, canSchedule, type GanttConfig } from './model'

type Port = { id: string; side: Side }
type Drag = { id: string; side: Side | 'milestone'; origin: Point; cursor?: Point }
type Props = { config: GanttConfig; rows: Row[]; axis: TimeAxis }

export function PlanningLayer({ config, rows, axis }: Props) {
  const { labels, tasks, onToggleDependency, onMoveMilestone, onOpen } = config
  const arrowId = useId()
  const canvas = useRef<HTMLDivElement>(null)
  const suppressClick = useRef(false)
  const [selected, setSelected] = useState<Port>()
  const [link, setLink] = useState<{ from: string; to: string }>()
  const [drag, setDrag] = useState<Drag>()
  const [invalid, setInvalid] = useState(false)

  const byId = new Map(tasks.map(task => [task.id, task]))
  const items = rows.flatMap(row => {
    const task = byId.get(row.id)
    return task ? [projectTask(task, row, axis)] : []
  })
  const positions = new Map(items.map(item => [item.task.id, item]))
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

  function drop(event: ReactPointerEvent) {
    setDrag(undefined)
    if (!drag?.cursor) return
    const cursor = position(event)
    if (drag.side === 'milestone') {
      const task = byId.get(drag.id)
      if (!task) return
      const start = movePoint(task.start, cursor.x, axis)
      if (!start || !canSchedule(tasks, task.id, start, start)) setInvalid(true)
      else if (+start !== +task.start) onMoveMilestone(task.id, start)
      return
    }
    const side = drag.side === 'finish' ? 'start' : 'finish'
    const target = items.find(item => {
      const port = item[side]
      return port && Math.hypot(port.x - cursor.x, port.y - cursor.y) <= 12
    })
    if (target) pair({ id: drag.id, side: drag.side }, { id: target.task.id, side })
  }

  const moving = drag?.cursor && positions.get(drag.id)
  const origin = moving && drag.side !== 'milestone' && moving[drag.side]
  const preview = moving && drag.cursor && drag.side === 'milestone' && movePoint(moving.task.start, drag.cursor.x, axis)
  const source = link && positions.get(link.from)
  const destination = link && positions.get(link.to)
  const height = rows.reduce((max, row) => Math.max(max, row.top + row.height), 0)

  return (
    <div ref={canvas} className="mp-gantt" style={{ height, width: axis.width }}
      onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setDrag(undefined)}
      onKeyDown={() => { suppressClick.current = false }}>
      {items.map(({ task, deadline, y }) => deadline && task.deadline && (
        <span key={task.id} className="mp-gantt-reserve" role="img"
          aria-label={labels.deadline(task.title, task.deadline)} data-deadline={task.id}
          style={{ left: deadline.left, top: y, width: deadline.right - deadline.left }}>
          {deadline.line && <span className="mp-gantt-deadline" />}
        </span>
      ))}
      <svg className="mp-gantt-links" width={axis.width} height={height}>
        <defs>
          <marker id={arrowId} markerUnits="userSpaceOnUse" markerWidth="7" markerHeight="8"
            refX="7" refY="4" orient="auto">
            <path d="M0 0 L7 4 L0 8 Z" fill="currentColor" />
          </marker>
        </defs>
        {items.map(({ task, start }) => start && task.predecessors?.map(id => {
          const from = positions.get(id)
          if (!from?.finish) return null
          const chosen = link?.from === id && link.to === task.id
          const selectLink = () => {
            setSelected(undefined)
            setInvalid(false)
            setLink(chosen ? undefined : { from: id, to: task.id })
          }
          return (
            <path key={JSON.stringify([id, task.id])} data-from={id} data-to={task.id}
              d={dependencyPath(from.finish, start, items)} markerEnd={`url(#${arrowId})`}
              className="mp-gantt-link" role="button" tabIndex={0}
              aria-label={labels.dependency(from.task.title, task.title)} aria-pressed={chosen} onClick={selectLink}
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
        }))}
        {origin && drag.cursor && (
          <path className="mp-gantt-guide" d={`M${origin.x},${origin.y} L${drag.cursor.x},${drag.cursor.y}`} />
        )}
      </svg>
      {items.map(item => {
        const { task, diamond, y } = item
        return (
          <div className="mp-gantt-task" key={task.id}>
            {diamond != null && (
              <button type="button" className="mp-gantt-point" data-milestone={task.id}
                style={{ left: diamond, top: y, color: task.color }} aria-label={labels.milestone(task.title)}
                onPointerDown={event => grab(event, task.id, 'milestone')}
                onClick={() => { if (!suppressClick.current) onOpen(task.id) }} />
            )}
            {(['start', 'finish'] as const).map(side => {
              const point = item[side]
              if (!point) return null
              return (
                <button type="button" key={side} className="mp-gantt-port" data-task={task.id} data-side={side}
                  aria-label={labels[side](task.title)} aria-pressed={active?.id === task.id && active.side === side}
                  style={{ left: point.x, top: point.y, color: task.color }}
                  onPointerDown={event => grab(event, task.id, side)}
                  onClick={() => choose({ id: task.id, side })} />
              )
            })}
          </div>
        )
      })}
      {source?.finish && destination?.start && (
        <div className="mp-gantt-remove" style={{
          left: Math.min(axis.width - 15, source.finish.x + 14),
          top: source.y + (source.y < destination.y ? 17 : -17),
        }}>
          {config.renderRemove(labels.remove(source.task.title, destination.task.title), () => {
            setLink(undefined)
            onToggleDependency(source.task.id, destination.task.id)
          })}
        </div>
      )}
      {preview && <span className="mp-gantt-point" aria-hidden
        style={{ left: axis.project(preview), top: moving.y,
          color: canSchedule(tasks, moving.task.id, preview, preview) ? moving.task.color : 'var(--color-danger)' }} />}
      {invalid && <span role="alert" className="mp-gantt-invalid">{labels.invalid}</span>}
    </div>
  )
}
