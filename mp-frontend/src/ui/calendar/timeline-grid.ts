import type { TimelineViewport, timelineSteps } from '@mp-crm/fullcalendar-gantt'
import { getDaysInMonth, getDaysInYear } from 'date-fns'

type Step = typeof timelineSteps[number]
const hour = 1 / 24
const month = 365.25 / 12
// Count visible periods independently of the size of the viewport. The
// native slot owns the major boundary and may contain several minor ones.
const steps = [
  hour / 2, hour, 2 * hour, 4 * hour, 6 * hour, 12 * hour,
  1, 2, 4, 8, 16, month, 2 * month, 3 * month, 6 * month, 12 * month,
]

// Use the finer division up to 48 intervals. On the way back wait until
// at most 42 would fit before switching back. At most one pair is fading.
export function gridInterval(days: number, previous = steps[0]) {
  if (days <= 1) return steps[0]
  let index = Math.max(steps.indexOf(previous), 0)
  while (index < steps.length - 1 && days / steps[index] > 48) index++
  while (index > 0 && days / steps[index - 1] < 42) index--
  if (days >= 24 * month && steps[index] < month) return month
  return steps[index]
}

export function gridSnap(interval: number, slotDays: number): NonNullable<TimelineViewport['snap']> {
  return {
    fraction: interval / slotDays,
    duration: {
      milliseconds: interval < 1 ? Math.round(interval * 86400000) : 0,
      days: interval >= 1 && interval < month ? interval : 0,
      months: interval >= month ? Math.round(interval / month) : 0,
      years: 0,
    },
  }
}

// The same marks stay in place in both directions. Quantise the visual
// blend so the browser can reuse the style throughout most zoom frames.
export function gridBlend(days: number) {
  const index = steps.findIndex(interval => days / interval < 54)
  const fine = steps[index]
  const coarse = steps[index + 1] ?? fine
  const mix = Math.max(0, Math.min(1, (days / fine - 38) / 16))
  return { fine, coarse, mix: Math.round(mix * 8) / 8 }
}

export function gridClass(view: string, date: Date) {
  if (view.endsWith('Hour')) {
    if (date.getHours() % 2) return ' timeline-odd-hour'
    if (date.getHours() % 4) return ' timeline-even-hour'
  }
  if (view.endsWith('Month')) return ' timeline-days-' + getDaysInMonth(date)
  if (view.endsWith('Year')) return ' timeline-days-' + getDaysInYear(date)
  return ''
}

// Scheduler projects civil days inside a month or year. Include February
// and actual month boundaries even when the annual slot has 366 days.
export function gridMarks(length: number, interval: number) {
  const marks: number[] = []
  if (length >= 365) {
    // Both year shapes are shared across the whole viewport. Derive all
    // twelve offsets from the calendar without involving local DST.
    const year = length === 366 ? 2000 : 2001
    const origin = Date.UTC(year, 0, 1)
    const stride = Math.max(1, Math.round(interval / month))
    for (let index = 0; index < 12; index++) {
      const start = (Date.UTC(year, index, 1) - origin) / 86400000
      if (index && index % stride === 0) marks.push(start)
      if (interval < month) marks.push(start + interval)
    }
  } else {
    const count = Math.round(length / interval)
    for (let i = 1; i < count; i++) marks.push(i * interval)
  }
  return marks.map(value => value / length)
}

// One gradient per calendar length. Common lines keep their contrast.
// Changing the mix never replaces a slot, label or event hit target.
function gradient(length: number, fine: number, coarse: number) {
  const ticks = new Map<number, string>()
  for (const x of gridMarks(length, fine)) ticks.set(x, 'fine')
  for (const x of gridMarks(length, coarse)) ticks.set(x, ticks.has(x) ? 'minor' : 'coarse')
  const stops = [...ticks].sort(([a], [b]) => a - b).map(([fraction, level]) => {
    const x = (100 * fraction).toFixed(5) + '%'
    const end = 'calc(' + x + ' + 1px)'
    return 'transparent ' + x + ', var(--timeline-' + level + ') ' + x + ' ' + end + ', transparent ' + end
  })
  return stops.length ? 'linear-gradient(to right, ' + stops.join(', ') + ')' : 'none'
}

export function paintGrid(host: HTMLElement, step: Step, days: number) {
  const { fine, coarse, mix } = gridBlend(days)
  const labels = step === 'Hour' && days > 1 ? (days > 2 ? '4' : '2') : undefined
  if (host.dataset.hourLabels !== labels) {
    if (labels) host.dataset.hourLabels = labels
    else delete host.dataset.hourLabels
  }
  const key = step + '-' + steps.indexOf(fine)
  const style = host.style
  const blend = String(mix)
  if (style.getPropertyValue('--timeline-blend') !== blend) style.setProperty('--timeline-blend', blend)
  if (host.dataset.timelineGrid === key) return
  host.dataset.timelineGrid = key
  if (step === 'Hour' && coarse > hour) host.dataset.hourStride = fine >= 2 * hour ? '4' : '2'
  else delete host.dataset.hourStride
  if (step === 'Month' || step === 'Year') {
    for (const length of step === 'Month' ? [28, 29, 30, 31] : [365, 366]) {
      style.setProperty('--timeline-grid-' + length, gradient(length, fine, coarse))
    }
  } else {
    const length = step === 'Hour' ? hour : step === 'Day' ? 1 : 7
    style.setProperty('--timeline-grid', gradient(length, fine, coarse))
  }
}
