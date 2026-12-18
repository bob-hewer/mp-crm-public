import { Temporal } from 'temporal-polyfill'
import { expect, it } from 'vitest'
import type { RecordValues } from '../records'
import { translateSchema, type Schema } from './schema'
import { taskGroupingProjection, taskGroupings, taskSummaryLanes } from './task-summary'

function field(key: string, type = 'datetime') {
  return { type, create: true, update: true, multiple: false,
    attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }] }
}

const schema: Schema = translateSchema({
  object: 'Task', revision: 'r', maxHops: 2, fields: {
    name: field('name', 'short_text'),
    status: { ...field('status', 'enum'), settings: { options: ['open', 'completed'] } },
    start: field('start'), deadline: field('deadline'), end: field('end'), allDay: field('allDay', 'boolean'),
    priority: { ...field('priority', 'enum'), settings: { options: [{ key: 'urgent', label: 'Urgent', color: 'red' }] } },
    assignee: { ...field('assignee', 'relation'), relation: 'one', attributes: [
      { key: 'assigneeId', role: 'id', kind: 'uuid', sortable: false },
      { key: 'assigneeName', role: 'name', kind: 'text', sortable: false },
    ] },
  },
}, 'en')
const base = { schema, scope: 'all', group: 'start', b: (key: string) => key,
  timeZone: 'America/Los_Angeles', locale: 'en', weekStart: 'monday' as const,
  today: Temporal.PlainDate.from('2026-03-04') }
const task = (id: string, values: RecordValues) => ({ id, version: 1, values })

it('offers only visible grouping fields and includes deadline even without start', () => {
  expect(taskGroupings(schema)).toEqual(['status', 'start', 'assignee', 'priority'])
  const restricted = { ...schema, fields: {
    deadline: schema.fields.deadline, start: { ...schema.fields.start, settings: { presentation: { list: false } } },
    priority: { ...schema.fields.priority, settings: {} },
  } }
  expect(taskGroupings(restricted)).toEqual(['start'])
  expect(taskGroupingProjection(restricted, 'start')).toEqual(['deadline'])
  expect(taskGroupings({ ...schema, fields: { name: schema.fields.name } })).toEqual([])
})

it('uses local weekdays, prefers visible start, falls back to deadline and keeps date-only values intact', () => {
  const rows = [
    task('instant', { start: '2026-04-06T00:30:00Z', deadline: '2026-04-08' }),
    task('date', { start: '2026-04-06' }),
    { ...task('hidden', { start: '2026-04-08', deadline: '2026-04-07' }), ruleStates: { start: { visible: false } } },
    task('absent', {}), task('deadline', { deadline: '2026-04-09T14:00:00Z' }),
  ]
  const columns = taskSummaryLanes({ ...base, rows })
  expect(columns.map(column => column.label)).toEqual([
    'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'undated',
  ])
  expect(columns.map(column => column.records.map(row => row.id))).toEqual([
    ['date'], ['hidden'], [], ['deadline'], [], [], ['instant'], ['absent'],
  ])
  expect(taskSummaryLanes({ ...base, rows, timeZone: 'Europe/Moscow' })[0].records).toHaveLength(2)
})

it('honours Sunday and rolling weeks and gives each weekly quick entry a local calendar day across DST', () => {
  const week = { ...base, scope: 'week', rows: [] }
  expect(taskSummaryLanes({ ...week, weekStart: 'today' })[0].label).toBe('Wednesday')
  expect(taskSummaryLanes({ ...week, weekStart: 'sunday', locale: 'ru' })[0].label).toBe('Воскресенье')
  const day = taskSummaryLanes(week)[6]
  expect(day.initial).toEqual({ start: '2026-03-08T08:00:00Z', end: '2026-03-09T07:00:00Z', allDay: true })
  expect(taskSummaryLanes({ ...week, scope: 'all' })[6].initial).toBeUndefined()
})

it('distinguishes namesakes, hidden assignees and unassigned tasks and restores personal lane order', () => {
  const rows = [
    task('first', { assigneeId: 'one', assigneeName: 'Alex' }),
    task('second', { assigneeId: 'two', assigneeName: 'Alex' }),
    { ...task('third', { assigneeId: 'three', assigneeName: 'Private' }), ruleStates: { assignee: { visible: false } } },
    task('fourth', {}),
  ]
  const columns = taskSummaryLanes({ ...base, rows, group: 'assignee', order: ['stale', 'two', 'one'] })
  expect(columns.map(column => column.label)).toEqual(['Alex', 'Alex', 'columnUnavailable', 'unassigned'])
  expect(columns.map(column => column.records[0].id)).toEqual(['second', 'first', 'third', 'fourth'])
  expect(columns[0].initial).toEqual({ assigneeId: 'two' })
  expect(columns[2].initial).toBeUndefined()
  expect(columns[3].initial).toEqual({ assigneeId: null })
})

it('reuses the enum labels and colors, without rendering stale keys or hidden values', () => {
  const rows = [
    task('one', { priority: 'urgent' }), task('two', { priority: 'obsolete' }),
    { ...task('three', { priority: 'urgent' }), ruleStates: { priority: { visible: false } } },
  ]
  const columns = taskSummaryLanes({ ...base, rows, group: 'priority' })
  expect(columns[0]).toMatchObject({ label: 'Urgent', color: 'red', initial: { priority: 'urgent' }, records: [rows[0]] })
  expect(columns[1]).toMatchObject({ label: 'emptyValue', records: rows.slice(1) })
})
