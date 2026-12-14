import { expect, it } from 'vitest'
import { createSchedule, type GanttTask } from '@mp-crm/fullcalendar-gantt'

const halfHour = { years: 0, months: 0, days: 0, milliseconds: 1800000 }
const at = (hours: number) => new Date(hours * 3_600_000)
const edit = (id: string, start: number, end: number) => ({ id, start: at(start), end: at(end) })
function task(id: string, start: number, end: number, options?: Partial<GanttTask>): GanttTask {
  return { ...edit(id, start, end), title: id, color: 'blue', milestone: start === end, ...options }
}

it('keeps links but moves only the edited row in manual mode', () => {
  const tasks = [task('a', 1, 4), task('b', 5, 7, { predecessors: ['a'], deadline: at(9) })]
  const plan = createSchedule(tasks)
  expect(plan(edit('b', 2, 4), false)).toEqual([tasks[0], { ...tasks[1], ...edit('b', 2, 4) }])
  expect(plan(edit('a', 5, 9), false)?.[1]).toBe(tasks[1])
  expect(plan(edit('b', 7, 10), false)).toBeNull()
  expect(plan(edit('b', 4, 3), false)).toBeNull()
  expect(plan(edit('b', 3, 3), false)?.[1]).toMatchObject({ ...edit('b', 3, 3), milestone: true })
})

it('preserves slack, joins at the latest finish and previews each snap from the initial state', () => {
  const tasks = [
    task('join', 11, 13, { predecessors: ['b', 'c'] }),
    task('a', 1, 4),
    task('b', 5, 7, { predecessors: ['a'] }),
    task('c', 9, 10, { predecessors: ['a'] }),
  ]
  const plan = createSchedule(tasks)
  const first = plan(edit('a', 1, 9), halfHour)!
  expect(first[0]).toBe(tasks[0])
  expect(first[2]).toMatchObject(edit('b', 9, 11))
  expect(first[3]).toBe(tasks[3])
  const next = plan(edit('a', 1, 12), halfHour)!
  expect(next[2]).toMatchObject(edit('b', 12, 14))
  expect(next[3]).toMatchObject(edit('c', 12, 13))
  expect(next[0]).toMatchObject(edit('join', 14, 16))
  expect(plan(edit('a', 1, 12), halfHour)).toBe(next)
  expect(plan(edit('a', 1, 4), halfHour)).toBe(tasks)
  expect(tasks[2]).toMatchObject(edit('b', 5, 7))
  expect(first[2]).toMatchObject(edit('b', 9, 11))
})

it('also shifts an edited successor, preserving the requested duration', () => {
  const tasks = [task('a', 1, 4), task('b', 5, 7, { predecessors: ['a'] })]
  const plan = createSchedule(tasks)
  expect(plan(edit('b', 1, 4), halfHour)?.[1]).toMatchObject(edit('b', 4, 7))
  expect(plan(edit('b', 1, 1), halfHour)?.[1]).toMatchObject({ ...edit('b', 4, 4), milestone: true })
  expect(createSchedule(plan(edit('b', 1, 4), false)!)(null, halfHour)?.[1]).toMatchObject(edit('b', 4, 7))
})

it('shortens successors against deadlines, keeps one snap and rejects overflow atomically', () => {
  const tasks = [
    task('a', 1, 4),
    task('b', 4, 8, { predecessors: ['a'], deadline: at(8) }),
    task('c', 5, 7, { predecessors: ['a'], deadline: at(8) }),
  ]
  const plan = createSchedule(tasks)
  expect(plan(edit('a', 1, 6), halfHour)?.[1]).toMatchObject(edit('b', 6, 8))
  const last = plan(edit('a', 1, 7.5), halfHour)!
  expect(last[1]).toMatchObject({ ...edit('b', 7.5, 8), milestone: false })
  expect(last[2]).toMatchObject({ ...edit('c', 7.5, 8), milestone: false })
  expect(plan(edit('a', 1, 8), halfHour)).toBeNull()
  expect(plan(edit('a', 1, 9), halfHour)).toBeNull()
  expect(plan(edit('a', 1, 4), halfHour)).toBe(tasks)
})

it('expands ancestors only to the final dates of a constrained child', () => {
  const tasks = [
    task('project', 7, 15), task('recording', 8, 14.5, { parentId: 'project', deadline: at(17) }),
    task('drums', 8.5, 10.5, { parentId: 'recording' }),
    task('guitars', 11.5, 13.5, { parentId: 'recording', predecessors: ['drums'] }),
  ]
  const plan = createSchedule(tasks)
  const moved = plan(edit('guitars', 4.5, 13.5), halfHour)!
  expect(moved[3]).toMatchObject(edit('guitars', 10.5, 17))
  expect(moved[1]).toMatchObject(edit('recording', 8, 17))
  expect(moved[0]).toMatchObject(edit('project', 7, 17))
  const earlier = plan(edit('drums', 6, 8), halfHour)!
  expect(earlier[1]).toMatchObject(edit('recording', 6, 14.5))
  expect(earlier[0]).toMatchObject(edit('project', 6, 15))
})

it('expands ancestors only outwards, shifts the subtree together, then clips it to the reduced parent', () => {
  const tasks = [
    task('child', 14, 18, { parentId: 'root' }),
    task('root', 10, 20),
    task('nested', 15, 16, { parentId: 'child' }),
  ]
  const plan = createSchedule(tasks)
  const grown = plan(edit('child', 14, 22), halfHour)!
  expect(grown[1]).toMatchObject(edit('root', 10, 22))
  expect(createSchedule(grown)(edit('child', 14, 18), halfHour)?.[1]).toBe(grown[1])
  const moved = plan(edit('root', 16, 22), halfHour)!
  expect(moved[0]).toMatchObject(edit('child', 16, 20))
  expect(moved[2]).toMatchObject(edit('nested', 17, 18))
  const clipped = createSchedule(moved)(edit('root', 16, 17), halfHour)!
  expect(clipped[0]).toMatchObject(edit('child', 16, 17))
  expect(clipped[2]).toMatchObject(edit('nested', 16, 17))
})

it('keeps milestone children as points while trimming and moving their branch', () => {
  const tasks = [
    task('root', 1, 10),
    task('a', 2, 8, { parentId: 'root' }),
    task('point', 7, 7, { parentId: 'a' }),
  ]
  const plan = createSchedule(tasks)
  expect(plan(edit('root', 1, 5), halfHour)?.[2]).toMatchObject({ ...edit('point', 5, 5), milestone: true })
  expect(plan(edit('root', 5, 5), halfHour)).toBeNull()
  expect(plan(edit('root', 5, 5.5), halfHour)?.[1]).toMatchObject(edit('a', 5, 5.5))
  expect(plan(edit('point', 9, 9), halfHour)?.[2]).toMatchObject({ ...edit('point', 9, 9), milestone: true })
})

it('limits the entire subtree by ancestor deadlines without inventing explicit deadlines', () => {
  const tasks = [
    task('root', 1, 7, { deadline: at(14) }),
    task('child', 2, 6, { parentId: 'root', deadline: at(13) }),
    task('nested', 3, 5, { parentId: 'child' }),
  ]
  const plan = createSchedule(tasks)
  const limited = plan({ ...edit('root', 1, 7), deadline: at(8) }, halfHour)!
  expect(limited[1].deadline).toEqual(at(8))
  expect(limited[2].deadline).toBeUndefined()
  expect(createSchedule(limited)(edit('nested', 5, 9), halfHour)?.[2]).toMatchObject(edit('nested', 5, 8))
  expect(createSchedule(limited)(edit('nested', 9, 10), halfHour)).toBeNull()
})

it('propagates through shifted subtrees and rejects dependency and hierarchy cycles', () => {
  const tasks = [
    task('a', 1, 4),
    task('root', 5, 10, { predecessors: ['a'] }),
    task('child', 5, 7, { parentId: 'root' }),
    task('other', 7, 8, { predecessors: ['child'] }),
  ]
  const changed = createSchedule(tasks)(edit('a', 1, 8), halfHour)!
  expect(changed[1]).toMatchObject(edit('root', 8, 13))
  expect(changed[2]).toMatchObject(edit('child', 8, 10))
  expect(changed[3]).toMatchObject(edit('other', 10, 11))
  expect(createSchedule([{ ...tasks[0], predecessors: ['root'] }, ...tasks.slice(1)])(null, halfHour)).toBeNull()
  expect(createSchedule([task('a', 1, 1, { predecessors: ['b'] }), task('b', 1, 1, { predecessors: ['a'] })])(null, halfHour)).toBeNull()
})

it('distinguishes an explicit point from dragging a positive interval entirely beyond the deadline', () => {
  const plan = createSchedule([task('take', 1, 4, { deadline: at(8) })])
  expect(plan(edit('take', 7, 9), halfHour)?.[0]).toMatchObject(edit('take', 7, 8))
  expect(plan(edit('take', 8, 8), halfHour)?.[0]).toMatchObject({ ...edit('take', 8, 8), milestone: true })
  expect(plan(edit('take', 8, 10), halfHour)).toBeNull()
  expect(plan(edit('take', 9, 10), halfHour)).toBeNull()
})

it('rejects an impossible conflict between a parent and its own earlier work', () => {
  const plan = createSchedule([
    task('child', 2, 4, { parentId: 'parent' }),
    task('parent', 1, 5, { predecessors: ['child'] }),
  ])
  expect(plan(null, halfHour)).toBeNull()
})

it('uses the active grid when clipping successors and never stretches an existing short task', () => {
  const week = { ...halfHour, days: 7, milliseconds: 0 }
  const plan = createSchedule([
    task('a', 0, 1),
    task('b', 1, 400, { predecessors: ['a'], deadline: at(400) }),
  ])
  expect(plan(edit('a', 0, 300), halfHour)?.[1]).toMatchObject(edit('b', 300, 400))
  expect(plan(edit('a', 0, 300), week)).toBeNull()
  expect(plan(edit('a', 0, 232), week)?.[1]).toMatchObject(edit('b', 232, 400))
  const short = createSchedule([
    task('a', 0, 1), task('b', 1, 2, { predecessors: ['a'], deadline: at(4) }),
  ])
  expect(short(edit('a', 0, 3), week)?.[1]).toMatchObject(edit('b', 3, 4))
  expect(short(edit('a', 0, 3.5), week)).toBeNull()
})

it('preserves one actual civil month including leap days and clips only an explicit point to zero', () => {
  const month = { ...halfHour, months: 1, milliseconds: 0 }
  const jan = new Date(2024, 0, 1)
  const feb = new Date(2024, 1, 1)
  const mar = new Date(2024, 2, 1)
  const plan = createSchedule([
    { ...task('a', 0, 1), start: jan, end: jan, milestone: true },
    { ...task('b', 1, 2), start: jan, end: mar, deadline: mar, predecessors: ['a'] },
  ])
  expect(plan({ id: 'a', start: feb, end: feb }, month)?.[1].start).toEqual(feb)
  const late = new Date(2024, 1, 2)
  expect(plan({ id: 'a', start: late, end: late }, month)).toBeNull()
  expect(plan({ id: 'b', start: feb, end: feb }, month)?.[1]).toMatchObject({ milestone: true, deadline: undefined })
})
