import { getBezierPath, Position, useNodesStore, type EdgeProps, type Node } from '@xyflow/react'
import { useMemo } from 'react'

type Ends = Pick<EdgeProps, 'source' | 'sourceX' | 'sourceY' | 'sourcePosition' |
  'target' | 'targetX' | 'targetY' | 'targetPosition'>
type Point = { x: number; y: number }
type Box = { left: number; top: number; right: number; bottom: number }
type Axis = 'x' | 'y'
type Route = [string, number, number]
const distance = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
const tangent = (side: Position) => side === Position.Left || side === Position.Right ? 'y' : 'x'
const outward = {
  [Position.Left]: { x: -1, y: 0 }, [Position.Right]: { x: 1, y: 0 },
  [Position.Top]: { x: 0, y: -1 }, [Position.Bottom]: { x: 0, y: 1 },
}

function offset(p: Point, side: Position, padding: number) {
  const normal = outward[side]
  return { x: p.x + normal.x * padding, y: p.y + normal.y * padding }
}

// Project a line through the point. Motion along the boundary of the padded
// rectangle is safe, including when two neighbouring margins touch.
function corridor(p: Point, axis: Axis, boxes: Box[]) {
  let low = -Infinity
  let high = Infinity
  for (const box of boxes) {
    if (axis === 'x' ? p.y <= box.top || p.y >= box.bottom : p.x <= box.left || p.x >= box.right) continue
    const min = axis === 'x' ? box.left : box.top
    const max = axis === 'x' ? box.right : box.bottom
    if (max <= p[axis]) low = Math.max(low, max)
    else if (min >= p[axis]) high = Math.min(high, min)
    else return
  }
  return { low, high }
}

// Most long skips and back edges need one clear lane shared by both ports.
// Merge the blocked intervals once, instead of trying every pair of turns.
function bridge(from: Point, to: Point, axis: Axis, boxes: Box[]) {
  const start = corridor(from, axis, boxes)
  const end = corridor(to, axis, boxes)
  if (!start || !end) return
  const low = Math.max(start.low, end.low)
  const high = Math.min(start.high, end.high)
  if (low > high) return
  const across = axis === 'x' ? 'y' : 'x'
  const lower = Math.min(from[across], to[across])
  const upper = Math.max(from[across], to[across])
  if (lower === upper) return [from, to]
  const blocked = boxes.filter(box => axis === 'x' ? box.top < upper && box.bottom > lower :
    box.left < upper && box.right > lower)
  const left = (b: Box) => axis === 'x' ? b.left : b.top
  const right = (b: Box) => axis === 'x' ? b.right : b.bottom
  blocked.sort((a, b) => left(a) - left(b))
  const ideal = (from[axis] + to[axis]) / 2
  let lane: number | undefined
  let cursor = low
  function consider(limit: number) {
    if (cursor > limit) return
    const v = Math.max(cursor, Math.min(ideal, limit))
    if (lane === undefined || Math.abs(ideal - lane) > Math.abs(ideal - v)) lane = v
  }
  for (const box of blocked) {
    if (left(box) > high) break
    consider(left(box))
    cursor = Math.max(cursor, right(box))
  }
  consider(high)
  if (lane === undefined) return
  const path = [from]
  if (lane !== from[axis]) path.push({ ...from, [axis]: lane })
  if (lane !== to[axis]) path.push({ ...to, [axis]: lane })
  path.push(to)
  return path
}

// For staggered obstacles search lazily at port coordinates and obstacle
// boundaries. Prefer turns that close the distance to the destination.
function detour(from: Point, to: Point, axis: Axis, boxes: Box[]): Point[] | undefined {
  if (!corridor(to, axis, boxes)) return
  // Nearby parallel tracks compete for the same gap. Retain the outer
  // boundaries and the direct projection to the destination on each ray.
  function tracks(values: number[]) {
    const sorted = [...new Set(values)].sort((a, b) => a - b)
    return sorted.filter((n, i) => i === 0 || sorted[i - 1] + 8 < n || i === sorted.length - 1 || sorted[i + 1] > n + 8)
  }
  const lanes = { x: tracks(boxes.flatMap(box => [box.left, box.right])), y: tracks(boxes.flatMap(box => [box.top, box.bottom])) }
  type State = { axis: Axis; path: Point[]; cost: number; estimate: number }
  const open: State[] = [{ axis, path: [from], cost: 0, estimate: distance(from, to) }]
  const best = new Map<string, number>()
  while (open.length) {
    let index = 0
    for (let i = 1; i < open.length; i++) if (open[i].estimate < open[index].estimate) index = i
    const current = open[index]
    open[index] = open[open.length - 1]
    open.pop()
    const p = current.path.at(-1)!
    const along = current.axis
    const turn = along === 'x' ? 'y' : 'x'
    const range = corridor(p, along, boxes)
    if (!range) continue
    if (p[turn] === to[turn] && to[along] >= range.low && to[along] <= range.high) return [...current.path, to]
    for (const v of [to[along], range.low, range.high, ...lanes[along]]) {
      if (!Number.isFinite(v) || v === p[along] || v < range.low || v > range.high) continue
      const q = { ...p, [along]: v }
      const cost = current.cost + Math.abs(v - p[along]) + 32
      const key = turn + q.x + ',' + q.y
      if ((best.get(key) ?? Infinity) <= cost) continue
      best.set(key, cost)
      open.push({ axis: turn, path: [...current.path, q], cost, estimate: cost + distance(q, to) * 2 })
    }
  }
}

// A quadratic between two perpendicular legs cuts at most a quarter of
// its radius off the corner. Keep half the original margin even on long runs.
function rounded(points: Point[], padding: number): Route {
  let cursor = points[0]
  let path = 'M ' + cursor.x + ' ' + cursor.y
  function lineTo(point: Point) {
    if (distance(cursor, point) > 0.001) path += ' L ' + point.x + ' ' + point.y
  }
  let label = points[0]
  let longest = -1
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1]
    const before = distance(a, b)
    const after = distance(b, c)
    if (i < points.length - 2 && after > longest) {
      label = { x: (b.x + c.x) / 2, y: (b.y + c.y) / 2 }
      longest = after
    }
    if (!before || !after) continue
    const entry = Math.min(i === 1 ? 1 : 0.5, 2 * padding / before)
    const exit = Math.min(i === points.length - 2 ? 1 : 0.5, 2 * padding / after)
    lineTo({ x: b.x + (a.x - b.x) * entry, y: b.y + (a.y - b.y) * entry })
    cursor = { x: b.x + (c.x - b.x) * exit, y: b.y + (c.y - b.y) * exit }
    path += ` Q ${b.x} ${b.y} ${cursor.x} ${cursor.y}`
  }
  lineTo(points.at(-1)!)
  return [path, label.x, label.y]
}

export function diagramEdge(ends: Ends, nodes: Node[], width: number, height: number, allowDrop: boolean): Route {
  const { source, target, sourcePosition: exit, targetPosition: entry } = ends
  const start = { x: ends.sourceX, y: ends.sourceY }
  const end = { x: ends.targetX, y: ends.targetY }
  const forward = (a: Point, b: Point, side: Position) =>
    (b.x - a.x) * outward[side].x + (b.y - a.y) * outward[side].y > 0
  const native = () => {
    const [path, x, y] = getBezierPath(ends)
    return [path, x, y] as Route
  }
  // The moving workflow block is a drop preview. Its destination must not
  // escape from under the pointer. The final placement reroutes all links.
  const obstacles = nodes.filter(node => !allowDrop || !node.dragging || node.id === source || node.id === target)
  if (forward(start, end, exit) && forward(end, start, entry) && !obstacles.some(({ id, position: p }) =>
    id !== source && id !== target &&
    p.x - 18 < Math.max(start.x, end.x) && p.x + width + 18 > Math.min(start.x, end.x) &&
    p.y - 18 < Math.max(start.y, end.y) && p.y + height + 18 > Math.min(start.y, end.y))) return native()
  for (const padding of [exit === Position.Right && entry === Position.Left ? 22 : 30, 16, 8, 3]) {
    const boxes = obstacles.map(({ position: p }) => ({
      left: p.x - padding, top: p.y - padding, right: p.x + width + padding, bottom: p.y + height + padding,
    }))
    const a = offset(start, exit, padding)
    const b = offset(end, entry, padding)
    if (tangent(exit) === tangent(entry)) {
      const shared = bridge(a, b, tangent(exit), boxes)
      if (shared) return rounded([start, ...shared, end], padding)
    }
    const path = detour(a, b, tangent(exit), boxes)
    if (path) return rounded([start, ...path, end], padding)
  }
  // A manually overlapped port may be enclosed inside another node.
  return native()
}

export function useDiagramEdge(ends: Ends, width: number, height: number, allowDrop = false): Route {
  const nodes = useNodesStore(state => state.nodes)
  const { source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition } = ends
  return useMemo(() => diagramEdge({ source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition },
    nodes, width, height, allowDrop),
  [nodes, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, width, height, allowDrop])
}
