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
export type ScheduleValue = {
  timeZone?: string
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
  const issue = temporalIssue('datetime', value)
  if (!value || issue) return issue
  try {
    localInstant(value.slice(0, 10), value.slice(11), zone)
  } catch {
    return 'calendarTimeFormat'
  }
}

function elapsed({ range, from, to, allDay, timeZone }: ScheduleDraft) {
  if (!range || temporalIssue('dateRange', range)) return null
  const [first, last] = range.split(rangeSeparator)
  if (allDay) return (Temporal.PlainDate.from(first).until(last).days + 1) * daySeconds
  if (!from || !to || temporalIssue('time', from) || temporalIssue('time', to.slice(0, 5))) return null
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
  if (!next.from || temporalIssue('time', next.from)) return next
  try {
    const end = localInstant(first, next.from, next.timeZone).add({ seconds })
    const to = end.toPlainTime().toString({ smallestUnit: end.second ? 'second' : 'minute' })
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

export function scheduleIssues(value: ScheduleDraft) {
  const interval = elapsed(value)
  const { seconds, issue } = readDuration(value)
  const { range, allDay, from, to, repeat, deadline } = value
  const dates = temporalIssue('dateRange', range)
  const time = !allDay && (!from || !to || temporalIssue('time', from) || temporalIssue('time', to.slice(0, 5)))
    ? 'calendarTimeFormat' : range && !dates && !interval ? 'invalidInterval' : undefined
  const duration = dates || time ? undefined : issue ?? (interval && interval !== seconds ? 'invalidDuration' : undefined)
  const end = range.split(rangeSeparator)[1]
  // Both inputs use the same local ISO date, so comparing their padded
  // strings also handles an end time with fractional minutes.
  const beforeEnd = deadline && interval && (allDay ? deadline.slice(0, 10) < end : deadline + ':00' < end + ' ' + to)
  const deadlineIssue = dateTimeIssue(deadline, value.timeZone) ?? (beforeEnd ? 'earlyDeadline' : undefined)
  const custom = repeat.preset === 'custom'
  const repeatDate = repeat.preset !== 'none' && !range && !deadline ? 'needAnchor' : undefined
  const repeatInterval = custom && checkInput({ type: 'integer', settings: { required: true, min: 1, max: 365 } }, repeat.interval).status !== 'ok'
    ? 'invalidRepeat' : undefined
  const until = custom ? temporalIssue('date', repeat.until) : undefined
  return { dates, time, duration, repeatDate, repeatInterval, until, deadline: deadlineIssue } as const
}

export function readSchedule(draft: ScheduleDraft): ScheduleValue | undefined {
  if (Object.values(scheduleIssues(draft)).some(Boolean) || draft.reminders.some(row => reminderIssue(row, draft))) return
  return { ...draft, duration: readDuration(draft).seconds }
}
