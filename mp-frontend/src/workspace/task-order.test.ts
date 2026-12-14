import { expect, it } from 'vitest'
import type { RecordRow } from '../records'
import type { Schema } from './schema'
import { taskOrder } from './task-order'

const key = (n: number) => 'ce9100b6-47f4-4d37-b6ee-' + String(n).padStart(12, '0')
const task = (n: number, position: number | null): RecordRow => ({
  id: key(n), version: n + 1, values: { position, parentTaskId: null, listId: key(600) },
})
const schema: Schema = { object: 'Task', revision: 'r', maxHops: 2, fields: {
  position: { type: 'integer', multiple: false, create: true, update: true,
    attributes: [{ key: 'position', role: 'value', kind: 'integer', sortable: true }] },
  parentTask: { type: 'relation', multiple: false, create: true, update: true, relation: 'one',
    attributes: [{ key: 'parentTaskId', role: 'id', kind: 'uuid', sortable: false }] },
} }

function prepare(rows: RecordRow[], tree = true, partial = false) {
  const grants = new Map(rows.map(row => [row.id, { version: row.version, actions: ['update', 'relate'] }]))
  return { grants, ...taskOrder(schema, new Map(rows.map(row => [row.id, row])), grants, tree, partial) }
}

it('uses a position gap and leaves the parent untouched in a flat list', () => {
  const rows = [task(1, 10), task(2, 20), task(3, 30)]
  rows[2].values.parentTaskId = key(1)
  expect(prepare(rows, false).change(rows[2], rows, 1)).toEqual([
    { id: key(3), version: 4, values: { position: 15 } },
  ])
  expect(prepare(rows, false).change(rows[1], rows, 1)).toEqual([])
})

it('proposes reparenting and a new position together and rejects a different list', () => {
  const [parent, child, moving] = [task(1, 10), task(2, 20), task(3, 30)]
  child.values.parentTaskId = parent.id
  const { change, canAccept, grants } = prepare([parent, child, moving])
  expect(canAccept(parent, moving)).toBe(true)
  expect(change(moving, [child], 0, parent)).toEqual([
    { id: moving.id, version: moving.version, values: { position: expect.any(Number), parentTaskId: parent.id } },
  ])
  expect(change(child, [parent, moving], 1)).toEqual([
    { id: child.id, version: child.version, values: { parentTaskId: null } },
  ])
  parent.values.listId = key(9)
  expect(canAccept(parent, moving)).toBe(false)
  expect(change(moving, [child], 0, parent)).toBe('orderUnavailable')
  grants.get(child.id)!.actions = ['update']
  expect(change(child, [parent, moving], 1)).toBe('orderUnavailable')
})

it('only renumbers the necessary writable neighbors when positions are full or absent', () => {
  for (const positions of [[0, 0, 1, 40], [null, null, null, null], [1, 10, 10, 2147483647]]) {
    const rows = positions.map((position, i) => task(i + 1, position))
    const { change } = prepare(rows)
    const changes = change(rows[3], rows, 1)
    if (typeof changes === 'string') throw Error(changes)
    expect(changes.length).toBeLessThan(4)
    for (const { id, version, values } of changes) {
      const row = rows.find(row => row.id === id)!
      expect(version).toBe(row.version)
      expect(values.position).toBeGreaterThanOrEqual(0)
      expect(values.position).toBeLessThanOrEqual(2147483647)
      Object.assign(row.values, values)
    }
    const rank = (row: RecordRow) => Number(row.values.position ?? Infinity)
    expect(rows.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id)).map(row => row.id))
      .toEqual([1, 4, 2, 3].map(key))
  }
})

it('rejects stale grants, missing projections, hidden parents and partial tail edits', () => {
  const rows = [task(1, 10), task(2, 20), task(3, 30)]
  const { grants, change, canMove } = prepare(rows, true, true)
  expect(change(rows[0], rows, 2)).toBe('orderMore')
  expect(change(rows[2], rows, 1)).toHaveLength(1)
  grants.get(key(2))!.version++
  expect(canMove(rows[1])).toBe(false)
  rows[0].ruleStates = { position: { editable: false } }
  expect(canMove(rows[0])).toBe(false)
  rows[2].values.parentTaskId = key(12)
  expect(canMove(rows[2])).toBe(false)
  delete rows[2].values.position
  expect(prepare(rows, false).canMove(rows[2])).toBe(false)
})

it('never stages a partial renumbering over the plan limit', () => {
  const rows = Array.from({ length: 205 }, (_, i) => task(i + 1, null))
  expect(prepare(rows).change(rows.at(-1)!, rows, 202)).toBe('planLimit')
})
