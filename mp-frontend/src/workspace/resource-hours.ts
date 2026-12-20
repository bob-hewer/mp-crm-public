import { Temporal } from 'temporal-polyfill'
import type { RecordRow } from '../records'
import { startOfCalendarWeek, type FirstDayOfWeek } from '../ui/calendar-values'
import { dayStart } from './preferences'

export function minuteText(minute: number) {
  return String(Math.floor(minute / 60) % 24).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0')
}

export function hourRange(start: string, end: string) {
  if (!dayStart.test(start) || !dayStart.test(end)) return
  const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))
  const startMinute = minutes(start)
  const endMinute = minutes(end) || 1440
  if (startMinute < endMinute) return { startMinute, endMinute }
}

export function resourceWeek(timeZone: string, offset: number, anchor = new Date(), firstDay: FirstDayOfWeek = 'monday') {
  const date = Temporal.Instant.fromEpochMilliseconds(+anchor).toZonedDateTimeISO(timeZone).toPlainDate()
  const start = startOfCalendarWeek(date, firstDay).add({ weeks: offset })
  return Array.from({ length: 8 }, (_, days) => new Date(start.add({ days }).toZonedDateTime(timeZone).epochMilliseconds))
}

export function loadInterval(row: RecordRow) {
  const { start, end, quantity } = row.values
  if (typeof start !== 'string' || typeof end !== 'string' || typeof quantity !== 'number' ||
    ['start', 'end', 'quantity'].some(field => row.ruleStates?.[field]?.visible === false)) return
  const from = Date.parse(start)
  const until = Date.parse(end)
  if (from < until && quantity > 0) return { from, until, quantity }
}

// Use physical elapsed time for the denominator. The resource's local days
// may be shorter or longer than 24h even within the same week.
export function dailyLoad(days: Date[], rows: RecordRow[], capacity?: number) {
  const intervals = rows.map(loadInterval).filter(value => value !== undefined)
  return days.slice(0, -1).map((date, index) => {
    const end = +days[index + 1]
    const amount = intervals.reduce((sum, { from, until, quantity }) =>
      sum + Math.max(0, Math.min(end, until) - Math.max(+date, from)) * quantity, 0)
    return { date, hours: amount / 3600000, fraction: capacity ? amount / ((end - +date) * capacity) : undefined }
  })
}
