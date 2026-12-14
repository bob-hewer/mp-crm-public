import { canConnect, canSchedule, type GanttTask } from '@mp-crm/fullcalendar-gantt'
import { expect, it } from 'vitest'

const at = (hour: number) => new Date(2026, 11, 14, hour)
const task = (id: string, start: number, end: number, predecessors: string[] = []): GanttTask => ({
  id, title: id, color: 'blue', start: at(start), end: at(end), milestone: start === end, predecessors,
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
