import { Temporal } from 'temporal-polyfill'
import { expect, it } from 'vitest'
import type { RecordValues } from '../records'
import { boardSort, boardTerms, dimensions, measuresFor } from './board-model'
import { defaultMapping } from './calendar-model'
import { measureOptions } from './dashboard-model'
import { displayProjection } from './display-path'
import { listModel, listProjection } from './list-model'
import { shareableSettings, tableMeasures } from './record-view-settings'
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

it('projects one schedule in task lists and keeps physical fields for grouping, calendars, sorts and totals', () => {
  const schedule = { start: 'start', end: 'end', duration: 'duration', allDay: 'allDay', deadline: 'deadline' }
  const parts = Object.fromEntries(Object.values(schedule).map(key => {
    const kind = key === 'duration' ? 'integer' : key === 'allDay' ? 'boolean' : 'datetime'
    return [key, { ...field(key, kind), componentOnly: true, attributes: [
      { key, kind, role: 'value', sortable: true, operators: ['eq', 'isNull', 'gt', 'lt', 'gte'] },
    ] }]
  }))
  const model = translateSchema({ ...schema, titleField: 'name', schedule, fields: { ...schema.fields, ...parts },
    views: { scheduleStartField: 'start', scheduleEndField: 'end', scheduleDurationField: 'duration', scheduleAllDayField: 'allDay' },
  }, 'en')
  const listFields = { top: ['start', 'end'], bottom: ['duration', 'deadline'] }
  const list = listModel(model, listFields)
  expect(list.top).toEqual(['schedule'])
  expect(list.bottom).toEqual([])
  expect(listModel(model).bottom).toEqual(['schedule'])
  for (const key of Object.values(schedule)) expect(list.choices).not.toContain(key)
  expect(list.choices).toContain('schedule')
  const { fields } = displayProjection(listProjection(model, { listFields }), model)
  expect(fields).not.toContain('schedule')
  expect(fields).toEqual(expect.arrayContaining(Object.values(schedule)))
  expect(taskGroupings(model)).toContain('start')
  expect(taskGroupingProjection(model, 'start')).toEqual(['start', 'deadline'])
  expect(defaultMapping(model)).toMatchObject({ startField: 'start', endField: 'end', durationField: 'duration', allDayField: 'allDay' })
  expect(dimensions(model)).toEqual(expect.arrayContaining(Object.values(schedule)))
  expect(dimensions(model)).not.toContain('schedule')
  expect(measureOptions(model).map(value => value.key)).toEqual(expect.arrayContaining(['start', 'end', 'duration', 'deadline']))
  expect(measuresFor(model).map(value => value.key)).toEqual(['duration'])
  const sort = [{ field: 'start', desc: true }]
  expect(boardSort(model, sort, undefined)).toEqual(sort)
  expect(boardTerms(model, sort)).toEqual([{ key: 'start', attr: 'start', kind: 'datetime', desc: true }])
  const totals = { start: 'min', duration: 'sum' } as const
  expect(tableMeasures(model, ['schedule'], totals)).toMatchObject([
    { field: 'start', target: 'schedule', op: 'min' }, { field: 'duration', target: 'schedule', op: 'sum' },
  ])
  expect(tableMeasures(model, ['name'], totals)).toHaveLength(0)
  expect(shareableSettings(model, [], { sort, totals, listFields, analyticsBy: 'allDay', measure: 'duration' })).toBe(true)
  expect(shareableSettings(model, [], { measure: 'schedule' })).toBe(false)
})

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

it('places only readable deadlines on seven local dates and reserves the backlog for explicit nulls', () => {
  const plan = { start: '2026-03-02T18:00:00Z', end: '2026-03-05T01:00:00Z' }
  const week = { ...base, group: 'deadline', order: ['undated'], rows: [
    task('Friday', { ...plan, deadline: '2026-03-07T01:00:00Z' }),
    task('Scheduled', { ...plan, deadline: null }),
    task('Later', { ...plan, deadline: '2026-03-09T07:00:00Z' }),
    task('Sunday', { deadline: '2026-03-09T06:59:59Z' }),
    task('Previous', { deadline: '2026-03-02T07:59:59Z' }),
    task('Withheld', plan),
    { ...task('Hidden', { deadline: null }), ruleStates: { deadline: { visible: false } } },
  ] }
  const columns = taskSummaryLanes(week)
  expect(columns.map(column => column.id)).toEqual([
    '2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', 'undated',
  ])
  expect(columns.map(column => column.records.map(row => row.id))).toEqual([
    [], [], [], [], ['Friday'], [], ['Sunday'], ['Scheduled'],
  ])
  expect(taskSummaryLanes({ ...week, weekStart: 'today' })[5].records[0].id).toBe('Later')
  expect(taskSummaryLanes({ ...week, weekStart: 'sunday' })[0].records[0].id).toBe('Previous')
})

it('distinguishes namesakes, hidden assignees and unassigned tasks and restores personal lane order', () => {
  const rows = [
    task('first', { assigneeId: 'one', assigneeName: 'Alex' }),
    task('second', { assigneeId: 'two', assigneeName: 'Alex' }),
    { ...task('third', { assigneeId: 'three', assigneeName: 'Private' }), ruleStates: { assignee: { visible: false } } },
    task('fourth', { assigneeId: null }),
    task('withheld', {}),
    task('nameOnly', { assigneeName: 'Not selectable' }),
    task('idOnly', { assigneeId: 'private' }),
    { ...task('closed', { assigneeId: null }), relationAccess: { assignee: { canOpen: false } } },
    { ...task('hiddenNull', { assigneeId: null }), ruleStates: { assignee: { visible: false } } },
  ]
  const columns = taskSummaryLanes({ ...base, rows, group: 'assignee', order: ['stale', 'two', 'one'] })
  expect(columns.map(column => column.label)).toEqual(['Alex', 'Alex', 'columnUnavailable', 'unassigned'])
  expect(columns.map(column => column.records.map(row => row.id))).toEqual([
    ['second'], ['first'], ['third', 'withheld', 'nameOnly', 'idOnly', 'closed', 'hiddenNull'], ['fourth'],
  ])
  expect(columns[0].initial).toEqual({ assigneeId: 'two' })
  expect(columns[2].initial).toBeUndefined()
  expect(columns[3].initial).toEqual({ assigneeId: null })
})

it('allows unassigned quick entry in Inbox and keeps My tasks limited to the current assignee', () => {
  const unassigned = (scope: string) => taskSummaryLanes({ ...base, scope, group: 'assignee', rows: [] })[0]
  expect(unassigned('inbox').initial).toEqual({ assigneeId: null })
  expect(unassigned('mine').initial).toBeUndefined()
})

it('presets a deadline without creating a schedule only when the new task can match the scope', () => {
  const week = { ...base, rows: [], group: 'deadline' }
  expect(taskSummaryLanes(week)[6].initial).toEqual({ deadline: '2026-03-09T06:59:00Z' })
  expect(taskSummaryLanes(week)[7].initial).toEqual({ deadline: null })
  expect(taskSummaryLanes({ ...week, scope: 'today' }).filter(column => column.initial).map(column => column.id))
    .toEqual(['2026-03-04'])
  expect(taskSummaryLanes({ ...week, scope: 'week' })[7].initial).toBeUndefined()
  const restricted = { ...schema, fields: { ...schema.fields, deadline: { ...schema.fields.deadline, create: false } } }
  expect(taskSummaryLanes({ ...week, schema: restricted }).some(column => column.initial)).toBe(false)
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
