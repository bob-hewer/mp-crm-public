import { Temporal } from 'temporal-polyfill'
import type { RecordProjection, RecordValues } from '../records'
import { rangeSeparator } from '../ui/calendar-values'
import { emptySchedule, initialReminderMinutes, localInstant, minutesBefore, reminderKey, taskReminder, zoneIssue, type ScheduleValue, type TaskReminder } from '../ui/card/schedule'
import { fieldVisible, options, type ScheduleParts, type Schema } from './schema'

type Role = keyof ScheduleParts
type TimerSource = Omit<ScheduleSource, 'row'> & { row: Pick<RecordProjection, 'values' | 'ruleStates'> }
export type ScheduleSource = { schema: Schema; row: RecordProjection; draft: boolean; grants: string[] }

const types: Record<Role, readonly string[]> = {
  start: ['date', 'datetime'], end: ['date', 'datetime'], duration: ['integer', 'duration'],
  deadline: ['date', 'datetime'], allDay: ['boolean'],
}

function access(source: TimerSource, key: string, allowed: readonly string[]) {
  const { row, schema, draft, grants } = source
  const field = schema.fields[key]
  const state = row.ruleStates?.[key]
  if (!field || field.multiple && field.type !== 'multi_enum' && field.type !== 'string_array' || !allowed.includes(field.type) ||
    !field.attributes.some(attribute => attribute.role === 'value' && attribute.key === key) ||
    (!draft && !Object.hasOwn(row.values, key)) || state?.visible === false ||
    !fieldVisible(field, draft ? 'create' : 'compact')) return
  const writable = state?.editable !== false && (draft ? field.create :
    field.update && fieldVisible(field, 'inlineEditable') && grants.includes('update'))
  return { key, writable, date: field.type === 'date', value: row.values[key] }
}

export const taskTimerFields = ['repeat', 'repeatZone', 'repeatEvery', 'repeatWeekdays', 'repeatNth', 'repeatUntil', 'afterCompletion', 'reminderMinutes', 'reminderOffsets']

// A date supplied by the list or column bypasses the schedule picker. An
// explicit null is a removal and must win even if the user changes dates.
export function withPresetReminder(schema: Schema, row: TimerSource['row'], edits: RecordValues) {
  const { values } = row
  if ('reminderMinutes' in edits || 'reminderOffsets' in edits || values.reminderMinutes != null ||
    Array.isArray(values.reminderOffsets) && values.reminderOffsets.length) return edits
  const dates = ['start', 'end', 'deadline'] as const
  const source = { schema, row, draft: true, grants: [] }
  if (dates.some(key => values[key]) || !dates.some(key => edits[key] && access(source, key, types[key])?.writable) ||
    !access(source, 'reminderMinutes', ['integer'])?.writable) return edits
  return { ...edits, reminderMinutes: initialReminderMinutes }
}

export function taskTimers(source: TimerSource, value: ScheduleValue, zone: string) {
  const visible = new Set<string>()
  const editable = (name: string, type: string) => {
    if (source.schema.object !== 'Task') return false
    const part = access(source, name, [type])
    if (part?.writable) visible.add(name)
    return !!part?.writable
  }
  const choices = (key: string) => {
    const allowed = source.row.ruleStates?.[key]?.optionKeys
    return options(source.schema.fields[key]).filter(item => item.active && (!allowed || allowed.includes(item.key))).map(item => item.key)
  }
  const raw = source.row.values
  const reminder = editable('reminderMinutes', 'integer')
  const multipleReminders = reminder && editable('reminderOffsets', 'string_array')
  if (reminder) {
    const extra = multipleReminders && Array.isArray(raw.reminderOffsets) ? raw.reminderOffsets : []
    const entries = raw.reminderMinutes == null ? extra : [raw.reminderMinutes, ...extra]
    value.taskReminders = entries.map((entry, id): TaskReminder => {
      if (typeof entry === 'string' && entry.startsWith('day:')) return { id, kind: 'onDay', date: entry.slice(4) }
      if (typeof entry === 'string' && entry.startsWith('at:')) {
        const local = Temporal.Instant.from(entry.slice(3)).toZonedDateTimeISO(zone).toPlainDateTime()
        return { id, kind: 'at', instant: entry.slice(3), date: local.toString({ smallestUnit: 'minute' }).replace('T', ' ') }
      }
      return taskReminder(Number(entry), id)
    })
  }
  const units = editable('repeat', 'enum') && editable('repeatZone', 'short_text') ? choices('repeat') : []
  const recurrence = units.length ? {
    units,
    weekdays: editable('repeatWeekdays', 'multi_enum') ? choices('repeatWeekdays') : [],
    nth: editable('repeatNth', 'integer'),
    every: editable('repeatEvery', 'integer'),
    until: editable('repeatUntil', 'datetime'),
    afterCompletion: editable('afterCompletion', 'boolean'),
  } : undefined
  if (recurrence) {
    const repeatZone = String(raw.repeat && raw.repeatZone || zone)
    value.recurrence = {
      unit: String(raw.repeat ?? ''), zone: repeatZone,
      every: recurrence.every ? String(raw.repeatEvery ?? 1) : '1',
      weekdays: recurrence.weekdays.length && Array.isArray(raw.repeatWeekdays) ? raw.repeatWeekdays.map(String) : [],
      nth: recurrence.nth && raw.repeatNth ? String(raw.repeatNth) : '',
      until: raw.repeat && recurrence.until && !zoneIssue(repeatZone) && typeof raw.repeatUntil === 'string'
        ? Temporal.Instant.from(raw.repeatUntil).toZonedDateTimeISO(repeatZone).toPlainDate().toString() : '',
      afterCompletion: recurrence.afterCompletion && raw.afterCompletion === true,
    }
  } else {
    visible.delete('repeat')
    visible.delete('repeatZone')
  }
  function reminders(rows: TaskReminder[]) {
    let first: number | undefined
    const rest: string[] = []
    for (const row of rows) {
      if (first === undefined && !('kind' in row)) first = minutesBefore(row)
      else rest.push(reminderKey(row, zone))
    }
    return { first, rest }
  }
  function changes(next: ScheduleValue) {
    const patch: RecordValues = {}
    if (reminder && next.taskReminders && value.taskReminders) {
      const { first, rest } = reminders(next.taskReminders)
      const { first: previous, rest: others } = reminders(value.taskReminders)
      if (first !== previous) patch.reminderMinutes = first ?? null
      if (multipleReminders && rest.join() !== others.join()) patch.reminderOffsets = rest.length ? rest : null
    }
    const rule = next.recurrence
    const old = value.recurrence
    if (!rule || !old || !recurrence) return patch
    if (!rule.unit) {
      if (old.unit) for (const key of visible) if (key !== 'reminderMinutes' && key !== 'reminderOffsets' && raw[key] != null) patch[key] = null
      return patch
    }
    if (rule.unit !== old.unit) patch.repeat = rule.unit
    if (!old.unit || old.zone !== rule.zone) patch.repeatZone = rule.zone
    if (recurrence.every && (!old.unit || old.every !== rule.every)) patch.repeatEvery = Number(rule.every)
    if (recurrence.weekdays.length && old.weekdays.join() !== rule.weekdays.join()) {
      patch.repeatWeekdays = rule.weekdays.length ? rule.weekdays : null
    }
    if (recurrence.nth && old.nth !== rule.nth) patch.repeatNth = rule.nth ? Number(rule.nth) : null
    if (recurrence.afterCompletion && old.afterCompletion !== rule.afterCompletion) patch.afterCompletion = rule.afterCompletion
    if (recurrence.until && (rule.until !== old.until || rule.until && rule.zone !== old.zone)) {
      // An inclusive local day ends one database tick before the next midnight, also across DST.
      patch.repeatUntil = rule.until ? Temporal.PlainDate.from(rule.until).add({ days: 1 }).toZonedDateTime(rule.zone)
        .subtract({ microseconds: 1 }).toInstant().toString() : null
    }
    return patch
  }
  return { reminder, multipleReminders, recurrence, changes, visible }
}

// A CRM root keeps independent unbound task dates. For each mapped role,
// honor both projections and the source's date-only conversion rules.
export function cardSchedule(source: ScheduleSource, zone: string, owner?: ScheduleSource) {
  const task = source.schema.object === 'Task'
  const bindings = source.schema.schedule
  if (!bindings) return
  const parts: ScheduleParts = {}
  function part(role: Role) {
    const key = bindings?.[role]
    if (!key) return
    const local = access(source, key, types[role])
    if (!local) return
    const mapped = owner?.schema.schedule?.[role]
    const linked = owner && mapped ? access(owner, mapped, types[role]) : undefined
    if (mapped && !linked) return
    parts[role] = key
    return { ...local, writable: local.writable && (!linked || linked.writable), utcDate: !!linked?.date }
  }
  const start = part('start')
  const end = part('end')
  const duration = part('duration')
  const allDay = part('allDay')
  const deadline = part('deadline')
  if (!Object.keys(parts).length) return
  const marker = task ? access(source, 'milestone', ['boolean']) : undefined
  const milestone = marker?.value === true
  const dateOnly = !!(start?.date || end?.date || start?.utcDate || end?.utcDate)
  const whole = dateOnly || allDay?.value === true
  const timeZone = start?.utcDate || end?.utcDate ? 'UTC' : zone

  function local(item: typeof start, day: boolean, last = false) {
    if (typeof item?.value !== 'string' || !item.value) return ''
    if (item.date || item.utcDate) return item.date ? item.value : Temporal.PlainDate.from(item.value.slice(0, 10))
      .subtract({ days: last ? 1 : 0 }).toString()
    const stamp = Temporal.Instant.from(item.value).toZonedDateTimeISO(zone)
    if (day) return stamp.toPlainDate().subtract({ days: last ? 1 : 0 }).toString()
    return stamp.toPlainDateTime().toString().replace('T', ' ').replace(/:00$/, '')
  }
  const first = local(start, whole)
  const last = local(end, whole, !milestone)
  const seconds = typeof duration?.value === 'number' ? duration.value : null
  const value: ScheduleValue = { ...emptySchedule, timeZone, allDay: whole, duration: milestone ? null : seconds,
    deadline: local(deadline, false), deadlineDate: !!(deadline?.date || deadline?.utcDate), deadlineZone: zone }
  // An owner with a duration but no end stores only the estimate. Avoid
  // inventing a second date when displaying or saving a partial interval.
  const fixedDuration = seconds !== null && !duration?.writable
  const canStart = !!start?.writable && (!milestone || !!end?.writable) && (!fixedDuration || milestone)
  const canEnd = !!end?.writable && !milestone && !fixedDuration
  const timers = taskTimers(source, value, zone)
  const available = {
    reminder: timers.reminder, multipleReminders: timers.multipleReminders, recurrence: timers.recurrence,
    start: canStart, end: canEnd,
    milestone: !!marker?.writable && !!start?.writable && !!end?.writable && !fixedDuration && !dateOnly,
    // A task duration must match two real instants. Independent estimates
    // are valid on CRM sources with a start and a duration binding only.
    duration: !!duration?.writable && !milestone && (!task || canStart && canEnd && !!first === !!last),
    allDay: !!allDay?.writable && !dateOnly && (!start || canStart) && (!end || canEnd || milestone),
    deadline: !!deadline?.writable, interval: false,
  }
  const span = first && last && !whole
    ? Temporal.Instant.from(String(end?.value)).since(Temporal.Instant.from(String(start?.value))).total('seconds') : 0
  const pair = start && end && canStart === canEnd && !milestone && (!first && !last ||
    !!first && !!last && (whole ? last >= first : span > 0 && Number.isInteger(span)))
  if (pair) {
    if (first && last) {
      value.range = first.slice(0, 10) + rangeSeparator + last.slice(0, 10)
      if (whole) value.duration = (Temporal.PlainDate.from(first).until(last).days + 1) * 86400
      else {
        value.from = first.slice(11)
        value.to = last.slice(11)
        value.duration = span
      }
    }
  } else {
    value.endpoints = { start: start ? first : undefined, end: end && (!milestone || !start) ? last : undefined, milestone }
  }
  available.interval = canStart || canEnd || available.allDay || available.duration && !pair

  function changes(next: ScheduleValue) {
    const patch = timers.changes(next)
    function set(item: typeof marker, raw: string | number | boolean | null) {
      if (!item?.writable || item.value === raw || item.value == null && raw == null) return
      if (!item.date && typeof raw === 'string' && typeof item.value === 'string' &&
        Temporal.Instant.compare(item.value, raw) === 0) return
      patch[item.key] = raw
    }
    if (value.deadline !== next.deadline) {
      set(deadline, !next.deadline ? null : deadline?.date ? next.deadline : deadline?.utcDate
        ? next.deadline + 'T00:00:00Z' : localInstant(next.deadline.slice(0, 10), next.deadline.slice(11), zone).toInstant().toString())
    }
    if (next.allDay !== value.allDay) set(allDay, next.allDay)
    const point = available.milestone ? next.endpoints?.milestone ?? milestone : milestone
    if (point !== milestone) set(marker, point)
    const changed = point !== milestone || next.range !== value.range || next.from !== value.from || next.to !== value.to ||
      next.endpoints?.start !== value.endpoints?.start || next.endpoints?.end !== value.endpoints?.end ||
      next.allDay !== value.allDay
    if (!changed) {
      if (next.duration !== value.duration) set(duration, next.duration)
      return patch
    }
    const [a, b] = next.range.split(rangeSeparator)
    function encode(item: typeof start, raw: string, time: string, last = false) {
      if (!item || !raw) return null
      const day = raw.slice(0, 10)
      if (item.date) return day
      if (next.allDay) return Temporal.PlainDate.from(day).add({ days: last ? 1 : 0 })
        .toZonedDateTime(timeZone).toInstant().toString()
      return localInstant(day, raw.slice(11) || time, timeZone).toInstant().toString()
    }
    const from = encode(start, next.endpoints?.start ?? a, next.from)
    const to = point ? from : encode(end, next.endpoints?.end ?? b, next.to, true)
    set(start, from)
    set(end, to)
    if (duration && (!point || point !== milestone)) {
      // An all-day interval spans local midnights. A DST boundary can make
      // the elapsed duration one hour shorter or longer than the day count.
      if (from && to && !start?.date && !end?.date) {
        set(duration, Temporal.Instant.from(to).since(Temporal.Instant.from(from)).total('seconds'))
      } else if (start && end) set(duration, null)
      else if (next.duration !== value.duration) set(duration, next.duration)
    }
    return patch
  }
  const display: RecordValues = {}
  for (const item of [start, end, duration, allDay, deadline]) if (item) display[item.key] = item.value
  if (start?.utcDate) display[start.key] = first
  if (end?.utcDate) display[end.key] = last
  if (deadline?.utcDate) display[deadline.key] = value.deadline
  return { parts, value, display, available, changes, timerFields: timers.visible }
}
