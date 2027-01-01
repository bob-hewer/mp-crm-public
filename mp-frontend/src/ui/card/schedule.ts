import { Temporal } from 'temporal-polyfill'
import { durationSeconds, rangeSeparator, temporalIssue } from '../calendar-values'
import { checkInput } from '../feedback/validation'

export const units = ['day', 'week', 'month', 'year'] as const
export const repeats = ['none', 'daily', 'weekly', 'monthly', 'yearly', 'weekdays', 'afterCompletion', 'custom'] as const
export const reminderPresets = ['0', '15', '60', 'custom', 'at'] as const
export const reminderUnits = { minutes: 1, hours: 60, days: 1440 }
export type Reminder = {
  id: number
  preset: typeof reminderPresets[number]
  amount: string
  unit: keyof typeof reminderUnits
  before: 'start' | 'end' | 'deadline'
  at: string
}

type Repeat = {
  preset: typeof repeats[number]
  unit: typeof units[number]
  interval: string
  weekdays: number[]
  until: string
}

// Whole-day ranges include both dates. Timed ranges use elapsed seconds in
// the account zone. Standalone previews default to the browser's zone.
export type TaskRecurrence = {
  unit: string
  every: string
  zone: string
  weekdays: string[]
  nth: string
  until: string
  afterCompletion: boolean
}

const offsetMinutes = { ...reminderUnits, weeks: 10080 }
export const offsetUnits = ['weeks', 'days', 'hours', 'minutes'] as const
type Offset = { id: number; amount: string; unit: keyof typeof offsetMinutes }
export type TaskReminder = Offset | { id: number; kind: 'at' | 'onDay'; date: string; instant?: string }

export function taskReminder(minutes: number, id: number): Offset {
  const unit = minutes && offsetUnits.find(key => minutes % offsetMinutes[key] === 0) || 'minutes'
  return { id, unit, amount: String(minutes / offsetMinutes[unit]) }
}

export function minutesBefore(row: Offset) {
  return Number(row.amount) * offsetMinutes[row.unit]
}

export function reminderKey(row: TaskReminder, zone?: string) {
  if (!('kind' in row)) return String(minutesBefore(row))
  if (row.kind === 'onDay') return 'day:' + row.date
  // The stored UTC instant disambiguates a repeated wall-clock hour.
  // Editing the local date drops it and requires a unique time again.
  return 'at:' + (row.instant ?? localInstant(row.date.slice(0, 10), row.date.slice(11), zone).toInstant().toString())
}

function invalidReminder(rows: TaskReminder[], zone?: string) {
  for (const row of rows) {
    if ('kind' in row) {
      if (row.kind === 'at' && row.instant) continue
      const issue = !row.date ? 'needDate' as const : row.kind === 'at'
        ? dateTimeIssue(row.date, zone) : temporalIssue('date', row.date)
      if (issue) return { id: row.id, issue } as const
    } else if (!/^\d+$/.test(row.amount) || minutesBefore(row) > 525600) {
      return { id: row.id, issue: 'invalidOffset' as const }
    }
  }
}

function distinctReminders(rows: TaskReminder[], zone?: string) {
  const seen = new Set<string>()
  return rows.filter(row => {
    const key = reminderKey(row, zone)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function hasScheduleDate(value: Pick<ScheduleValue, 'range' | 'endpoints' | 'deadline'>) {
  return !!(value.range || value.endpoints?.start || value.deadline || value.endpoints?.end)
}

export const initialReminderMinutes = 0
const initialReminder = taskReminder(initialReminderMinutes, 0)

export function withInitialReminder<T extends ScheduleDraft | ScheduleValue>(original: ScheduleValue, next: T): T {
  if (hasScheduleDate(original) || original.taskReminders?.length !== 0) return next
  // Editing reminder rows replaces the array. Only the untouched empty
  // list opts in, so a user who deletes a reminder can still change dates.
  if (hasScheduleDate(next)) {
    return next.taskReminders === original.taskReminders ? { ...next, taskReminders: [initialReminder] } : next
  }
  if (!next.taskReminders?.includes(initialReminder)) return next
  const remaining = next.taskReminders.filter(row => row !== initialReminder)
  return { ...next, taskReminders: remaining.length ? remaining : original.taskReminders }
}

export type ScheduleValue = {
  recurrence?: TaskRecurrence
  taskReminders?: TaskReminder[]
  timeZone?: string
  // Independent controls keep a missing or protected endpoint distinct from
  // a complete range. A date-only deadline is a calendar day in its own right.
  endpoints?: { start?: string; end?: string; milestone?: boolean }
  deadlineDate?: boolean
  deadlineZone?: string
  range: string
  from: string
  to: string
  allDay: boolean
  duration: number | null
  deadline: string
  repeat: Repeat
  reminders: Reminder[]
}

export const emptySchedule: ScheduleValue = {
  range: '', from: '09:00', to: '10:00', allDay: false, duration: null, deadline: '',
  repeat: { preset: 'none', unit: 'day', interval: '1', weekdays: [], until: '' },
  reminders: [],
}

const daySeconds = 86400
// Task.json defines duration as integer seconds with a tighter bound than the generic duration type.
const taskDuration = { type: 'integer', settings: { min: 0, max: 315360000 } } as const
const twoDigits = (n: number) => String(n).padStart(2, '0')

function durationText(seconds: number | null, allDay: boolean) {
  if (seconds === null) return ''
  const days = Math.floor(seconds / daySeconds)
  if (allDay) return days ? String(days) : ''
  return [days, Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60].map(twoDigits).join(':')
}

export function editSchedule(value: ScheduleValue) {
  return { ...value, duration: durationText(value.duration, value.allDay) }
}

export type ScheduleDraft = ReturnType<typeof editSchedule>

export function localInstant(day: string, time: string, zone = Temporal.Now.timeZoneId()) {
  return Temporal.PlainDateTime.from(day + 'T' + time)
    .toZonedDateTime(zone, { disambiguation: 'reject' })
}

function dateTimeIssue(value: string, zone?: string) {
  const issue = temporalIssue('datetime', value.slice(0, 16))
  if (!value || issue) return issue
  try {
    localInstant(value.slice(0, 10), value.slice(11), zone)
  } catch {
    return 'calendarTimeFormat' as const
  }
}

function elapsed({ range, from, to, allDay, timeZone }: ScheduleDraft) {
  if (!range || temporalIssue('dateRange', range)) return null
  const [first, last] = range.split(rangeSeparator)
  if (allDay) return (Temporal.PlainDate.from(first).until(last).days + 1) * daySeconds
  if (!from || !to || temporalIssue('time', from.slice(0, 5)) || temporalIssue('time', to.slice(0, 5))) return null
  try {
    const start = localInstant(first, from, timeZone)
    const end = localInstant(last, to, timeZone)
    const seconds = end.since(start).total('seconds')
    return seconds > 0 ? seconds : null
  } catch {
    // A missing or ambiguous local time cannot identify a unique instant.
    return null
  }
}

function readDuration({ duration, allDay }: ScheduleDraft) {
  if (!duration) return { seconds: null }
  const seconds = allDay
    ? (/^\d+$/.test(duration) ? Number(duration) * daySeconds : undefined)
    : durationSeconds(duration, 'seconds')
  if (!seconds) return { seconds: null, issue: 'invalidDuration' } as const
  if (checkInput(taskDuration, seconds).status !== 'ok') {
    return { seconds: null, issue: 'taskDurationLimit' } as const
  }
  return { seconds }
}

export function changeDates(value: ScheduleDraft, patch: Partial<Pick<ScheduleDraft, 'range' | 'from' | 'to' | 'allDay'>>) {
  const next = { ...value, ...patch }
  if (value.endpoints && next.allDay !== value.allDay) {
    const convert = (date: string | undefined, time: string) => date && date.slice(0, 10) + (next.allDay ? '' : ' ' + time)
    next.endpoints = { ...value.endpoints, start: convert(value.endpoints.start, value.from),
      end: convert(value.endpoints.end, value.to) }
  }
  // An estimate entered before the first date can extend a single day.
  // Selecting two distinct dates sets the interval directly.
  if (patch.range && temporalIssue('dateRange', patch.range)) {
    // While editing an existing range, don't mistake its calculated
    // duration for an estimate supplied before choosing a first date.
    return value.range && !temporalIssue('dateRange', value.range) ? { ...next, duration: '' } : next
  }
  if ((!value.range || temporalIssue('dateRange', value.range)) && patch.range) {
    const [first, last] = patch.range.split(rangeSeparator)
    if (first === last && readDuration(value).seconds) return changeDuration(next, next.duration)
  }
  if (!next.range && patch.range === undefined) {
    if (next.allDay === value.allDay) return next
    return { ...next, duration: durationText(readDuration(value).seconds, next.allDay) }
  }
  return { ...next, duration: durationText(elapsed(next), next.allDay) }
}

export function changeDuration(value: ScheduleDraft, duration: string) {
  const next = { ...value, duration }
  const { seconds } = readDuration(next)
  if (!seconds || !next.range || temporalIssue('dateRange', next.range)) return next
  const first = next.range.split(rangeSeparator)[0]
  if (next.allDay) {
    const last = Temporal.PlainDate.from(first).add({ days: seconds / daySeconds - 1 })
    return { ...next, range: first + rangeSeparator + last.toString() }
  }
  if (!next.from || temporalIssue('time', next.from.slice(0, 5))) return next
  try {
    const end = localInstant(first, next.from, next.timeZone).add({ seconds })
    const to = end.toPlainTime().toString().replace(/:00$/, '')
    return { ...next, range: first + rangeSeparator + end.toPlainDate().toString(), to }
  } catch {
    return next
  }
}

export function reminderIssue(reminder: Reminder, value: ScheduleDraft) {
  if (reminder.preset === 'at') return reminder.at ? dateTimeIssue(reminder.at, value.timeZone) : 'needDate'
  if (reminder.preset === 'custom') {
    const max = 43200 / reminderUnits[reminder.unit]
    if (checkInput({ type: 'integer', settings: { required: true, min: 0, max } }, reminder.amount).status !== 'ok') return 'offsetLimit'
    if (reminder.before === 'deadline') return value.deadline ? undefined : 'needDeadline'
  }
  return value.range ? undefined : 'needDate'
}

export function zoneIssue(zone: string) {
  try {
    if (!zone.startsWith('+') && !zone.startsWith('-') && zone !== 'Local') {
      Temporal.Now.zonedDateTimeISO(zone)
      return
    }
  } catch {
    // A partial zone is expected while the user types an IANA name.
  }
  return 'invalidZone' as const
}

function timerIssues(value: ScheduleDraft) {
  const { recurrence: rule, taskReminders = [] } = value
  const enabled = rule?.unit
  const anchor = hasScheduleDate(value)
  const hasReminder = taskReminders.some(row => !('kind' in row))
  const invalidNumber = (text: string, min: number, max: number) =>
    checkInput({ type: 'integer', settings: { required: true, min, max } }, text).status !== 'ok'
  return {
    timerDate: (enabled || hasReminder) && !anchor ? 'needTimerDate' : undefined,
    reminder: invalidReminder(taskReminders, value.deadlineZone ?? value.timeZone),
    zone: enabled ? zoneIssue(rule.zone) : undefined,
    every: enabled && invalidNumber(rule.every, 1, 365) ? 'invalidRepeat' : undefined,
    nth: rule?.unit === 'month' && (rule.weekdays.length || rule.nth) &&
      (rule.weekdays.length !== 1 || !/^(?:-1|[1-5])$/.test(rule.nth)) ? 'invalidNth' : undefined,
    seriesEnd: enabled ? temporalIssue('date', rule.until) : undefined,
  } as const
}

export function scheduleIssues(value: ScheduleDraft) {
  const interval = elapsed(value)
  const { seconds, issue } = readDuration(value)
  const { range, allDay, from, to, repeat, deadline } = value
  const start = value.endpoints?.start
  const finish = value.endpoints?.end
  const endpointIssue = (date?: string) => date && (allDay ? temporalIssue('date', date) : dateTimeIssue(date, value.timeZone))
  const dates = temporalIssue('dateRange', range) || endpointIssue(start) || endpointIssue(finish) ||
    (value.endpoints?.milestone && !start ? 'needDate' : undefined) ||
    (start && finish && (allDay ? start > finish : start >= finish) ? 'invalidInterval' : undefined)
  const time = !allDay && (!from || !to || temporalIssue('time', from.slice(0, 5)) || temporalIssue('time', to.slice(0, 5)))
    ? 'calendarTimeFormat' : range && !dates && !interval ? 'invalidInterval' : undefined
  const duration = dates || time ? undefined : issue ?? (interval && interval !== seconds ? 'invalidDuration' : undefined)
  const end = interval ? range.split(rangeSeparator)[1] + (allDay ? '' : ' ' + to) : finish || start
  // Both inputs use the same local ISO date, so comparing their padded
  // strings also handles an end time with fractional minutes.
  const beforeEnd = deadline && end && (allDay || value.deadlineDate
    ? deadline.slice(0, 10) < end.slice(0, 10) : deadline.padEnd(19, ':00') < end.padEnd(19, ':00'))
  const deadlineIssue = (value.deadlineDate ? temporalIssue('date', deadline) : dateTimeIssue(deadline, value.deadlineZone ?? value.timeZone)) ??
    (beforeEnd ? 'earlyDeadline' : undefined)
  const custom = repeat.preset === 'custom'
  const repeatDate = repeat.preset !== 'none' && !range && !deadline ? 'needAnchor' : undefined
  const repeatInterval = custom && checkInput({ type: 'integer', settings: { required: true, min: 1, max: 365 } }, repeat.interval).status !== 'ok'
    ? 'invalidRepeat' : undefined
  const until = custom ? temporalIssue('date', repeat.until) : undefined
  return { ...timerIssues(value), dates, time, duration, repeatDate, repeatInterval, until, deadline: deadlineIssue } as const
}

export function readSchedule(draft: ScheduleDraft): ScheduleValue | undefined {
  if (Object.values(scheduleIssues(draft)).some(Boolean) || draft.reminders.some(row => reminderIssue(row, draft))) return
  return { ...draft, duration: readDuration(draft).seconds,
    ...draft.taskReminders && { taskReminders: distinctReminders(draft.taskReminders, draft.deadlineZone ?? draft.timeZone) } }
}
