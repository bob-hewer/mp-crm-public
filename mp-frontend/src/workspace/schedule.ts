import { Temporal } from 'temporal-polyfill'
import { calendarFormats, rangeSeparator } from '../ui/calendar-values'
import enTasks from '../../resources/i18n/en/tasks.json'
import ruTasks from '../../resources/i18n/ru/tasks.json'
import type { ScheduleParts } from './schema'

// Calendar dates include their end day. All-day instants use an exclusive
// boundary in the user's zone, so subtract a calendar day, never 24 hours.
export function scheduleText(parts: ScheduleParts, values: Record<string, unknown>, locale: string, zone: string) {
  const language = locale === 'ru' ? 'ru' : 'en'
  const text = language === 'ru' ? ruTasks : enTasks
  const allDay = !!parts.allDay && values[parts.allDay] === true
  const milestone = parts.start && parts.end && values[parts.start] === values[parts.end]
  function date(role: 'start' | 'end' | 'deadline') {
    const key = parts[role]
    const raw = key && values[key]
    if (typeof raw !== 'string' || !raw) return ''
    try {
      const format = calendarFormats[language].display
      if (raw.length === 10) return format(Temporal.PlainDate.from(raw).toString())
      const instant = Temporal.Instant.from(raw).toZonedDateTimeISO(zone)
      if (allDay && role !== 'deadline') {
        const day = instant.toPlainDate()
        return format((role === 'end' && !milestone ? day.subtract({ days: 1 }) : day).toString())
      }
      return format(instant.toPlainDateTime().toString({ smallestUnit: instant.second ? 'second' : 'minute' }).replace('T', ' '))
    } catch { return '' }
  }
  const start = date('start')
  const end = date('end')
  const deadline = date('deadline')
  const result: string[] = []
  if (start && end) {
    const [day, time] = end.split(', ')
    const last = time && start.startsWith(day + ', ') ? time : end
    result.push(start === end ? start : start + rangeSeparator + last)
  } else {
    if (start) result.push(text['tasks.field.start'] + ' ' + start)
    if (end) result.push(text['tasks.field.end'] + ' ' + end)
    const seconds = parts.duration && values[parts.duration]
    if (typeof seconds === 'number' && seconds > 0) {
      const units = [[3600, 'hour'], [60, 'minute'], [1, 'second']] as const
      let left = seconds
      result.push(units.flatMap(([n, unit]) => {
        const count = Math.floor(left / n)
        left %= n
        return count ? [new Intl.NumberFormat(language, { style: 'unit', unit }).format(count)] : []
      }).join(' '))
    }
  }
  if (deadline) result.push(text['tasks.field.deadline'] + ' ' + deadline)
  return result.join(' · ')
}
