import { format, isValid, parseISO } from 'date-fns'
import { createContext, useContext } from 'react'
import type { Temporal } from 'temporal-polyfill'
import { checkInput } from './feedback/validation'

export const firstDaysOfWeek = ['monday', 'sunday'] as const
export type FirstDayOfWeek = typeof firstDaysOfWeek[number]
export const CalendarLocaleContext = createContext<{
  firstDayOfWeek: FirstDayOfWeek; timeZone?: string
}>({ firstDayOfWeek: 'monday' })

export function useCalendarLocale() {
  const { firstDayOfWeek, timeZone } = useContext(CalendarLocaleContext)
  return { firstDay: firstDayOfWeek === 'sunday' ? 0 : 1, timeZone } as const
}

export function startOfCalendarWeek(date: Temporal.PlainDate, firstDayOfWeek: FirstDayOfWeek) {
  const offset = firstDayOfWeek === 'sunday' ? date.dayOfWeek % 7 : date.dayOfWeek - 1
  return date.subtract({ days: offset })
}

export type CalendarKind = 'date' | 'datetime' | 'time' | 'dateRange' | 'datetimeRange'
export type TemporalKind = CalendarKind | 'duration'

export const rangeSeparator = ' – '
const isoDay = 'yyyy-MM-dd'
const time = { mask: '00:00' }
// Keep the familiar two digits for days while allowing long durations.
const duration = { mask: ['00', '000', '0000'].map(days => ({ mask: days + ':00:00' })) }
const preciseDuration = { mask: duration.mask.map(({ mask }) => ({ mask: mask + ':00' })) }

// Only rearrange complete calendar components. Parsing a partial or invalid
// date as an instant would lose the user's input and could change the day.
function transpose(value: string, from: string, to: string) {
  return value.split(rangeSeparator).map(part => {
    if (part.length < isoDay.length) return part
    const date = to.replace(/yyyy|MM|dd/g, token => {
      const start = from.indexOf(token)
      return part.slice(start, start + token.length)
    })
    const rest = part.slice(isoDay.length)
    if (!rest) return date
    const source = from === isoDay ? ' ' : ', '
    const separator = to === isoDay ? ' ' : ', '
    return date + separator + rest.slice(source.length)
  }).join(rangeSeparator)
}

function calendarFormat(pattern: string) {
  const date = pattern.replace(/[a-z]/gi, '0')
  const datetime = date + ', ' + time.mask
  const masks = {
    date: { mask: date }, datetime: { mask: datetime }, time, duration, preciseDuration,
    dateRange: { mask: date + rangeSeparator + date },
    datetimeRange: { mask: datetime + rangeSeparator + datetime },
  }
  return {
    masks,
    example: transpose('2026-12-31', isoDay, pattern),
    format: (instant: number) => format(instant, pattern + ', HH:mm'),
    display: (value: string) => transpose(value, isoDay, pattern),
    read: (text: string) => transpose(text, pattern, isoDay),
  }
}

export const calendarFormats = {
  ru: calendarFormat('dd.MM.yyyy'),
  en: calendarFormat('MM/dd/yyyy'),
}

export function durationSeconds(text: string, precision: 'minutes' | 'seconds' = 'minutes') {
  const match = /^(\d{2,4}):([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(text)
  if (!match || (match[4] !== undefined) !== (precision === 'seconds')) return
  const [, days, hours, minutes, seconds = '0'] = match
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)
}

export function calendarDay(text: string) {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(text)) return null
  const selected = parseISO(text)
  return isValid(selected) ? selected : null
}

export function dayString(day: Date) {
  // A calendar day is local. UTC conversion can move it to the previous day.
  return format(day, 'yyyy-MM-dd')
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/

export function temporalIssue(kind: TemporalKind, text: string) {
  if (!text) return
  if (kind === 'duration') {
    const seconds = durationSeconds(text)
    if (seconds === undefined) return 'calendarDurationFormat'
    if (checkInput({ type: 'duration' }, seconds).status !== 'ok') return 'calendarDurationLimit'
    return
  }
  if (kind === 'time') return clock.test(text) ? undefined : 'calendarTimeFormat'
  const timed = kind === 'datetime' || kind === 'datetimeRange'
  const range = kind === 'dateRange' || kind === 'datetimeRange'
  const dates = text.split(rangeSeparator)
  for (const part of dates) {
    if (!calendarDay(part.slice(0, 10))) return 'calendarDateFormat'
    if (timed && (part[10] !== ' ' || !clock.test(part.slice(11)))) return 'calendarTimeFormat'
    if (!timed && part.length !== 10) return 'calendarDateFormat'
  }
  if (dates.length !== (range ? 2 : 1)) return 'calendarIncompleteRange'
  if (range && dates[0] > dates[1]) return 'calendarRangeOrder'
}
