import type { timelineSteps } from '@mp-crm/fullcalendar-gantt'
import { addDays, addMonths, addWeeks, addYears, differenceInCalendarDays, startOfDay, startOfISOWeek, startOfMonth, startOfYear } from 'date-fns'
import { gridInterval, gridSnap } from './timeline-grid'

type Step = typeof timelineSteps[number]

// Span is continuous. Nominal days only select the unit and its density.
// Positions inside a month/year use the actual calendar interval below.
const year = 365.25
// FullCalendar keeps real calendar cells for hit testing. The ruler can
// subdivide them, so resize alone never changes a date or snap interval.
const units = [
  { step: 'Hour', days: 1 / 24, preset: 1, until: 54 / 24 },
  { step: 'Day', days: 1, preset: 7, until: 14 },
  { step: 'Week', days: 7, preset: 28, until: 84 },
  { step: 'Month', days: year / 12, preset: year, until: year * 1.5 },
  { step: 'Year', days: year, preset: year * 5, until: Infinity },
] as const

export function presetFor(view: string) {
  return units.find(unit => view.endsWith(unit.step))?.preset ?? 1
}

export function timelineScale(span: number, previous?: Step, previousInterval?: number) {
  span = Math.max(1, Math.min(year * 5, span))
  const last = units.findIndex(unit => unit.step === previous)
  const { step, days } = units.find((unit, index) => {
    // Use different thresholds in opposite directions to avoid oscillation.
    return span < unit.until * (index < last ? 0.9 : 1)
  })!
  const interval = gridInterval(span, previousInterval)
  return { span, step, count: span / days, interval, snap: gridSnap(interval, days) }
}

export function timelineOverscan({ step, count }: ReturnType<typeof timelineScale>, linked: boolean) {
  if (step !== 'Hour') return Math.max(10, Math.ceil(count * 0.85))
  const normal = Math.ceil(count * 0.29)
  if (!linked) return normal
  // Both panes need to cover a centred zoom to the day grid without a
  // synchronous refill. Allow one partially visible cell at each edge.
  const hoursAtTransition = units[0].until / units[0].days
  return Math.max(normal, Math.ceil((hoursAtTransition - count) / 2) + 1)
}

const intervals = {
  Day: { start: startOfDay, add: addDays },
  Week: { start: startOfISOWeek, add: addWeeks },
  Month: { start: startOfMonth, add: addMonths },
  Year: { start: startOfYear, add: addYears },
}

// Hours are elapsed time. The larger Scheduler cells are civil intervals:
// keep local midnight on the grid even on a 23- or 25-hour day.
export function shiftViewport(date: Date, scale: ReturnType<typeof timelineScale>, fraction: number) {
  const offset = scale.count * fraction
  if (!offset) return date
  if (scale.step === 'Hour') return new Date(Math.round(+date + offset * 3600000))
  const unit = intervals[scale.step]
  const start = unit.start(date)
  const length = (d: Date) => differenceInCalendarDays(unit.add(d, 1), d)
  const clock = ((date.getHours() * 60 + date.getMinutes()) * 60 + date.getSeconds()) * 1000 + date.getMilliseconds()
  const position = (differenceInCalendarDays(date, start) + clock / 86400000) / length(start) + offset
  const whole = Math.floor(position)
  const shifted = unit.add(start, whole)
  shifted.setHours(0, 0, 0, Math.round((position - whole) * length(shifted) * 86400000))
  return shifted
}
