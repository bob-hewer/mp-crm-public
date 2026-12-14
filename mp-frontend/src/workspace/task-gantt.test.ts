import { expect, it } from 'vitest'
import { taskRows } from '@mp-crm/fullcalendar-gantt'
import type { RecordRow } from '../records'
import type { Schema } from './schema'
import { changesForPlan, ganttModel, occupancyWindows, resourceModel } from './task-gantt'

const id = (n: number) => 'ce9100b6-47f4-4d37-b6ee-' + String(n).padStart(12, '0')
const start = '2026-03-20T08:30:00.000Z'
const end = '2026-03-20T10:30:00.000Z'
const row = (n: number): RecordRow => ({ id: id(n), version: n + 1,
  values: { name: 'Task ' + n, start, end, duration: 7200, parentTaskId: null, predecessors: [] } })
const fields = ['start', 'end', 'duration', 'deadline', 'predecessors', 'assignee', 'parentTask']
const schema: Schema = { object: 'Task', revision: 'r', maxHops: 2,
  fields: Object.fromEntries(fields.map(key => [key, { type: 'datetime', multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: 'datetime', sortable: true }] }])) }
const person = { ...row(1), values: { ...row(1).values, assigneeId: id(20), assigneeName: 'Alex' },
  relationAccess: { assignee: { canOpen: true } } }
const grants = new Map(Array.from({ length: 10 }, (_, index) =>
  [id(index), { version: index + 1, actions: ['update', 'relate'] }] as const))

it('distinguishes a projected empty collection from an omitted one', () => {
  const second = { ...row(2), values: { ...row(2).values, predecessors: null } }
  const empty = ganttModel([person, second])
  expect(empty.incomplete).toBe(false)
  expect(changesForPlan(schema, empty, [empty.tasks[0], { ...empty.tasks[1], predecessors: [person.id] }], grants))
    .toEqual([{ id: second.id, version: 3, values: { predecessors: [{ id: person.id }] } }])
  expect(ganttModel([{ ...row(2), values: { start, end } }]).incomplete).toBe(true)
})

it('projects only known dates and readable edges and cannot drop an omitted predecessor when editing another link', () => {
  const second: RecordRow = { ...row(2), values: { ...row(2).values, parentTaskId: id(1), predecessors: [
    { id: id(1), canOpen: true }, { name: 'Private', canOpen: false },
  ] }, relationAccess: { parentTask: { canOpen: true } } }
  const model = ganttModel([person, second, { ...row(3), values: {} }, { ...row(4), ruleStates: { start: { visible: false } } }])
  expect(model.tasks).toHaveLength(2)
  expect(model.incomplete).toBe(true)
  expect(model.tasks[1]).toMatchObject({ parentId: id(1), predecessors: [id(1)] })
  expect(changesForPlan(schema, model, [model.tasks[0], { ...model.tasks[1], predecessors: [] }], grants)).toBeUndefined()
})

it('keeps task versions, updates elapsed seconds only for resize and refuses a partial or unauthorized proposal', () => {
  const model = ganttModel([person, row(2)])
  const next = model.tasks.map(task => ({ ...task, end: new Date(+task.end + 600000) }))
  expect(changesForPlan(schema, model, next, grants)).toEqual([1, 2].map(n => ({
    id: id(n), version: n + 1, values: { end: '2026-03-20T10:40:00.000Z', duration: 7800 },
  })))
  const stale = new Map(grants)
  stale.delete(id(2))
  expect(changesForPlan(schema, model, next, stale)).toBeUndefined()
  expect(changesForPlan(schema, model, next.slice(1), grants)).toBeUndefined()
  const locked = ganttModel([person, { ...row(2), ruleStates: { duration: { editable: false } } }])
  expect(changesForPlan(schema, locked, next, grants)).toBeUndefined()
})

it('bounds the outline without losing deep tasks and preserves a real milestone', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ ...row(i),
    values: { ...row(i).values, parentTaskId: i ? id(i - 1) : null, ...(i === 8 && { milestone: true, end: start }) },
    relationAccess: { parentTask: { canOpen: true } } }))
  const model = ganttModel(rows.reverse())
  expect(model.incomplete).toBe(true)
  expect(taskRows(model.tasks)).toHaveLength(10)
  expect(model.tasks.find(task => task.id === id(8))?.milestone).toBe(true)
})

it('uses a visible person resource for its contact, keeps other bookings distinct and never assigns a room as a user', () => {
  const model = ganttModel([person])
  const contact = { ...row(5), values: { name: 'Alex', kind: 'person', contactId: id(20), capacity: 2 },
    relationAccess: { contact: { canOpen: true } } }
  const room = { ...row(6), values: { name: 'Hall', kind: 'place', capacity: 1 } }
  const data = resourceModel(model, [contact, room], [{ ...row(7), values: { ...row(7).values, resourceId: id(6), quantity: 1 } }], key => key)
  expect(data.rows).toHaveLength(2)
  expect(data.rows.map(row => row.id)).toContain(id(20))
  expect(data.limits.get(id(20))).toBe(2)
  expect(data.reservations[0].assignee).toBe(data.rows.find(row => row.title === 'Hall')?.id)
  const next = [{ ...model.tasks[0], assignee: data.reservations[0].assignee }]
  expect(changesForPlan(schema, model, next, grants)).toBeUndefined()
})

it('splits a multi-year resource timeline at both planning boundaries, starting with the center', () => {
  const range = { start: new Date('2024-02-01'), end: new Date('2027-06-02') }
  const ids = Array.from({ length: 205 }, (_, i) => id(i + 1))
  const windows = occupancyWindows(range, ids)
  expect(windows).toHaveLength(12)
  const center = (+range.start + +range.end) / 2
  expect(+windows[0].start).toBeLessThan(center)
  expect(+windows[0].end).toBeGreaterThan(center)
  for (const window of windows) {
    expect(window.ids.length).toBeLessThanOrEqual(100)
    expect(+window.end - +window.start).toBeLessThanOrEqual(366 * 86400000)
  }
  for (const user of ids) {
    const intervals = windows.filter(w => w.ids.includes(user)).sort((a, b) => +a.start - +b.start)
    expect(intervals[0].start).toEqual(range.start)
    expect(intervals.at(-1)?.end).toEqual(range.end)
    for (const [i, period] of intervals.entries()) if (i) expect(period.start).toEqual(intervals[i - 1].end)
  }
})
