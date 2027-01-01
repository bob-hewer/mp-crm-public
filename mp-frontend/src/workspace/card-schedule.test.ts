import { expect, it } from 'vitest'
import type { RecordValues } from '../records'
import { changeDates, changeDuration, editSchedule, readSchedule, taskReminder } from '../ui/card/schedule'
import { cardSchedule, type ScheduleSource } from './card-schedule'

function field(key: string, type: string) {
  return { type, multiple: false, componentOnly: true, create: true, update: true,
    attributes: [{ key, role: 'value', kind: type, sortable: true }] }
}

function task(values: RecordValues): ScheduleSource {
  return {
    schema: { object: 'Task', revision: 'r', maxHops: 2,
      schedule: { start: 'start', end: 'end', allDay: 'allDay', deadline: 'deadline', duration: 'duration' },
      fields: {
        start: field('start', 'datetime'), end: field('end', 'datetime'), allDay: field('allDay', 'boolean'),
        duration: field('duration', 'integer'), deadline: field('deadline', 'datetime'), milestone: field('milestone', 'boolean'),
      },
    },
    row: { object: 'Task', id: 'one', values: {
      start: null, end: null, duration: null, deadline: null, allDay: false, milestone: false, ...values,
    } },
    grants: ['update'], draft: false,
  }
}

it('preserves fractional starts, deadline seconds and second-precision durations', () => {
  const dates = cardSchedule(task({
    start: '2026-03-08T06:30:15.250Z', end: '2026-03-08T07:30:15.250Z', duration: 3600,
    deadline: '2026-03-09T08:30:20Z',
  }), 'America/New_York')!
  expect(dates.value).toMatchObject({ from: '01:30:15.25', to: '03:30:15.25', deadline: '2026-03-09 04:30:20' })
  const draft = changeDuration(editSchedule(dates.value), '00:02:00:10')
  expect(dates.changes(readSchedule(draft)!)).toEqual({ duration: 7210, end: '2026-03-08T08:30:25.25Z' })
  expect(dates.changes({ ...dates.value, deadline: '2026-03-10 04:30:20' })).toEqual({ deadline: '2026-03-10T08:30:20Z' })
})

it('converts an inclusive all-day range to exclusive instants using actual elapsed seconds', () => {
  const dates = cardSchedule(task({
    start: '2026-03-08T05:00:00Z', end: '2026-03-09T04:00:00Z', allDay: true, duration: 82800,
  }), 'America/New_York')!
  expect(dates.value).toMatchObject({ range: '2026-03-08 – 2026-03-08', allDay: true, duration: 86400 })
  expect(dates.changes(readSchedule(editSchedule(dates.value))!)).toEqual({})
  const longer = readSchedule(changeDuration(editSchedule(dates.value), '2'))!
  expect(dates.changes(longer)).toEqual({ end: '2026-03-10T04:00:00Z', duration: 169200 })
  const timed = readSchedule(changeDates(editSchedule(dates.value), { allDay: false }))!
  expect(dates.changes(timed)).toEqual({
    start: '2026-03-08T13:00:00Z', end: '2026-03-08T14:00:00Z', allDay: false, duration: 3600,
  })
})

it('keeps partially scheduled tasks partial and moves both ends of a milestone together', () => {
  const partial = cardSchedule(task({ end: '2026-03-09T09:30:13Z' }), 'UTC')!
  expect(partial.value.endpoints).toMatchObject({ start: '', end: '2026-03-09 09:30:13' })
  expect(partial.changes({ ...partial.value, deadline: '2026-03-10 09:00' })).toEqual({ deadline: '2026-03-10T09:00:00Z' })
  expect(partial.changes({ ...partial.value, endpoints: { ...partial.value.endpoints, start: '2026-03-09 08:30' } }))
    .toEqual({ start: '2026-03-09T08:30:00Z', duration: 3613 })
  const point = cardSchedule(task({
    start: '2026-03-08T09:00:00Z', end: '2026-03-08T09:00:00Z', duration: 0, milestone: true,
  }), 'UTC')!
  expect(point.available).toMatchObject({ start: true, end: false, duration: false })
  expect(point.changes({ ...point.value, endpoints: { start: '2026-03-09 10:00' } }))
    .toEqual({ start: '2026-03-09T10:00:00Z', end: '2026-03-09T10:00:00Z' })
})

it('uses only explicit CRM bindings and respects each visible and editable component', () => {
  const source = task({ arrival: '2026-04-04', dueOn: '2026-04-07', deadline: '2026-04-08T10:00:00Z' })
  delete source.schema.schedule
  expect(cardSchedule(source, 'UTC')).toBeUndefined()
  source.schema.object = source.row.object = 'Order'
  expect(cardSchedule(source, 'UTC')).toBeUndefined()
  source.schema.schedule = { end: 'arrival', deadline: 'dueOn' }
  source.schema.fields.arrival = field('arrival', 'date')
  source.schema.fields.dueOn = field('dueOn', 'date')
  source.row.ruleStates = { arrival: { editable: false } }
  const result = cardSchedule(source, 'Pacific/Auckland')!
  expect(result.available).toMatchObject({ interval: false, deadline: true })
  expect(result.value).toMatchObject({ endpoints: { end: '2026-04-04' }, deadline: '2026-04-07', deadlineDate: true })
  expect(result.changes({ ...result.value, deadline: '2026-04-10' })).toEqual({ dueOn: '2026-04-10' })
  source.row.ruleStates.arrival = { visible: false }
  expect(cardSchedule(source, 'UTC')!.parts).toEqual({ deadline: 'dueOn' })
})

it('keeps UTC calendar days and CRM restrictions when editing the synchronized task', () => {
  const source = task({ departure: '2026-04-03', arrival: '2026-04-05' })
  source.schema.object = source.row.object = 'Order'
  source.schema.schedule = { start: 'departure', end: 'arrival' }
  source.schema.fields.departure = field('departure', 'date')
  source.schema.fields.arrival = field('arrival', 'date')
  const root = task({ start: '2026-04-03T00:00:00Z', end: '2026-04-06T00:00:00Z', allDay: true })
  const result = cardSchedule(root, 'America/Los_Angeles', source)!
  expect(result.available.allDay).toBe(false)
  expect(result.value.range).toBe('2026-04-03 – 2026-04-05')
  expect(result.changes(readSchedule(changeDuration(editSchedule(result.value), '4'))!))
    .toMatchObject({ end: '2026-04-07T00:00:00Z' })
  source.row.ruleStates = { departure: { visible: false }, arrival: { editable: false } }
  const limited = cardSchedule(root, 'America/Los_Angeles', source)!
  expect(limited.parts.start).toBeUndefined()
  expect(limited.available.end).toBe(false)
})

function repeating(values: RecordValues = {}) {
  const source = task({ deadline: '2026-03-09T09:30:00Z', ...values })
  for (const [name, type] of Object.entries({ repeat: 'enum', repeatEvery: 'integer', repeatWeekdays: 'multi_enum',
    repeatZone: 'short_text', repeatNth: 'integer', afterCompletion: 'boolean', repeatUntil: 'datetime', reminderMinutes: 'integer', reminderOffsets: 'string_array' })) {
    source.schema.fields[name] = { ...field(name, type), componentOnly: false }
    source.row.values[name] ??= null
  }
  source.schema.fields.repeat.settings = { options: ['day', 'week', 'month', 'year'] }
  source.schema.fields.repeatWeekdays.settings = { options: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] }
  return source
}

it('keeps day reminders independent of the time zone and preserves both instants in a repeated hour', () => {
  const reminderOffsets = ['day:2026-11-01', 'at:2026-11-01T05:30:00Z', 'at:2026-11-01T06:30:00Z']
  const dates = cardSchedule(repeating({ deadline: null, reminderOffsets }), 'America/New_York')!
  const draft = editSchedule(dates.value)
  expect(draft.taskReminders).toMatchObject([
    { kind: 'onDay', date: '2026-11-01' },
    { kind: 'at', date: '2026-11-01 01:30' },
    { kind: 'at', date: '2026-11-01 01:30' },
  ])
  expect(dates.changes(readSchedule(draft)!)).toEqual({})
  const rows = draft.taskReminders!
  expect(readSchedule({ ...draft, taskReminders: [...rows, { id: 3, kind: 'at', date: '2026-03-08 02:30' }] })).toBeUndefined()
  draft.taskReminders = [...rows, { id: 4, kind: 'onDay', date: '2026-11-01' }, { id: 5, kind: 'at', date: '2026-11-01 10:15' }]
  expect(dates.changes(readSchedule(draft)!)).toEqual({ reminderOffsets: [...reminderOffsets, 'at:2026-11-01T15:15:00Z'] })
})

it('round-trips a weekly series, an inclusive end date and a zero offset without overwriting them on date changes', () => {
  const dates = cardSchedule(repeating(), 'Europe/Berlin')!
  const series = { ...dates.value, taskReminders: [taskReminder(0, 0), taskReminder(60, 1)], recurrence: {
    unit: 'week', every: '2', weekdays: ['mon', 'wed'], nth: '', zone: 'Europe/Berlin', until: '2026-04-06', afterCompletion: true,
  } }
  const patch = dates.changes(series)
  expect(patch).toEqual({
    repeat: 'week', repeatEvery: 2, repeatWeekdays: ['mon', 'wed'], repeatZone: 'Europe/Berlin',
    repeatUntil: '2026-04-06T21:59:59.999999Z', afterCompletion: true, reminderMinutes: 0, reminderOffsets: ['60'],
  })
  const reopened = cardSchedule(repeating(patch), 'UTC')!
  expect(reopened.value.recurrence).toEqual(series.recurrence)
  expect(reopened.value.taskReminders).toEqual(series.taskReminders)
  expect(reopened.changes({ ...reopened.value, taskReminders: series.taskReminders.slice(1) }))
    .toEqual({ reminderMinutes: 60, reminderOffsets: null })
  expect(reopened.changes({ ...reopened.value, taskReminders: [] })).toEqual({ reminderMinutes: null, reminderOffsets: null })
  expect(reopened.changes({ ...reopened.value, deadline: '2026-03-11 09:00' })).toEqual({ deadline: '2026-03-11T09:00:00Z' })
  expect(reopened.changes({ ...reopened.value, recurrence: { ...series.recurrence, unit: '' } })).toEqual({
    repeat: null, repeatWeekdays: null, repeatEvery: null, repeatZone: null, repeatUntil: null, afterCompletion: null,
  })
})

it('writes the milestone, matching endpoints and elapsed seconds in a single edit', () => {
  const start = '2026-03-08T09:00:00Z'
  const dates = cardSchedule(task({ start, end: '2026-03-08T10:00:00Z', duration: 3600 }), 'UTC')!
  expect(dates.available.milestone).toBe(true)
  expect(dates.changes({ ...dates.value, range: '', endpoints: { milestone: true, start: '2026-03-08 09:00' } }))
    .toEqual({ milestone: true, end: start, duration: 0 })
  const point = cardSchedule(task({ start, end: start, duration: 0, milestone: true }), 'UTC')!
  expect(point.changes({ ...point.value, endpoints: { milestone: false, start: '2026-03-08 09:00', end: '2026-03-08 11:00' } }))
    .toEqual({ milestone: false, end: '2026-03-08T11:00:00Z', duration: 7200 })
  const limited = task({})
  limited.schema.fields.end.update = false
  expect(cardSchedule(limited, 'UTC')!.available.milestone).toBe(false)
})

it('ignores dormant recurrence dates and keeps an invalid active zone available for repair', () => {
  for (const repeat of [null, 'day']) {
    const dates = cardSchedule(repeating({ repeat, repeatZone: 'Invalid/Zone', repeatUntil: '2026-03-10T12:00:00Z' }), 'UTC')!
    expect(dates.value.recurrence?.until).toBe('')
    expect(dates.value.recurrence?.zone).toBe(repeat ? 'Invalid/Zone' : 'UTC')
    expect(dates.changes({ ...dates.value, taskReminders: [taskReminder(1, 0)] })).toEqual({ reminderMinutes: 1 })
  }
})

it('preserves a single reminder when the additional collection is unavailable', () => {
  const source = repeating({ reminderMinutes: 30, reminderOffsets: ['60'] })
  source.schema.fields.reminderOffsets.update = false
  const dates = cardSchedule(source, 'UTC')!
  expect(dates.available.multipleReminders).toBe(false)
  expect(dates.value.taskReminders).toEqual([taskReminder(30, 0)])
  expect(dates.changes({ ...dates.value, taskReminders: [taskReminder(10, 0), taskReminder(90, 1)] }))
    .toEqual({ reminderMinutes: 10 })
})
