import type { timelineSteps } from '@mp-crm/fullcalendar-gantt'
import { addDays, addMonths, addWeeks, addYears, differenceInCalendarDays, startOfDay, startOfISOWeek, startOfMonth, startOfYear } from 'date-fns'

type Step = typeof timelineSteps[number]

// Span is continuous. Nominal days only select the unit and its density.
// Positions inside a month/year use the actual calendar interval below.
const year = 365.25
// Switch before neighbouring labels collide. Bound each threshold so a
// narrow pane still has all five presets and wide monitors keep useful detail.
const units = [
  { step: 'Hour', days: 1 / 24, preset: 1, pixels: 21, min: 1.6, max: 2.5 },
  { step: 'Day', days: 1, preset: 7, pixels: 46, min: 11, max: 23 },
  { step: 'Week', days: 7, preset: 56, pixels: 68, min: 70, max: 140 },
  { step: 'Month', days: year / 12, preset: year, pixels: 54, min: 460, max: 730 },
  { step: 'Year', days: year, preset: year * 5, pixels: 1, min: Infinity, max: Infinity },
] as const

export function presetFor(view: string) {
  return units.find(unit => view.endsWith(unit.step))?.preset ?? 1
}

export function timelineScale(span: number, width: number, previous?: Step) {
  span = Math.max(1, Math.min(year * 5, span))
  const last = units.findIndex(unit => unit.step === previous)
  const { step, days } = units.find((unit, index) => {
    const threshold = Math.max(unit.min, Math.min(unit.max, width * unit.days / unit.pixels))
    // Use different thresholds in opposite directions to avoid oscillation.
    return span < threshold * (index < last ? 0.9 : 1)
  })!
  return { span, step, count: span / days }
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
