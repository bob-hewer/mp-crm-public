import type { CalendarRef, SlotHeaderInfo } from '@fullcalendar/react'
import { TimelineScale, type TimelineViewport } from '@mp-crm/fullcalendar-gantt'
import { addDays, addHours, addMonths, addWeeks, addYears, setHours, startOfYear } from 'date-fns'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { bindTimelineGestures } from './timeline-gestures'
import { presetFor, shiftViewport, timelineScale } from './timeline-scale'

// On a year scale a single pixel covers several days. Keep scroll updates local
// to the title so Scheduler does not rebuild every slot and event on each tick.
function createCenter(date: Date) {
  const listeners = new Set<() => void>()
  return {
    read: () => date,
    set(value: Date) {
      date = value
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function TimelineTitle({ center, locale, mode }: {
  center: ReturnType<typeof createCenter>
  locale: string
  mode: string
}) {
  const format = useMemo(() => new Intl.DateTimeFormat(locale, mode.endsWith('Year') ? { year: 'numeric' }
    : mode.endsWith('Month') ? { year: 'numeric', month: 'long' }
      : { year: 'numeric', month: 'long', day: 'numeric' }), [locale, mode])
  return useSyncExternalStore(center.subscribe, () => format.format(center.read()))
}

function YearRange({ center, count }: { center: ReturnType<typeof createCenter>; count: number }) {
  // At either edge a fraction of another year can be visible. Count the labels
  // whose centres lie in the viewport, including the left but not the right edge.
  return useSyncExternalStore(center.subscribe, () => {
    const date = center.read()
    const start = startOfYear(date)
    const fraction = (+date - +start) / (+addYears(start, 1) - +start)
    const first = date.getFullYear() + Math.ceil(fraction - (count + 1) / 2)
    const last = date.getFullYear() + Math.ceil(fraction + (count - 1) / 2) - 1
    return first === last ? String(first) : `${first}–${last}`
  })
}

function slotLabel(info: SlotHeaderInfo) {
  if (info.isTime) {
    const hour = info.textParts.find(part => part.type === 'hour')?.value
    const skip = info.date.getHours() % 2 ? '@max-[18px]/slot:invisible'
      : info.date.getHours() % 4 ? '@max-[10px]/slot:invisible' : ''
    return (
      <>
        <span className="hidden @min-[46px]/slot:inline">{info.text}</span>
        <span className={`@min-[46px]/slot:hidden ${skip}`}>{hour}</span>
      </>
    )
  }
  if (info.level) return info.text
  if (info.view.type.endsWith('Month')) return (
    <>
      <span className="hidden @min-[40px]/slot:inline">{info.text}</span>
      <span className="@min-[40px]/slot:hidden">{info.date.getMonth() + 1}</span>
    </>
  )
  const compact = info.dayNumberText
  if (!compact) return info.text
  return (
    <>
      <span className="hidden @min-[88px]/slot:inline">{info.text}</span>
      <span className="@min-[88px]/slot:hidden">{compact}</span>
    </>
  )
}

type Frame = { scale: number; pivot: number; offset: number }
const resting: Frame = { scale: 1, pivot: 0, offset: 0 }

function createMotion() {
  let value = resting
  let frame = 0
  const listeners = new Set<() => void>()
  function show(next: Frame) {
    value = next
    for (const listener of listeners) listener()
  }
  return {
    read: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    stop() { cancelAnimationFrame(frame) },
    show,
    settle(from: Frame) {
      cancelAnimationFrame(frame)
      show(from)
      if (from.scale === 1) return
      const start = performance.now()
      const tick = (now: number) => {
        const t = Math.max(0, Math.min(1, (now - start) / 160))
        show(t === 1 ? resting : { ...from, scale: 1 + (from.scale - 1) * (1 - t) ** 3 })
        if (t < 1) frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
    },
  }
}

const idleMotion = createMotion()

// One commit drives both canvases and the planning layer. Scheduler remains
// a stable child and never renders on intermediate animation frames.
export function TimelineMotion({ host, motion, children }: {
  host?: RefObject<HTMLDivElement | null>
  motion?: ReturnType<typeof createMotion>
  children: ReactNode
}) {
  const store = motion ?? idleMotion
  const view = useSyncExternalStore(store.subscribe, store.read)
  useLayoutEffect(() => {
    if (!host?.current || view === resting) return
    const canvases = host.current.querySelectorAll<HTMLElement>('[data-timeline-canvas]')
    for (const canvas of canvases) {
      const pane = canvas.parentElement!
      const width = pane.getBoundingClientRect().width
      const origin = pane.scrollLeft - (parseFloat(canvas.style.translate) || 0) + (view.pivot + 0.5) * width
      const offset = (1 - view.scale) * origin + view.offset * width
      canvas.style.setProperty('--timeline-scale', String(view.scale))
      canvas.style.setProperty('--timeline-offset', `${offset}px`)
    }
    return () => {
      for (const canvas of canvases) {
        canvas.style.removeProperty('--timeline-scale')
        canvas.style.removeProperty('--timeline-offset')
      }
    }
  }, [host, view])
  return <TimelineScale value={view.scale}>{children}</TimelineScale>
}

export function useTimelineViewport(calendar: RefObject<CalendarRef | null>, today: Date, locale: string,
  initial: string, family?: 'gantt' | 'mpTimeline') {
  const [center] = useState(() => createCenter(setHours(today, 12)))
  const [target, setTarget] = useState(center.read)
  const host = useRef<HTMLDivElement>(null)
  const [motion] = useState(createMotion)
  const [zoom, setZoom] = useState(() => ({ scale: timelineScale(presetFor(initial), 0), from: resting }))
  const requested = useRef(zoom.scale)
  const { scale, from } = zoom

  const commit = useCallback((next: typeof scale, date: Date, transition = resting) => {
    const changed = next.step !== requested.current.step
    requested.current = next
    center.set(date)
    setTarget(date)
    setZoom({ scale: next, from: transition })
    if (changed && family) calendar.current?.getApi().changeView(family + next.step, date)
  }, [calendar, center, family])

  useLayoutEffect(() => {
    motion.settle(zoom.from)
    return motion.stop
  }, [motion, zoom])

  useEffect(() => {
    const element = host.current
    if (!element || !family) return
    function width() {
      return host.current!.querySelector('[data-timeline-canvas=body]')!.parentElement!.getBoundingClientRect().width
    }
    // Invert the transform still on screen when the next input arrives.
    function atPointer(anchor: number) {
      const { scale, pivot, offset } = motion.read()
      return shiftViewport(center.read(), requested.current, pivot + (anchor - offset - pivot) / scale)
    }
    return bindTimelineGestures(element, {
      wheel(delta, anchor) {
        const previous = requested.current
        const next = timelineScale(previous.span * 1.35 ** (delta / 100), width(), previous.step)
        if (next.span === previous.span) return
        const date = shiftViewport(atPointer(anchor), next, -anchor)
        const ratio = motion.read().scale * next.span / previous.span
        const factor = Math.max(0.6, Math.min(1.7, ratio))
        commit(next, date, matchMedia('(prefers-reduced-motion: reduce)').matches
          ? resting : { scale: factor, pivot: anchor, offset: 0 })
      },
      grab(anchor) {
        motion.stop()
        const date = atPointer(anchor)
        const start = requested.current.span / motion.read().scale
        let base = anchor
        let moved = false
        const paneWidth = width()
        return (pointer, dy, end) => {
          if (!moved && pointer === anchor && !dy && motion.read() === resting) return
          moved = true
          const previous = requested.current
          const next = timelineScale(start * 2 ** (-dy / 80), paneWidth, previous.step)
          const factor = previous.span / next.span
          const offset = pointer - base
          // Preview directly until more virtual cells are needed. Rebase at
          // the same date, even if the drag crosses a unit boundary.
          const overflow = Math.abs(offset) + Math.max(0, 1 - factor) * (0.5 + Math.abs(base))
          if (end || next.step !== previous.step || factor > 1.45 || overflow > factor * 0.18) {
            commit(next, shiftViewport(date, next, -pointer))
            base = pointer
          } else {
            motion.show({ scale: factor, pivot: base, offset })
          }
        }
      },
    })
  }, [commit, center, motion, family])

  // Locale remounts the calendar. Take the live center on remount and on each
  // explicit navigation, retaining the exact instant across coarse scales.
  const viewport = useMemo<TimelineViewport>(() => ({
    center: center.read(),
    visibleSlots: scale.count,
    overscan: Math.ceil(scale.count * Math.max(0.18, (1 / from.scale - 1) * (0.5 + Math.abs(from.pivot)))),
    onScroll(date, rebase) {
      center.set(date)
      if (rebase) {
        setTarget(date)
        calendar.current?.getApi().gotoDate(date)
      }
    },
  }), [target, scale, from, center, calendar, locale])

  const slotHeaderContent = useCallback((info: SlotHeaderInfo) =>
    info.level && info.view.type.endsWith('Year')
      ? <YearRange center={center} count={scale.count} />
      : slotLabel(info), [center, scale.count])

  if (!family) return
  const mode = family + scale.step
  const move = { Hour: addHours, Day: addDays, Week: addWeeks, Month: addMonths, Year: addYears }[scale.step]
  function goTo(date: Date) {
    // Each navigation is a command, even when returning to the same task.
    const request = new Date(date)
    center.set(request)
    setTarget(request)
    calendar.current?.getApi().gotoDate(request)
  }
  return {
    host, goTo, mode,
    transition: { host, motion },
    options: { mpTimeline: viewport, slotHeaderContent },
    heading: { center, locale, mode },
    navigate(direction: -1 | 0 | 1) {
      goTo(direction ? move(center.read(), direction) : new Date())
    },
    changeScale(view: string) {
      commit(timelineScale(presetFor(view), 0), new Date(center.read()))
    },
  }
}
