import { canConnect, canSchedule, dependencyRoute, movePoint, projectTask, taskRows, type GanttTask } from '@mp-crm/fullcalendar-gantt'
import { expect, it } from 'vitest'
import { presetFor, shiftViewport, timelineScale } from './timeline-scale'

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
  expect(movePoint(point, 128, axis({ years: 1 }))).toBeNull()
})

it('preserves local time for days and elapsed time for half-hour steps across daylight saving', () => {
  const eve = new Date(2026, 2, 28, 14, 30)
  expect(movePoint(eve, 32, axis({ days: 1 }))).toEqual(new Date(2026, 2, 29, 14, 30))
  const before = new Date(2026, 2, 29, 1, 45)
  const milliseconds = 30 * 60 * 1000
  expect(movePoint(before, 32, axis({ milliseconds }))).toEqual(new Date(+before + milliseconds))
})

it('allows adjacent tasks but respects both neighbours and the independent deadline', () => {
  const tasks = [
    task('setup', 8, 10),
    { ...task('record', 10, 12, ['setup']), deadline: at(14) },
    task('ready', 15, 15, ['record']),
    task('mix', 16, 18, ['ready']),
  ]
  expect(canSchedule(tasks, 'record', at(10), at(14))).toBe(true)
  expect(canSchedule(tasks, 'record', at(9), at(11))).toBe(false)
  expect(canSchedule(tasks, 'record', at(10), at(15))).toBe(false)
  expect(canSchedule(tasks, 'record', at(11), at(11))).toBe(false)
  expect(canSchedule(tasks, 'ready', at(12), at(12))).toBe(true)
  expect(canSchedule(tasks, 'ready', at(16), at(16))).toBe(true)
  expect(canSchedule(tasks, 'ready', at(17), at(17))).toBe(false)
  expect(canSchedule(tasks, 'ready', at(14), at(15))).toBe(false)
})

it('rejects duplicate, missing, reversed and cyclic links even between simultaneous milestones', () => {
  const tasks = [task('a', 8, 8), task('b', 8, 8, ['a']), task('c', 8, 8, ['b']), task('d', 8, 9)]
  expect(canConnect(tasks, 'c', 'd')).toBe(true)
  expect(canConnect(tasks, 'b', 'b')).toBe(false)
  expect(canConnect(tasks, 'a', 'b')).toBe(false)
  expect(canConnect(tasks, 'c', 'a')).toBe(false)
  expect(canConnect(tasks, 'd', 'a')).toBe(false)
  expect(canConnect(tasks, 'a', 'missing')).toBe(false)
})

it('allows four levels of tasks in any source order and rejects invalid branches', () => {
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
  for (const width of [0, 360, 960, 1920]) {
    for (const step of ['Hour', 'Day', 'Week', 'Month', 'Year']) {
      expect(timelineScale(presetFor('gantt' + step), width).step).toBe(step)
    }
  }
  expect(timelineScale(2, 840, 'Hour').step).toBe('Day')
  expect(timelineScale(2, 1440, 'Hour').step).toBe('Hour')
  expect(timelineScale(1.6, 840, 'Day').step).toBe('Day')
  expect(timelineScale(1.4, 840, 'Day').step).toBe('Hour')
  expect(timelineScale(0.5, 720).count).toBe(24)
  expect(timelineScale(1e6, 720).count).toBe(5)
})

it('preserves the date under the pointer across calendar months, leap days and fractional zoom', () => {
  const leap = new Date(2024, 1, 29, 13, 30)
  const month = timelineScale(presetFor('Month'), 900)
  expect(shiftViewport(new Date(2024, 1, 1), month, 1 / 12)).toEqual(new Date(2024, 2, 1))
  for (const span of [1.32, 7.76, 57, 134, 745, 1826.25]) {
    const scale = timelineScale(span, 810)
    for (const offset of [-0.48, 0.07, 0.45]) {
      const centre = shiftViewport(leap, scale, -offset)
      expect(shiftViewport(centre, scale, offset)).toEqual(leap)
    }
  }
})
