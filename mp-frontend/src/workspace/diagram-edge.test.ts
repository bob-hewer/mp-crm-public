import { Position, type Node } from '@xyflow/react'
import { expect, it } from 'vitest'
import { diagramEdge } from './diagram-edge'

const node = (id: string, x: number, y: number): Node => ({ id, data: {}, position: { x, y } })
const vertical = { source: 'a', target: 'b', sourceX: 98, sourceY: 70, targetX: 98, targetY: 274,
  sourcePosition: Position.Bottom, targetPosition: Position.Top }
const a = node('a', 0, 0)
const b = node('b', 0, 280)

// Sample the rendered segments, including the rounded parts. Safe control
// points alone don't guarantee that the curve clears a neighbouring node.
function samples(path: string) {
  const result: number[][] = []
  for (const command of path.match(/[MLCQ][^MLCQ]+/g)!) {
    const args = command.slice(1).trim().split(/[ ,]+/).map(Number)
    const points = result.length ? [result.at(-1)!] : []
    while (args.length) points.push(args.splice(0, 2))
    for (let i = 0; i <= 60; i++) {
      const t = i / 60
      let row = points
      while (row.length > 1) row = row.slice(1).map(([x, y], j) =>
        [t * x + (1 - t) * row[j][0], t * y + (1 - t) * row[j][1]])
      result.push(row[0])
    }
  }
  return result
}

function expectClear(path: string, nodes: Node[], width: number, height: number) {
  expect(path).toContain('Q')
  const points = samples(path)
  for (const { position: p } of nodes) {
    expect(points.find(([x, y]) => x > p.x - 4 && x < p.x + width + 4 &&
      y > p.y - 4 && y < p.y + height + 4)).toBeUndefined()
  }
}

it('keeps a workflow insertion target still during dragging and reroutes it after the drop', () => {
  const obstacle = node('step', 0, 140)
  const free = diagramEdge(vertical, [a, b], 196, 64, true)
  expect(free[0]).toContain('C')
  expect(diagramEdge(vertical, [a, b, { ...obstacle, dragging: true }], 196, 64, true)).toEqual(free)
  const [path, x, y] = diagramEdge(vertical, [a, b, obstacle], 196, 64, true)
  expectClear(path, [a, b, obstacle], 196, 64)
  expect(y).toBeGreaterThan(140)
  expect(Math.abs(x - 98)).toBeGreaterThan(122)
  expect(samples(path).at(-1)).toEqual([98, 274])
})

it('routes both forward and reopening pipeline transitions around stages', () => {
  const nodes = [a, node('middle', 276, 0), node('b', 552, 0)]
  for (const forward of [true, false]) {
    const ends = { source: forward ? 'a' : 'b', target: forward ? 'b' : 'a',
      sourceX: forward ? 192 : 744, sourceY: 28, targetX: forward ? 546 : -6, targetY: 28,
      sourcePosition: Position.Right, targetPosition: Position.Left }
    const [path] = diagramEdge(ends, nodes, 186, 56, false)
    expectClear(path, nodes, 186, 56)
    expect(samples(path).at(-1)).toEqual([ends.targetX, 28])
  }
})

it('rounds a loop entry, return and an empty loop on the right of the parent', () => {
  const nodes = [a, node('b', 284, 0)]
  const source = { sourceX: 202, sourceY: 22, sourcePosition: Position.Right }
  const target = { targetX: 202, targetY: 49, targetPosition: Position.Right }
  for (const ends of [
    { ...vertical, ...source, targetX: 382, targetY: -6 },
    { ...vertical, ...target, source: 'b', target: 'a', sourceX: 382 },
    { ...vertical, ...source, ...target, target: 'a' },
  ]) expectClear(diagramEdge(ends, nodes, 196, 64, true)[0], nodes, 196, 64)
})

it('finds a winding route when both side lanes are blocked', () => {
  const nodes = [a, node('left', -284, 65), node('right', 284, 65), node('first', 0, 140),
    node('second', -226, 280), node('last', 226, 420), node('b', 0, 560)]
  const [path] = diagramEdge({ ...vertical, targetY: 554 }, nodes, 196, 64, true)
  expectClear(path, nodes, 196, 64)
})
