import { createCapacitySchedule, type GanttTask } from '@mp-crm/fullcalendar-gantt'
import { expect, it } from 'vitest'

const hour = { years: 0, months: 0, days: 0, milliseconds: 3_600_000 }
const at = (hours: number) => new Date(hours * hour.milliseconds)
const edit = (start: number, end: number, assignee = 'studio') =>
  ({ id: 'take', start: at(start), end: at(end), assignee })
const studio = new Map([['studio', 1]])

function task(id: string, start: number, end: number, options?: Partial<GanttTask>): GanttTask {
  return { ...edit(start, end), id, title: id, color: 'blue', milestone: start === end, ...options }
}

it('snaps a reassigned bar to the closer free edge and reuses the preview for a repeated snap', () => {
  const tasks = [task('take', 4, 6, { assignee: 'mix' }), task('busy', 3, 8)]
  const plan = createCapacitySchedule(tasks, studio)
  const before = plan(edit(4, 6), false, hour)!
  expect(before[0]).toMatchObject(edit(1, 3))
  expect(before[1]).toBe(tasks[1])
  expect(plan(edit(4, 6), false, { ...hour })).toBe(before)
  expect(plan(edit(4, 6, 'mix'), false, hour)).toBe(tasks)
  expect(plan(edit(5, 7), false, hour)?.[0]).toMatchObject(edit(8, 10))
  expect(plan(edit(4.5, 6.5), false, hour)?.[0]).toMatchObject(edit(1, 3))
  expect(tasks[0]).toMatchObject(edit(4, 6, 'mix'))
})

it('replaces only the grabbed resource and keeps source lanes distinct in the snap cache', () => {
  const take = task('take', 4, 6, { assignee: 'singer', additionalResourceIds: ['studio', 'mic'] })
  const tasks = [take]
  const plan = createCapacitySchedule(tasks, studio)
  const swap = (sourceResourceId: string, target: string) => ({ ...edit(4, 6, target), sourceResourceId })
  const room = plan(swap('studio', 'hall'), false, hour)!
  expect(room[0]).toMatchObject({ assignee: 'singer', additionalResourceIds: ['hall', 'mic'] })
  expect(plan(swap('studio', 'hall'), false, hour)).toBe(room)
  expect(plan(swap('absent', 'hall'), false, hour)).toBeNull()
  expect(plan(swap('studio', 'singer'), false, hour)).toBeNull()
  expect(plan(swap('studio', 'mic'), false, hour)).toBeNull()
  expect(plan(edit(4, 6, 'mic'), false, hour)).toBeNull()
  expect(plan(swap('mic', 'mic'), false, hour)).toBe(tasks)
  expect(plan(swap('singer', 'producer'), false, hour)?.[0])
    .toMatchObject({ assignee: 'producer', additionalResourceIds: ['studio', 'mic'] })
  expect(plan(edit(4, 6, 'producer'), false, hour)?.[0])
    .toMatchObject({ assignee: 'producer', additionalResourceIds: ['studio', 'mic'] })
  expect(take).toMatchObject({ assignee: 'singer', additionalResourceIds: ['studio', 'mic'] })
})

it('finds a common opening even when the nearest individual openings are occupied on other lanes', () => {
  const rows = [
    task('take', 0, 2, { assignee: 'singer', additionalResourceIds: ['studio', 'mic'] }),
    task('session', 4, 8), task('practice', 2, 4, { assignee: 'singer' }),
  ]
  const limits = new Map([['singer', 1], ['studio', 1], ['mic', 1]])
  const fixed = [edit(8, 10, 'mic')]
  const plan = createCapacitySchedule(rows, limits, fixed)
  // The proposed time conflicts only with the studio. The singer and mic
  // block both edges of that interval, leaving 00–02 and 10–12 available.
  expect(plan(edit(5, 7, 'singer'), false, hour)?.[0]).toMatchObject(edit(0, 2, 'singer'))
  expect(plan(edit(6, 8, 'singer'), false, hour)?.[0]).toMatchObject(edit(10, 12, 'singer'))
  expect(plan({ ...edit(0, 8, 'singer'), part: 'right' }, false, hour)?.[0]).toMatchObject(edit(0, 2, 'singer'))
  expect(plan({ ...edit(5, 5, 'singer'), part: 'right' }, false, hour)?.[0].milestone).toBe(true)
})

it('rechecks hidden equipment for a successor shifted by automatic planning', () => {
  const rows = [
    task('take', 1, 3),
    task('master', 3, 5, { assignee: 'mix', additionalResourceIds: ['mic'], predecessors: ['take'] }),
  ]
  const plan = createCapacitySchedule(rows, new Map([['mic', 1]]), [edit(7, 10, 'mic')])
  expect(plan(edit(4, 6), true, hour)?.[1]).toMatchObject({ start: at(5), end: at(7) })
  expect(plan(edit(4, 6), false, hour)?.[1]).toBe(rows[1])
})

it('checks every resource shift when moving, replacing equipment or shifting a successor', () => {
  const time = (hour: number) => new Date(2026, 11, 14, hour)
  const window = (start: number, end: number) => ({ start: time(start), end: time(end) })
  const shifts = new Map([['mic', { shifts: [{ daysOfWeek: [1], startMinute: 540, endMinute: 1080 }] }]])
  const tasks = [
    { ...task('take', 0, 1, { additionalResourceIds: ['camera'] }), ...window(18, 19) },
    { ...task('master', 1, 2, { predecessors: ['take'], additionalResourceIds: ['mic'] }), ...window(16, 18) },
  ]
  const plan = createCapacitySchedule(tasks, new Map(), [], shifts)
  const swap = { id: 'take', sourceResourceId: 'camera', assignee: 'mic' }
  expect(plan({ ...swap, ...window(18, 19) }, false, hour)).toBeNull()
  expect(plan({ ...swap, ...window(17, 19) }, false, hour)?.[0].additionalResourceIds).toEqual(['mic'])
  expect(plan({ id: 'master', ...window(18, 20) }, false, hour)).toBeNull()
  expect(plan({ id: 'take', ...window(16, 18) }, true, hour)).toBeNull()
  expect(plan({ id: 'take', ...window(15, 17) }, true, hour)?.[1]).toMatchObject(window(17, 19))
})

it('counts only full load, excludes the moving task and ignores milestones', () => {
  const plan = createCapacitySchedule([
    task('take', 0, 3), task('a', 1, 5), task('b', 4, 8), task('point', 2, 2),
  ], new Map([['studio', 2]]))
  expect(plan(edit(1, 4), false, hour)?.[0]).toMatchObject(edit(1, 4))
  expect(plan(edit(3.5, 6.5), false, hour)?.[0]).toMatchObject(edit(5, 8))
  expect(plan(edit(4, 4), false, hour)?.[0]).toMatchObject({ ...edit(4, 4), milestone: true })
})

it('stops the resized edge at the first blocker without moving the fixed endpoint', () => {
  const plan = createCapacitySchedule([task('take', 5, 8), task('before', 1, 4), task('after', 9, 12)], studio)
  expect(plan({ ...edit(2, 8), part: 'left' }, false, hour)?.[0]).toMatchObject(edit(4, 8))
  expect(plan({ ...edit(5, 15), part: 'right' }, false, hour)?.[0]).toMatchObject(edit(5, 9))
  expect(plan({ ...edit(5, 5), part: 'right' }, false, hour)?.[0]).toMatchObject({ milestone: true })
})

it('prefers a farther full gap over a nearby short one', () => {
  const plan = createCapacitySchedule([task('take', 0, 4), task('a', 4, 8), task('b', 10, 11)], studio)
  expect(plan(edit(7, 11), false, hour)?.[0]).toMatchObject(edit(11, 15))
})

it('shortens inside dependency and inherited deadline bounds only down to one real snap', () => {
  const tasks = [
    task('take', 3, 7, { assignee: 'mix', parentId: 'root', predecessors: ['before'] }),
    task('before', 1, 3, { assignee: 'mix' }), task('root', 1, 10, { assignee: undefined, deadline: at(10) }),
    task('busy', 3, 9),
  ]
  const plan = createCapacitySchedule(tasks, studio)
  expect(plan(edit(3, 7), true, hour)?.[0]).toMatchObject({ ...edit(9, 10), milestone: false })
  expect(plan(edit(3, 7), true, { ...hour, milliseconds: 2 * hour.milliseconds })).toBeNull()
  expect(plan(edit(3, 7), false, hour)?.[0]).toMatchObject(edit(-1, 3))
})

it('keeps bars shorter than a coarse snap intact or rejects a smaller opening', () => {
  const take = task('take', 3, 3.5, { assignee: 'mix', predecessors: ['before'], deadline: at(5) })
  const before = task('before', 1, 3, { assignee: 'mix' })
  const plan = (until: number) => createCapacitySchedule([take, before, task('busy', 3, until)], studio)
  expect(plan(4.5)(edit(3, 3.5), true, hour)?.[0]).toMatchObject(edit(4.5, 5))
  expect(plan(4.75)(edit(3, 3.5), true, hour)).toBeNull()
})

it('rechecks all shifted tasks and backs up to the nearest opening on a successor’s lane', () => {
  const tasks = [
    task('take', 1, 3), task('master', 3, 5, { assignee: 'mix', predecessors: ['take'] }),
    task('busy', 7, 10, { assignee: 'mix' }),
  ]
  const plan = createCapacitySchedule(tasks, new Map([['mix', 1]]))
  const rows = plan(edit(4, 6), true, hour)!
  expect(rows[0]).toMatchObject(edit(3, 5))
  expect(rows[1]).toMatchObject({ start: at(5), end: at(7) })
  expect(rows[2]).toBe(tasks[2])
  expect(plan(edit(4, 6), false, hour)?.[1]).toBe(tasks[1])
})

it('rejects a conflicting link reconciliation and invalid proposals without mutating the plan', () => {
  const tasks = [
    task('before', 1, 5, { assignee: 'mix' }),
    task('take', 2, 4, { predecessors: ['before'] }), task('busy', 6, 9),
  ]
  const plan = createCapacitySchedule(tasks, studio)
  expect(plan(null, true, hour)).toBeNull()
  expect(plan(null, false, hour)).toBe(tasks)
  expect(plan(edit(5, 2), false, hour)).toBeNull()
  expect(plan({ ...edit(1, 4), id: 'missing' }, true, hour)).toBeNull()
  expect(tasks[1]).toMatchObject(edit(2, 4))
})

it('counts fixed work from other lists without scheduling it, even with the same local ID', () => {
  const local = [task('take', 1, 3), task('second', 3, 6)]
  const fixed = [edit(4, 8), edit(7, 9)]
  const plan = createCapacitySchedule(local, new Map([['studio', 2]]), fixed)
  expect(plan(edit(2, 4), false, hour)?.[0]).toMatchObject(edit(2, 4))
  const moved = plan(edit(4, 6), false, hour)!
  expect(moved).toHaveLength(2)
  expect(moved[0]).toMatchObject(edit(2, 4))
  expect(moved[1]).toBe(local[1])
  expect(plan(edit(7, 9), true, hour)?.[0]).toMatchObject(edit(8, 10))
  expect(plan({ ...edit(1, 8), part: 'right' }, false, hour)?.[0]).toMatchObject(edit(1, 4))
  expect(fixed).toEqual([edit(4, 8), edit(7, 9)])
})

it('preserves a reservation when a dependency pushes a successor into a different list’s booking', () => {
  const rows = [task('take', 1, 3), task('master', 3, 5, { assignee: 'mix', predecessors: ['take'] })]
  const fixed = [edit(7, 10, 'mix')]
  const plan = createCapacitySchedule(rows, new Map([['mix', 1]]), fixed)
  expect(plan(edit(4, 6), true, hour)?.[1]).toMatchObject({ start: at(5), end: at(7) })
  expect(plan({ ...edit(7, 9), id: 'foreign' }, true, hour)).toBeNull()
})

it('checks new assignments, resizes and propagated changes even without a capacity limit', () => {
  const local = (hour: number) => new Date(2026, 11, 14, hour)
  const window = (start: number, end: number) => ({ start: local(start), end: local(end) })
  const shifts = new Map([['mix', { shifts: [{ daysOfWeek: [1], startMinute: 540, endMinute: 1080 }] }]])
  const tasks = [
    { ...task('take', 0, 1), ...window(14, 16) },
    { ...task('master', 1, 2, { predecessors: ['take'], assignee: 'mix' }), ...window(16, 19) },
  ]
  const plan = createCapacitySchedule(tasks, new Map(), [], shifts)
  expect(plan({ id: 'take', ...window(18, 19), assignee: 'mix' }, false, hour)).toBeNull()
  expect(plan({ id: 'master', ...window(18, 19), part: 'left' }, false, hour)).toBeNull()
  expect(plan({ id: 'master', ...window(19, 19), part: 'left' }, false, hour)?.[1].milestone).toBe(true)
  expect(plan({ id: 'take', ...window(15, 17) }, true, hour)?.[1]).toMatchObject(window(17, 20))
  expect(plan({ id: 'take', ...window(16, 18) }, true, hour)).toBeNull()
  expect(plan({ id: 'take', ...window(16, 18) }, false, hour)?.[1]).toBe(tasks[1])
})

it('rejects a nearer free slot outside the shift before accepting a capacity fallback', () => {
  const time = (hour: number) => new Date(2026, 11, 14, hour)
  const hours = new Map([['studio', { shifts: [{ daysOfWeek: [1], startMinute: 540, endMinute: 1080 }] }]])
  const take = { ...task('take', 0, 2), start: time(10), end: time(12) }
  const fixed = [{ assignee: 'studio', start: time(14), end: time(18) }]
  const plan = createCapacitySchedule([take], studio, fixed, hours)
  expect(plan({ id: 'take', start: time(16), end: time(18) }, false, hour)?.[0])
    .toMatchObject({ start: time(12), end: time(14) })
})

it('searches neighbouring working days when both edges of a reservation fall outside shifts', () => {
  const span = (day: number, start: number, end: number) => ({
    start: new Date(2026, 11, day, start), end: new Date(2026, 11, day, end),
  })
  const hours = new Map([['studio', { shifts: [{ daysOfWeek: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080 }] }]])
  const take = { ...task('take', 0, 1), ...span(14, 11, 12) }
  const fixed = [{ assignee: 'studio', ...span(16, 9, 18) }]
  const plan = createCapacitySchedule([take], studio, fixed, hours)
  expect(plan({ id: 'take', ...span(16, 10, 11) }, false, hour)?.[0]).toMatchObject(span(15, 17, 18))
  expect(plan({ id: 'take', ...span(16, 16, 17) }, false, hour)?.[0]).toMatchObject(span(17, 9, 10))
  const monday = createCapacitySchedule([take], studio, [{ assignee: 'studio', ...span(14, 9, 18) }], hours)
  expect(monday({ id: 'take', ...span(14, 10, 11) }, false, hour)?.[0]).toMatchObject(span(15, 9, 10))
})

it('reuses unchanged availability across snaps but checks a different lane', () => {
  let reads = 0
  const reservation = { ...task('booked', 4, 6), assignee: 'studio', get start() { reads++; return at(4) } }
  const moving = task('take', 1, 2)
  const plan = createCapacitySchedule([moving, task('other', 7, 9, { assignee: 'hall' })],
    new Map([['studio', 1], ['hall', 1]]), [reservation])
  expect(plan(edit(2, 3), true, hour)?.[0].start).toEqual(at(2))
  const initial = reads
  expect(initial).toBeGreaterThan(0)
  expect(plan(edit(4, 5), true, hour)?.[0].start).toEqual(at(3))
  expect(plan(edit(5, 6), true, hour)?.[0].start).toEqual(at(6))
  expect(reads).toBe(initial)
  expect(plan(edit(7, 8, 'hall'), true, hour)?.[0].start).toEqual(at(6))
  expect(plan(edit(7, 8), true, hour)?.[0].start).toEqual(at(7))
})

it('does not approve a local edit when an unrelated lane is already over capacity', () => {
  const limits = new Map([['studio', 1], ['hall', 1]])
  const fixed = [edit(1, 4, 'hall'), edit(2, 5, 'hall')]
  const plan = createCapacitySchedule([task('take', 1, 2)], limits, fixed)
  expect(plan(edit(2, 3), true, hour)).toBeNull()
  expect(plan(edit(3, 4), false, hour)).toBeNull()
})
