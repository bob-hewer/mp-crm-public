import type { CalendarRef, SlotHeaderInfo } from '@fullcalendar/react'
import { TimelineScale, type TimelineViewport } from '@mp-crm/fullcalendar-gantt'
import { addDays, addHours, addMonths, addWeeks, addYears, setHours, startOfYear } from 'date-fns'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { paintGrid } from './timeline-grid'
import { bindTimelineGestures } from './timeline-gestures'
import { presetFor, shiftViewport, timelineOverscan, timelineScale } from './timeline-scale'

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

// Dates and hit targets belong to Scheduler. The same 24 clock captions
// recur across days, so a cold scroll can reuse their responsive markup.
function hourLabels() {
  const labels = new Map<string, ReactNode>()
  return ({ text, textParts }: SlotHeaderInfo) => {
    const cached = labels.get(text)
    if (cached) return cached
    const hour = textParts.find(part => part.type === 'hour')?.value
    if (!hour) return text
    const label = text.startsWith(hour)
      ? <>{hour}<span className="hidden @min-[46px]/slot:inline">{text.slice(hour.length)}</span></>
      : <>
        <span className="hidden @min-[46px]/slot:inline">{text}</span>
        <span className="@min-[46px]/slot:hidden">{hour}</span>
      </>
    labels.set(text, label)
    return label
  }
}

function slotLabel(info: SlotHeaderInfo) {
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

// Scheduler's timelineLength() marks the elements whose own width or inset
// follows time. Keep that small set only while a projection is active. The
// virtual window can replace cells and bars between two animation frames.
function projectTimeline(host: HTMLElement) {
  const selector = '[style*="var(--timeline-scale"]'
  const lengths = new Set<HTMLElement>()
  const origins = new Set<HTMLElement>()
  let scale = ''
  let offset = ''

  function register(element: HTMLElement) {
    lengths.add(element)
    if (element.style.insetInlineStart.includes('var(--timeline-offset')) origins.add(element)
  }
  host.querySelectorAll<HTMLElement>(selector).forEach(register)

  // Mutation delivery precedes paint. Project newly mounted nodes even if
  // the user holds the ruler still and there is no further animation frame.
  const observer = new MutationObserver(records => {
    if (records.some(record => record.removedNodes.length)) {
      for (const element of lengths) {
        if (host.contains(element)) continue
        lengths.delete(element)
        origins.delete(element)
      }
    }
    function mount(element: HTMLElement) {
      register(element)
      element.style.setProperty('--timeline-scale', scale)
      if (origins.has(element)) element.style.setProperty('--timeline-offset', offset)
    }
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement) || !host.contains(node)) continue
        if (node.matches(selector)) mount(node)
        if (node.childElementCount) node.querySelectorAll<HTMLElement>(selector).forEach(mount)
      }
    }
  })
  observer.observe(host, { childList: true, subtree: true })

  return {
    show(nextScale: string, nextOffset: string) {
      if (scale !== nextScale) {
        scale = nextScale
        for (const element of lengths) element.style.setProperty('--timeline-scale', scale)
      }
      if (offset !== nextOffset) {
        offset = nextOffset
        for (const element of origins) element.style.setProperty('--timeline-offset', offset)
      }
    },
    reset() {
      observer.disconnect()
      for (const element of lengths) element.style.removeProperty('--timeline-scale')
      for (const element of origins) element.style.removeProperty('--timeline-offset')
    },
  }
}

function createMotion(hosts: () => Iterable<CanvasHost> = () => []) {
  const active = new Map<HTMLElement, ReturnType<typeof projectTimeline>>()
  let value = resting
  let frame = 0
  let gridTimer: number | undefined
  function stop() {
    cancelAnimationFrame(frame)
    window.clearTimeout(gridTimer)
  }
  const listeners = new Set<() => void>()
  function show(next: Frame) {
    if (next === resting) {
      for (const projection of active.values()) projection.reset()
      active.clear()
    } else {
      // Read both panes before the first CSS write to avoid a second layout.
      const offsets = new Map<HTMLElement, number>()
      for (const host of hosts()) {
        const root = host.current
        const body = root?.querySelector<HTMLElement>('[data-timeline-canvas=body]')
        if (!root || !body) continue
        const pane = body.parentElement!
        const width = pane.getBoundingClientRect().width
        const origin = pane.scrollLeft - (parseFloat(body.style.translate) || 0) + (next.pivot + 0.5) * width
        offsets.set(root, (1 - next.scale) * origin + next.offset * width)
      }
      for (const [root, offset] of offsets) {
        let projection = active.get(root)
        if (!projection) {
          projection = projectTimeline(root)
          active.set(root, projection)
        }
        projection.show(String(next.scale), `${offset}px`)
      }
    }
    const changed = value.scale !== next.scale
    value = next
    if (changed) for (const listener of listeners) listener()
  }
  return {
    read: () => value,
    readScale: () => value.scale,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    stop,
    settleGrid(finish: () => void) {
      gridTimer = window.setTimeout(finish, 100)
    },
    show,
    animate(to: Frame, finish: () => void) {
      stop()
      const start = performance.now()
      const initial = value.scale
      const tick = (now: number) => {
        const t = Math.max(0, Math.min(1, (now - start) / 140))
        show({ ...to, scale: to.scale + (initial - to.scale) * (1 - t) ** 3 })
        if (t < 1) frame = requestAnimationFrame(tick)
        else finish()
      }
      frame = requestAnimationFrame(tick)
    },
  }
}

const idleMotion = createMotion()

// Keep the provider stable. Only Gantt's planning layer consumes zoom frames.
export function TimelineMotion({ motion = idleMotion, children }: {
  motion?: ReturnType<typeof createMotion>
  children: ReactNode
}) {
  return <TimelineScale value={motion}>{children}</TimelineScale>
}

// At the start of a gesture the window can be asymmetric after scrolling.
// Map the mounted slots back to their unscaled coordinates once per window.
function measureWindow(element: HTMLElement, current: Frame) {
  const row = element.querySelector('.calendar-timeline-slot')!.parentElement!
  const pane = row.closest('[data-timeline-canvas]')!.parentElement!.getBoundingClientRect()
  const bounds = row.getBoundingClientRect()
  const source = (x: number) => current.pivot + ((x - pane.left) / pane.width - 0.5 - current.pivot - current.offset) / current.scale
  const left = source(bounds.left)
  const right = source(bounds.right)
  return {
    fits({ scale, pivot, offset }: Frame) {
      return (left - pivot) * scale + pivot + offset <= -0.5 &&
        (right - pivot) * scale + pivot + offset >= 0.5
    },
  }
}

type Scale = ReturnType<typeof timelineScale>
type CanvasHost = RefObject<HTMLDivElement | null>

// Both panes share the initial viewport, even if only one is mounted.
// Scrolling must not re-render the scheduler just to store a new centre.
export const TimelineNavigation = createContext<{
  initial?: { scale: Scale; date: Date }
  remember: (scale: Scale, date: Date) => void
} | null>(null)

// The page owns one width preference, including when a linked pane is absent.
export const defaultColumnsPercent = 38
export const TimelineColumns = createContext<{
  percent: number
  resize: NonNullable<TimelineViewport['onColumnsResize']>
} | null>(null)
type ApplyView = (scale: Scale, date: Date, navigate: boolean) => void

// Keep the link outside the collapsible panes. A shared frame drives both
// projections, while native horizontal scroll never updates React options.
export function createTimelineLink() {
  const members = new Map<CanvasHost, ApplyView>()
  const motion = createMotion(() => members.keys())
  const mirrored = new Map<CanvasHost, number>()
  let latest: { scale: Scale; date: Date } | undefined
  function pane(host: CanvasHost) {
    return host.current?.querySelector('[data-timeline-canvas=body]')?.parentElement
  }
  return {
    motion,
    read: () => latest,
    attach(host: CanvasHost, apply: ApplyView) {
      // The remounted pane starts a new date buffer at the live centre.
      // Align existing panes once so their equal-width grids share an origin.
      if (latest) {
        for (const receive of members.values()) receive(latest.scale, new Date(latest.date), true)
      }
      members.set(host, apply)
      return () => {
        members.delete(host)
        mirrored.delete(host)
        motion.stop()
        motion.show(resting)
      }
    },
    publish(source: CanvasHost, scale: Scale, date: Date, navigate: boolean) {
      latest = { scale, date }
      mirrored.clear()
      for (const [host, receive] of members) {
        if (host !== source) receive(scale, date, navigate)
      }
    },
    scroll(source: CanvasHost, scale: Scale, date: Date) {
      const x = pane(source)?.scrollLeft
      const expected = mirrored.get(source)
      mirrored.delete(source)
      if (x != null && x === expected) return
      latest = { scale, date }
      if (x == null) return
      for (const host of members.keys()) {
        if (host === source) continue
        const target = pane(host)
        const header = host.current?.querySelector('[data-timeline-canvas=header]')?.parentElement
        if (!target || !header || (target.scrollLeft === x && header.scrollLeft === x)) continue
        // Immediately after mounting, Scheduler can still treat its header
        // as the scroll source and ignore a programmatic body-only scroll.
        mirrored.set(host, x)
        header.scrollLeft = x
        target.scrollLeft = x
      }
    },
  }
}

export function useTimelineViewport(calendar: RefObject<CalendarRef | null>, today: Date, locale: string,
  initial: string, family?: 'gantt' | 'mpTimeline', link?: ReturnType<typeof createTimelineLink>, hideHeader = false) {
  const columns = useContext(TimelineColumns)
  const navigation = useContext(TimelineNavigation)
  const resizeColumns = columns?.resize
  const [center] = useState(() => createCenter(link?.read()?.date ?? navigation?.initial?.date ?? setHours(today, 12)))
  const [target, setTarget] = useState(center.read)
  const host = useRef<HTMLDivElement>(null)
  const [motion] = useState(() => link?.motion ?? createMotion(() => [host]))
  const [scale, setScale] = useState(() => link?.read()?.scale ?? navigation?.initial?.scale ?? timelineScale(presetFor(initial)))
  const requested = useRef(scale)
  const wheelGoal = useRef(scale.span)
  const incoming = useRef<Frame | undefined>(undefined)

  const apply = useCallback<ApplyView>((next, date, navigate) => {
    const changed = next.step !== requested.current.step
    requested.current = next
    wheelGoal.current = next.span
    center.set(date)
    setTarget(date)
    setScale(next)
    if (changed && family) calendar.current?.getApi().changeView(family + next.step, date)
    else if (navigate) calendar.current?.getApi().gotoDate(date)
  }, [calendar, center, family])

  useLayoutEffect(() => {
    if (link) return link.attach(host, apply)
    return () => {
      motion.stop()
      motion.show(resting)
    }
  }, [link, apply, motion])

  const commit = useCallback((next: Scale, date: Date, enter?: Frame, navigate = false) => {
    motion.stop()
    incoming.current = enter ?? resting
    navigation?.remember(next, date)
    link?.publish(host, next, date, navigate)
    apply(next, date, navigate)
  }, [apply, link, motion, navigation])

  useLayoutEffect(() => {
    const enter = incoming.current
    // Only the initiating pane starts or resets the shared animation.
    if (!enter && link) return
    incoming.current = undefined
    motion.show(enter ?? resting)
    if (enter && enter !== resting) motion.animate({ ...enter, scale: 1 }, () => motion.show(resting))
  }, [link, motion, scale, target])

  // Linked panes share a density. Only crossing an interval threshold
  // changes the CSS. Resizing the pane never changes the logical grid.
  useLayoutEffect(() => {
    const element = host.current
    if (!element || !family) return
    const update = () => {
      const days = scale.span / motion.readScale()
      paintGrid(element, scale.step, days)
    }
    update()
    return motion.subscribe(update)
  }, [family, motion, scale])

  useEffect(() => {
    const element = host.current
    if (!element || !family) return
    // Invert the transform still on screen when the next input arrives.
    function sourcePosition(anchor: number) {
      const { scale, pivot, offset } = motion.read()
      return pivot + (anchor - offset - pivot) / scale
    }
    return bindTimelineGestures(element, {
      wheel(delta, anchor) {
        const previous = requested.current
        const mounted = measureWindow(element, motion.read())
        const next = timelineScale(wheelGoal.current * 1.35 ** (delta / 100), previous.step, previous.interval)
        if (next.span === wheelGoal.current) return
        wheelGoal.current = next.span
        const pivot = sourcePosition(anchor)
        const point = shiftViewport(center.read(), previous, pivot)
        const frame = { scale: previous.span / next.span, pivot, offset: anchor - pivot }
        const date = shiftViewport(point, next, -anchor)
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
          commit(next, date)
        } else if (!mounted.fits(frame)) {
          // Near an edge the new range can extend past the last mounted slot.
          // Start on the larger window at the old visual scale, then ease out
          // around the same pointer without exposing an empty strip.
          const scale = motion.read().scale / frame.scale
          commit(next, date, { scale, pivot: anchor, offset: 0 })
        } else {
          // Reuse the projected slots through a whole wheel burst. Only the
          // final frame updates Scheduler's hit testing and calendar options.
          motion.animate(frame, () => commit(next, date))
        }
      },
      grab(anchor) {
        motion.stop()
        let base = sourcePosition(anchor)
        const date = shiftViewport(center.read(), requested.current, base)
        const start = requested.current.span / motion.read().scale
        wheelGoal.current = start
        let moved = false
        let mounted: ReturnType<typeof measureWindow> | undefined
        let last = requested.current
        return (pointer, dy, end) => {
          if (!moved && pointer === anchor && !dy && motion.read() === resting) return
          moved = true
          motion.stop()
          const previous = requested.current
          const next = timelineScale(start * 2 ** (-dy / 80), last.step, last.interval)
          last = next
          const frame = { scale: previous.span / next.span, pivot: base, offset: pointer - base }
          function settle() {
            mounted = undefined
            // Releasing after a pause or returning to the starting position
            // does not require another layout of both linked calendars.
            if (previous.span === next.span && base === pointer && previous.step === next.step && previous.interval === next.interval) {
              wheelGoal.current = next.span
              motion.show(resting)
              return
            }
            commit(next, shiftViewport(date, next, -pointer))
            base = pointer
          }
          // A previous grid update may still be rendering. Its layout effect
          // clears the projection, so include this movement in the update.
          if (end || incoming.current) return settle()
          mounted ??= measureWindow(element, motion.read())
          // A change of unit replaces the grid, labels and business-hour
          // segments in both panes. Keep the existing projection during a
          // quick reversal. Refill immediately if it would expose a gap.
          if (!mounted.fits(frame) || (frame.scale > 2.5 && next.step !== previous.step)) {
            settle()
          } else {
            motion.show(frame)
            if (next.step !== previous.step) motion.settleGrid(settle)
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
    snap: scale.snap,
    overscan: timelineOverscan(scale, !!link),
    hideHeader,
    onColumnsResize: resizeColumns,
    onScroll(date, rebase) {
      if (rebase) {
        commit(scale, date, undefined, true)
      } else {
        center.set(date)
        navigation?.remember(scale, date)
        link?.scroll(host, scale, date)
      }
    },
  }), [target, scale, center, commit, link, locale, resizeColumns, hideHeader, navigation])

  const visibleYears = scale.step === 'Year' ? scale.count : 0
  const clockLabel = useMemo(hourLabels, [locale])
  const slotHeaderContent = useCallback((info: SlotHeaderInfo) => {
    if (info.isTime) return clockLabel(info)
    if (info.level && info.view.type.endsWith('Year')) return <YearRange center={center} count={visibleYears} />
    return slotLabel(info)
  }, [center, visibleYears, clockLabel])

  if (!family) return
  const mode = family + scale.step
  const move = { Hour: addHours, Day: addDays, Week: addWeeks, Month: addMonths, Year: addYears }[scale.step]
  function goTo(date: Date) {
    // Each navigation is a command, even when returning to the same task.
    commit(scale, new Date(date), undefined, true)
  }
  return {
    host, goTo, mode,
    transition: { motion },
    options: { mpTimeline: viewport, slotHeaderContent, resourceColumnsWidth: `${columns?.percent ?? defaultColumnsPercent}%` },
    heading: { center, locale, mode },
    navigate(direction: -1 | 0 | 1) {
      goTo(direction ? move(center.read(), direction) : new Date())
    },
    changeScale(view: string) {
      commit(timelineScale(presetFor(view)), new Date(center.read()))
    },
  }
}
