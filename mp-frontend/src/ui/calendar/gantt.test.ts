import {
  canConnect, canReparent, createSchedule, dependencyRoute, maxTaskDepth, movePoint, projectTask, taskRows, type GanttTask,
} from '@mp-crm/fullcalendar-gantt'
import { expect, it } from 'vitest'
import { gridBlend, gridInterval, gridMarks } from './timeline-grid'
import { presetFor, shiftViewport, timelineOverscan, timelineScale } from './timeline-scale'

const halfHour = { years: 0, months: 0, days: 0, milliseconds: 1800000 }
const at = (hour: number) => new Date(2026, 11, 14, hour)
const task = (id: string, start: number, end: number, predecessors: string[] = []): GanttTask => ({
  id, title: id, color: 'blue', start: at(start), end: at(end), milestone: start === end, predecessors,
})

const axis = (duration: Partial<Parameters<typeof movePoint>[2]['snapDuration']>) => ({
  start: new Date(2024, 0, 1), end: new Date(2030, 0, 1), snapWidth: 32,
  snapDuration: { years: 0, months: 0, days: 0, milliseconds: 0, ...duration },
})

it('moves points by calendar steps from their original day and time', () => {
  const point = new Date(2026, 11, 14, 14, 30)
  expect(movePoint(point, 32, axis({ months: 1 }))).toEqual(new Date(2027, 0, 14, 14, 30))
  expect(movePoint(point, -64, axis({ days: 7 }))).toEqual(new Date(2026, 10, 30, 14, 30))
  expect(movePoint(new Date(2026, 0, 31), 32, axis({ months: 1 }))).toEqual(new Date(2026, 1, 28))
  expect(movePoint(new Date(2024, 1, 29), 32, axis({ years: 1 }))).toEqual(new Date(2025, 1, 28))
  expect(movePoint(point, 128, axis({ years: 1 }))).toEqual(new Date(2030, 11, 14, 14, 30))
})

it('moves a hidden endpoint by the same snaps regardless of the visible window', () => {
  const clipped = { ...axis(halfHour), start: at(8), end: at(18) }
  expect(movePoint(at(-48), 64, clipped)).toEqual(at(-47))
  expect(movePoint(at(72), -64, clipped)).toEqual(at(71))
  expect(movePoint(at(17), 64, clipped)).toEqual(at(18))
  expect(movePoint(at(17), Number.MAX_VALUE, clipped)).toBeNull()
})

it('preserves local time for days and elapsed time for half-hour steps across daylight saving', () => {
  const eve = new Date(2026, 2, 28, 14, 30)
  expect(movePoint(eve, 32, axis({ days: 1 }))).toEqual(new Date(2026, 2, 29, 14, 30))
  const before = new Date(2026, 2, 29, 1, 45)
  const milliseconds = 30 * 60 * 1000
  expect(movePoint(before, 32, axis({ milliseconds }))).toEqual(new Date(+before + milliseconds))
})

it('distinguishes manual overlap from the automatic shift of both neighbours', () => {
  const tasks = [
    task('setup', 8, 10),
    { ...task('record', 10, 12, ['setup']), deadline: at(14) },
    task('ready', 15, 15, ['record']),
    task('mix', 16, 18, ['ready']),
  ]
  const plan = createSchedule(tasks)
  const move = (start: number, end: number, auto: false | typeof halfHour) => plan({ id: 'record', start: at(start), end: at(end) }, auto)
  expect(move(9, 11, false)?.[1].start).toEqual(at(9))
  expect(move(9, 11, halfHour)?.[1]).toMatchObject({ start: at(10), end: at(12) })
  expect(move(10, 15, false)).toBeNull()
  expect(move(11, 11, false)?.[1].milestone).toBe(true)
  expect(plan({ id: 'ready', start: at(17), end: at(17) }, false)?.[3]).toBe(tasks[3])
  expect(plan({ id: 'ready', start: at(17), end: at(17) }, halfHour)?.[3]).toMatchObject({ start: at(17), end: at(19) })
})

it('allows date conflicts but rejects missing links, duplicates and cycles through parents or milestones', () => {
  const tasks = [task('a', 8, 8), task('b', 8, 8, ['a']), task('c', 8, 8, ['b']), task('d', 8, 9)]
  expect(canConnect(tasks, 'c', 'd')).toBe(true)
  expect(canConnect(tasks, 'b', 'b')).toBe(false)
  expect(canConnect(tasks, 'a', 'b')).toBe(false)
  expect(canConnect(tasks, 'c', 'a')).toBe(false)
  expect(canConnect(tasks, 'd', 'a')).toBe(true)
  const tree = [{ ...tasks[0], parentId: 'd' }, ...tasks.slice(1)]
  expect(canConnect(tree, 'd', 'a')).toBe(false)
  expect(canConnect(tree, 'd', 'b')).toBe(true)
  expect(canConnect(tasks, 'a', 'missing')).toBe(false)
})

it('rejects reparenting cycles through branches and predecessors independently of scheduling mode', () => {
  const tasks = [
    task('root', 8, 12),
    { ...task('branch', 8, 10), parentId: 'root' },
    { ...task('leaf', 9, 10, ['prior']), parentId: 'branch' },
    task('prior', 8, 9),
    task('next', 10, 11, ['branch']),
  ]
  expect(canReparent(tasks, 'leaf')).toBe(true)
  expect(canReparent(tasks, 'leaf', 'branch')).toBe(true)
  expect(canReparent(tasks, 'leaf', 'root')).toBe(true)
  expect(canReparent(tasks, 'branch', 'next')).toBe(true)
  expect(canConnect(tasks, 'branch', 'next')).toBe(false)
  expect(canReparent(tasks, 'root', 'leaf')).toBe(false)
  expect(canReparent(tasks, 'root', 'prior')).toBe(false)
  expect(canReparent(tasks, 'next', 'leaf')).toBe(false)
  expect(canReparent(tasks, 'leaf', 'leaf')).toBe(false)
  expect(canReparent(tasks, 'missing')).toBe(false)
  expect(canReparent(tasks, 'missing', 'root')).toBe(false)
  expect(canReparent(tasks, 'leaf', 'missing')).toBe(false)
})

it('allows four levels of tasks in any source order and rejects invalid branches', () => {
  expect(maxTaskDepth).toBe(4)
  const row = (id: string, parentId?: string) => ({ id, parentId, title: id })
  const rows = [row('d', 'c'), row('b', 'a'), row('c', 'b'), row('a')]
  expect(taskRows(rows)).toEqual(rows.map((item, order) => ({ ...item, parentId: item.parentId ?? '', order })))
  expect(() => taskRows([...rows, row('e', 'd')])).toThrow(RangeError)
  expect(() => taskRows([row('a', 'b'), row('b', 'a')])).toThrow(RangeError)
  expect(() => taskRows([row('a', 'b')])).toThrow(/Unknown/)
  expect(() => taskRows([row('a'), row('a')])).toThrow(/Duplicate/)
})

const crossing = (start: number, end: number, y = 60, width = 800) =>
  projectTask(task('parent', start, end), { id: 'parent', top: y - 20, height: 40 }, {
    ...axis({ days: 1 }), width, minWidth: 0, project: date => (+date - +at(0)) / 3600000 * 20,
  })

it('chooses the shorter detour including the final approach and favours the left on ties', () => {
  const parent = crossing(2, 22)
  const { left, right } = parent.obstacle!
  // The target may be close to the left even when the source is on the right.
  const path = (target: number) => dependencyRoute({ x: 288, y: 20 }, { x: target, y: 100 }, [parent])
  expect(path(140)).toContainEqual({ x: left, y: 40 })
  expect(path(193)).toContainEqual({ x: left, y: 40 })
  expect(path(240)).toContainEqual({ x: right, y: 40 })
})

it('routes around clipped bars and changes sides between overlapping rows in both directions', () => {
  const lower = crossing(9, 22, 100, 320)
  const upper = crossing(0, 10, 60, 320)
  expect(lower.finish).toBeNull()
  expect(upper.start).toBeNull()
  const route = (from: number, to: number) =>
    dependencyRoute({ x: 181, y: from }, { x: 194, y: to }, [upper, lower])
  for (const points of [route(20, 140), route(140, 20)]) {
    expect(points).toContainEqual({ x: upper.obstacle!.right, y: 80 })
    expect(points).toContainEqual({ x: lower.obstacle!.left, y: 80 })
  }
})

it('keeps all zoom presets available and resists flickering around grid thresholds', () => {
  for (const [step, count] of [['Hour', 24], ['Day', 7], ['Week', 4], ['Month', 12], ['Year', 5]] as const) {
    expect(timelineScale(presetFor('gantt' + step))).toMatchObject({ step, count })
  }
  expect(timelineScale(2, 'Hour').step).toBe('Hour')
  expect(timelineScale(2.25, 'Hour').step).toBe('Day')
  expect(timelineScale(2.1, 'Day').step).toBe('Day')
  expect(timelineScale(2, 'Day').step).toBe('Hour')
  expect(timelineScale(0.5).count).toBe(24)
  expect(timelineScale(1e6).count).toBe(5)
})

it('reserves only the missing hours for a centred zoom to the day grid in linked panes', () => {
  for (const hours of [24, 27, 30, 36, 48, 53]) {
    const scale = timelineScale(hours / 24)
    const extra = timelineOverscan(scale, true)
    const normal = timelineOverscan(scale, false)
    expect(extra).toBeGreaterThanOrEqual(normal)
    // Cover the transition at 54 hours, including a partial slot at either edge.
    expect(hours + 2 * extra).toBeGreaterThanOrEqual(56)
    if (extra > normal) expect(hours + 2 * extra).toBeLessThan(58)
  }
})

it('counts visible intervals with hysteresis and keeps months in a multi-year view', () => {
  const hour = 1 / 24
  expect(gridInterval(1)).toBe(hour / 2)
  expect(gridInterval(2)).toBe(hour)
  expect(gridInterval(2.1)).toBe(2 * hour)
  expect(gridInterval(1.9, 2 * hour)).toBe(2 * hour)
  expect(gridInterval(1.6, 2 * hour)).toBe(hour)
  expect(gridInterval(7)).toBe(4 * hour)
  expect(gridInterval(2 * 365.25)).toBe(365.25 / 12)
  expect(gridInterval(3 * 365.25)).toBe(365.25 / 12)
  let previous = hour / 2
  for (let days = 1; days <= 1826; days *= 1.01) {
    const next = gridInterval(days, previous)
    expect(next / previous).toBeLessThanOrEqual(2)
    expect(days / next).toBeGreaterThanOrEqual(20)
    expect(days / next).toBeLessThanOrEqual(48)
    previous = next
  }
  expect(gridMarks(1, 2 * hour)).toHaveLength(11)
  expect(gridMarks(7, 1)).toHaveLength(6)
  expect(gridMarks(31, 8)).toEqual([8 / 31, 16 / 31, 24 / 31])
  for (const year of [2027, 2028]) {
    const start = Date.UTC(year, 0)
    const end = Date.UTC(year + 1, 0)
    const length = (end - start) / 86400000
    for (const stride of [1, 2, 3, 6]) {
      const expected = Array.from({ length: 12 / stride - 1 }, (_, index) =>
        (Date.UTC(year, (index + 1) * stride) - start) / (end - start))
      expect(gridMarks(length, stride * 365.25 / 12)).toEqual(expected)
    }
  }
})

it('blends neighbouring steps while keeping a definite editing increment', () => {
  const hour = 1 / 24
  for (const count of [39, 42, 46, 48, 52]) {
    expect(gridBlend(count * hour)).toMatchObject({ fine: hour, coarse: 2 * hour })
  }
  expect(gridBlend(42 * hour).mix).toBeLessThan(gridBlend(48 * hour).mix)
  expect(timelineScale(1).snap).toEqual({ fraction: 0.5, duration: halfHour })
  expect(timelineScale(2).snap.duration.milliseconds).toBe(3600000)
  expect(timelineScale(7).snap).toMatchObject({ fraction: 1 / 6, duration: { milliseconds: 4 * 3600000 } })
  expect(timelineScale(28).snap).toMatchObject({ fraction: 1 / 7, duration: { days: 1 } })
  expect(timelineScale(365.25).snap.duration.days).toBe(8)
  const fiveYears = timelineScale(5 * 365.25).snap
  expect(fiveYears).toMatchObject({ fraction: 1 / 6, duration: { months: 2 } })
  expect(movePoint(new Date(2027, 11, 31), 10, { snapWidth: 10, snapDuration: fiveYears.duration }))
    .toEqual(new Date(2028, 1, 29))
})

it('preserves the date under the pointer across calendar months, leap days and fractional zoom', () => {
  const leap = new Date(2024, 1, 29, 13, 30)
  const month = timelineScale(presetFor('Month'))
  expect(shiftViewport(new Date(2024, 1, 1), month, 1 / 12)).toEqual(new Date(2024, 2, 1))
  for (const span of [1.32, 7.76, 57, 134, 745, 1826.25]) {
    const scale = timelineScale(span)
    for (const offset of [-0.48, 0.07, 0.45]) {
      const centre = shiftViewport(leap, scale, -offset)
      expect(shiftViewport(centre, scale, offset)).toEqual(leap)
    }
  }
})
