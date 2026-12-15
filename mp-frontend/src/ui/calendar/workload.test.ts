import { canPlaceDuring, saturatedRanges, taskResourceIds, workload } from '@mp-crm/fullcalendar-gantt'
import { expect, it } from 'vitest'

const task = (id: string, start: number, end: number, assignee?: string) =>
  ({ id, start: new Date(start), end: new Date(end), assignee })

it('reports the full peak for each configured assignee, including idle people', () => {
  const limits = new Map([['mix', 1], ['studio', 2], ['idle', 1]])
  const tasks = [
    task('later', 20, 40, 'mix'), task('other', 3, 5, 'studio'), task('take', 10, 30, 'mix'),
    task('early', 0, 10, 'mix'), task('second', 3, 5, 'studio'), task('short', 25, 26, 'mix'),
    task('unassigned', 0, 50), task('external', 0, 50, 'guest'),
  ]
  expect(workload(tasks, limits)).toEqual(new Map([
    ['mix', { peak: 3, limit: 1, conflict: true }],
    ['studio', { peak: 2, limit: 2, conflict: false }],
    ['idle', { peak: 0, limit: 1, conflict: false }],
  ]))
})

it('counts one slot per resource per task and excludes all its allocations during a move', () => {
  const take = { ...task('take', 1, 3, 'singer'), additionalResourceIds: ['studio', 'mic', 'singer', 'mic'] }
  const guest = { ...task('guest', 2, 4), additionalResourceIds: ['mic'] }
  const rows = [take, guest]
  expect(taskResourceIds(take)).toEqual(['singer', 'studio', 'mic'])
  expect(taskResourceIds(guest)).toEqual(['mic'])
  const load = workload(rows, new Map([['mic', 1], ['studio', 1], ['singer', 1]]))
  expect(load.get('mic')).toEqual({ peak: 2, limit: 1, conflict: true })
  expect(load.get('studio')?.peak).toBe(1)
  expect(load.get('singer')?.peak).toBe(1)
  expect(saturatedRanges(rows, 'mic', 1, 'take')).toEqual([{ start: 2, end: 4 }])
  expect(saturatedRanges(rows, 'studio', 1, 'take')).toEqual([])
})

it('releases simultaneous finishes before counting adjacent starts and skips milestones and empty intervals', () => {
  const tasks = [
    task('one', 5, 10, 'a'), task('two', 2, 5, 'a'), task('three', 5, 7, 'a'), task('four', 0, 5, 'a'),
    task('empty', 5, 5, 'a'), { ...task('milestone', 1, 8, 'a'), milestone: true },
  ]
  expect(workload(tasks, new Map([['a', 2]])).get('a')).toEqual({ peak: 2, limit: 2, conflict: false })
})

it('counts assigned parents and recalculates a changed plan without modifying the previous result', () => {
  const limits = new Map([['a', 1]])
  const parent = task('parent', 0, 50, 'a')
  const child = { ...task('child', 20, 30, 'a'), parentId: 'parent' }
  const original = workload([parent, child], limits)
  const preview = workload([parent, { ...child, end: child.start, milestone: true }], limits)
  expect(preview.get('a')).toEqual({ peak: 1, limit: 1, conflict: false })
  expect(original.get('a')).toEqual({ peak: 2, limit: 1, conflict: true })
})

it('finds saturated spans across overlaps and merges adjacent changes of assignee load', () => {
  const tasks = [
    task('middle', 4, 8, 'a'), task('parent', 0, 15, 'a'), task('last', 9, 12, 'a'),
    task('early', 1, 4, 'a'), task('extra', 2, 5, 'a'), task('same', 9, 12, 'a'),
  ]
  expect(saturatedRanges(tasks, 'a', 2, 'drag')).toEqual([{ start: 1, end: 8 }, { start: 9, end: 12 }])
  expect(saturatedRanges(tasks, 'a', 3, 'drag')).toEqual([{ start: 2, end: 5 }, { start: 9, end: 12 }])
  expect(saturatedRanges(tasks, 'a', 4, 'drag')).toEqual([])
})

it('excludes the moving task, milestones, empty intervals and other assignees before finding busy time', () => {
  const tasks = [
    task('drag', 0, 10, 'a'), task('idle', 6, 6, 'a'), task('other', 0, 10, 'b'),
    { ...task('milestone', 1, 8, 'a'), milestone: true }, task('early', 2, 4, 'a'), task('next', 4, 6, 'a'),
  ]
  expect(saturatedRanges(tasks, 'a', 1, 'drag')).toEqual([{ start: 2, end: 6 }])
  expect(saturatedRanges(tasks, 'a', 2, 'drag')).toEqual([])
  expect(saturatedRanges(tasks, 'b', 1, 'other')).toEqual([])
})

it('requires a positive integer limit for a finite set of busy intervals', () => {
  expect(() => saturatedRanges([], 'a', 0, 'drag')).toThrow(RangeError)
  expect(() => saturatedRanges([], 'a', 1.5, 'drag')).toThrow(RangeError)
})

it('requires a positive overlap with a local shift unless overtime is allowed', () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute)
  const hours = { shifts: [
    { daysOfWeek: [1], startMinute: 540, endMinute: 720 },
    { daysOfWeek: [1], startMinute: 780, endMinute: 1080 },
  ] }
  const allowed = (start: Date, end: Date) => canPlaceDuring(start, end, hours)
  // 14 December is a Monday. The lunch break and overnight gap are closed.
  expect(allowed(local(14, 17), local(14, 17))).toBe(false)
  expect(allowed(local(14, 17), local(14, 19))).toBe(true)
  expect(allowed(local(14, 17, 59), local(14, 20))).toBe(true)
  expect(allowed(local(14, 18), local(14, 19))).toBe(false)
  expect(allowed(local(14, 12), local(14, 13))).toBe(false)
  expect(allowed(local(13, 19), local(14, 9))).toBe(false)
  expect(allowed(local(13, 19), local(14, 9, 1))).toBe(true)
  expect(allowed(local(14, 18), local(21, 9))).toBe(false)
  expect(allowed(local(14, 18), local(21, 10))).toBe(true)
  expect(allowed(local(14, 18), local(31, 8))).toBe(true)
  expect(canPlaceDuring(local(14, 19), local(14, 21), { ...hours, allowOvertime: true })).toBe(true)
  expect(canPlaceDuring(local(14, 19), local(14, 21), { shifts: [] })).toBe(true)
})
