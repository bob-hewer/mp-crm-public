import { ToggleGroup } from '@base-ui/react/toggle-group'
import FullCalendar, { type CalendarOptions, type CalendarRef, type PluginInput } from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/react/daygrid'
import interactionPlugin from '@fullcalendar/react/interaction'
import listPlugin from '@fullcalendar/react/list'
import ru from '@fullcalendar/react/locales/ru'
import classicThemePlugin from '@fullcalendar/react/themes/classic'
import timeGridPlugin from '@fullcalendar/react/timegrid'
import scrollGridPlugin from '@fullcalendar/react-scheduler/scrollgrid'
import {
  IconCalendar, IconCalendarEvent, IconCalendarMonth, IconCalendarStats, IconCalendarWeek, IconChevronLeft, IconChevronRight,
  IconClock, IconLayoutGrid, IconList, IconX,
} from '@tabler/icons-react'
import { addDays } from 'date-fns'
import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import '@fullcalendar/react/skeleton.css'
import '@fullcalendar/react/themes/classic/theme.css'
import '@fullcalendar/react/themes/classic/palette.css'
import './ShellCalendar.css'
import { ButtonControl, ToggleControl } from '../ActionControls'
import { ControlGroup } from '../ControlGroup'
import { Hint } from '../Hint'
import { TimelineMotion, TimelineTitle, useTimelineViewport, type createTimelineLink } from '../calendar/useTimelineViewport'
import { calendarSourcePlugins } from '../calendar/calendar-source-plugins'
import { defaultAppearance } from '../control-appearance'
import { CalendarSchedule, ScheduleEvent, scheduleHeader } from './CalendarSchedule'
import type { ShellContext } from './ShellChrome'
import type { CalendarRange } from './shell-records'

const plugins = [classicThemePlugin, dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, scrollGridPlugin, ...calendarSourcePlugins]
const icons = {
  day: IconCalendarEvent, week: IconCalendarWeek, month: IconCalendarMonth, year: IconCalendar, fiveYears: IconCalendarStats,
  schedule: IconList, byMonth: IconCalendarMonth, byDay: IconLayoutGrid, byHour: IconClock,
}

export type CalendarViewGroup = {
  label: 'calendarView' | 'calendarRange'
  options: { value: string; label: keyof typeof icons }[]
}

export type CalendarSetup = {
  timeline?: 'gantt' | 'mpTimeline'
  allDayHeight?: number
  toolbar?: ReactNode
  heading?: ReactNode
  timelineLink?: ReturnType<typeof createTimelineLink>
  resourcesForView?: (mode: string) => CalendarOptions['resources']
  hideTimelineHeader?: boolean
  rowDates?: ReadonlyMap<string, Date>
  initialView: string
  plugin: PluginInput
  options: CalendarOptions
  groups: (view: string) => CalendarViewGroup[]
}

const workspaceViews: CalendarViewGroup[] = [{
  label: 'calendarView',
  options: [
    { value: 'dayGridMonth', label: 'month' },
    { value: 'timeGridWeek', label: 'week' },
    { value: 'timeGridDay', label: 'day' },
    { value: 'listMonth', label: 'schedule' },
  ],
}]

const dayMinWidth = 112
const clock = { hour: '2-digit', minute: '2-digit', hour12: false } as const

// Horizontal timelines set their own scale. These measurements only fit vertical hours.
export const timeSlots = {
  slotHeaderFormat: clock,
  slotHeaderInterval: '01:00:00',
  slotHeaderAlign: 'start',
  slotHeaderContent: info => info.isFirst ? '' : info.text,
  slotHeaderClass: 'calendar-hour-label',
  slotHeaderInnerClass: 'inline-block h-0 -translate-y-2 px-2 tabular-nums leading-3',
  slotLaneClass: info => info.isMinor ? 'border-transparent!' : 'calendar-hour-lane',
  slotMinTime: '08:00:00',
  // FullCalendar centres a drag on the grabbed slot. Use the same interval
  // for hit testing and snapping so a grab near an hour boundary never jumps.
  slotDuration: '00:05:00',
  slotMinHeight: 2,
} satisfies CalendarOptions

// Use FullCalendar's public class hooks so the theme is independent of its generated selectors.
const appearance = {
  expandRows: true,
  dayMaxEvents: true,
  firstDay: 1,
  views: {
    timeGrid: timeSlots,
    dayGridMonth: { dayMinWidth },
    timeGridWeek: { dayMinWidth },
    timeGridDay: { dayHeaderFormat: { weekday: 'long', day: 'numeric', month: 'long' } },
  },
  dayHeaderClass: info => `calendar-day-header${info.isToday ? ' text-record-selection!' : ''}`,
  dayCellClass: info => info.isToday ? 'calendar-today' : '',
  dayLaneClass: info => info.isToday ? 'calendar-today' : '',
  // Classic reserves 2.5% at the end of regular time columns. Match the fixed inset on both sides.
  dayLaneInnerClass: info => info.isStack || info.isNarrow ? '' : 'mx-0.5!',
  nowIndicator: true,
  allDayDividerClass: 'calendar-all-day-divider',
  allDayHeaderDidMount: ({ el }) => el.closest('[role="row"]')?.classList.add('calendar-all-day-row'),
  displayEventEnd: true,
  eventTimeFormat: clock,
  eventInnerClass: 'calendar-event-inner',
  listDayBodyClass: 'gap-y-px',
  eventClass: ({ view, event }) => {
    const mode = view.type.startsWith('list') ? 'calendar-event--list'
      : event.allDay ? 'calendar-event--all-day'
        : view.type.toLowerCase().includes('timegrid') ? 'calendar-event--timed' : ''
    return `calendar-event ${mode} cursor-default!`
  },
  popoverCloseContent: <IconX aria-hidden className="size-5" />,
} satisfies CalendarOptions

type CalendarEntry = CalendarRange & {
  id: string; title: string; resourceId?: string; resourceIds?: string[]; color?: string
  editable?: boolean; durationEditable?: boolean
}

// FullCalendar refreshes render hooks on scale changes. Keep overflow tooltips
// mounted when the event itself and its displayed time did not change.
const EventLabel = memo(function EventLabel({ title, source, time }: {
  title: string; source?: string; time: string
}) {
  return (
    <Hint content={source ? title + ' · ' + source : title} onlyOverflow hoverable={false} trigger={
      <span className="calendar-event-content block min-w-0 overflow-hidden text-xs leading-4">
        <span className="calendar-event-title block truncate">{title}</span>
        {source && <span className="block truncate opacity-80">{source}</span>}
        {time && <span className="block text-[10px]/3.5 text-muted">{time}</span>}
      </span>
    } />
  )
})

function taskRow(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest('.calendar-event, .calendar-stage-expander, .mp-gantt')) return
  return target.closest<HTMLElement>('[data-resource-id]')?.dataset.resourceId
}

export function ShellCalendar<T extends CalendarEntry>({ context, today, records, sourceLabel, open, onReschedule, setup }: {
  context: Pick<ShellContext, 't' | 'locale' | 'dark'>
  today: Date
  records: readonly T[]
  sourceLabel?: (record: T) => string
  open: (record: T) => void
  onReschedule?: (id: string, range: CalendarRange, resourceId?: string, revert?: () => void) => void
  setup?: CalendarSetup
}) {
  const { t, locale, dark } = context
  const calendar = useRef<CalendarRef>(null)
  const pressedRow = useRef<{ id: string; x: number; y: number } | null>(null)
  const initialView = setup?.initialView ?? workspaceViews[0].options[0].value
  const activePlugins = useMemo(() => setup ? [...plugins, setup.plugin] : plugins, [setup?.plugin])
  const [calendarMode, setMode] = useState(initialView)
  const timeline = useTimelineViewport(calendar, today, locale, initialView, setup?.timeline, setup?.timelineLink, setup?.hideTimelineHeader)
  const mode = timeline?.mode ?? calendarMode
  const resources = setup?.resourcesForView?.(mode) ?? setup?.options.resources
  const CalendarSurface = timeline ? TimelineMotion : CalendarSchedule
  const [title, setTitle] = useState('')
  const [anchor, setAnchor] = useState(today.getTime())
  const grid = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)
  const requested = setup?.allDayHeight
  useLayoutEffect(() => {
    const node = grid.current
    if (!node || requested === undefined) return
    const measure = () => setAvailable(node.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [requested])
  // Limit only the rendered band. The user's pixel preference survives a
  // temporary reduction of the viewport, including an open side panel.
  const allDayHeight = requested && Math.max(24, Math.min(requested, Math.floor(available / 4)))
  const views = useMemo(() => {
    const current = { ...appearance.views, ...setup?.options.views }
    if (!allDayHeight) return current
    // FullCalendar's automatic event limit takes precedence over a row count.
    return { ...current, timeGrid: { ...current.timeGrid, dayMaxEvents: false,
      dayMaxEventRows: Math.max(1, Math.floor(allDayHeight / 22)) } }
  }, [setup?.options.views, allDayHeight])
  const groups = setup?.groups(mode) ?? workspaceViews
  const [previous, next] = mode.endsWith('Hour') ? [t('previousHour'), t('nextHour')]
    : mode.endsWith('Week') ? [t('previousWeek'), t('nextWeek')]
    : mode.endsWith('Day') ? [t('previousDay'), t('nextDay')]
    : mode.endsWith('Year') ? [t('previousYear'), t('nextYear')] : [t('previousMonth'), t('nextMonth')]
  const controls = { ...defaultAppearance, dark, tone: 'content', size: 'sm', fontSize: 'sm' } as const
  // Keep the view's order within each day, including records that share a date.
  const events = useMemo(() => records.map((record, position) => ({
    id: record.id, title: record.title, start: record.date, end: record.end, allDay: record.allDay,
    ...(record.resourceIds ? { resourceIds: record.resourceIds } : record.resourceId && { resourceId: record.resourceId }),
    ...(record.color && { color: record.color }),
    ...(record.editable !== undefined && { editable: record.editable }),
    ...(record.durationEditable !== undefined && { durationEditable: record.durationEditable }),
    extendedProps: { position, source: sourceLabel?.(record) },
  })), [records, sourceLabel])

  return (
    <section aria-label={t('calendar')} className={`@container flex flex-1 flex-col text-record-ink ${setup?.timelineLink ? 'min-h-0' : 'min-h-96'}`}>
      <div className="flex shrink-0 items-center">
        {setup?.heading}
        <div hidden={setup?.hideTimelineHeader} className="flex min-w-0 flex-1 flex-wrap items-center justify-center gap-2 px-2 py-1.5">
          <h2 className="grow text-center font-semibold first-letter:uppercase" aria-live="polite">
            {timeline ? <TimelineTitle {...timeline.heading} /> : title}
          </h2>
          <div className="flex items-center gap-2">
            <ButtonControl label={t('today')} appearance={controls} onClick={() => timeline ? timeline.navigate(0) : calendar.current?.getApi().today()} />
            <ControlGroup appearance={controls}>
              <Hint content={previous} hoverable={false} trigger={
                <ButtonControl label={previous} iconOnly leading={<IconChevronLeft />} appearance={controls}
                  onClick={() => timeline ? timeline.navigate(-1) : calendar.current?.getApi().prev()} />
              } />
              <Hint content={next} hoverable={false} trigger={
                <ButtonControl label={next} iconOnly leading={<IconChevronRight />} appearance={controls}
                  onClick={() => timeline ? timeline.navigate(1) : calendar.current?.getApi().next()} />
              } />
            </ControlGroup>
          </div>
          {setup?.toolbar}
          {groups.map(({ label, options }) => (
            <ToggleGroup key={label} aria-label={t(label)} value={[mode]} className="flex max-w-full overflow-x-auto"
              onValueChange={([value], details) => {
                if (!value) {
                  timeline?.changeScale(mode)
                  return details.cancel()
                }
                if (timeline) timeline.changeScale(value)
                else calendar.current?.getApi().changeView(value)
              }}>
              <ControlGroup appearance={controls}>
                {options.map(({ value, label }) => {
                  const Icon = icons[label]
                  return (
                    <Hint key={label} content={t(label)} onlyOverflow hoverable={false} trigger={
                      <ToggleControl value={value} label={t(label)} appearance={controls} activeTone="accent" activeVariant="soft"
                        className="@max-[17rem]:w-control-sm" render={props => (
                          <button {...props}>
                            <Icon aria-hidden className="hidden size-icon-sm @max-[17rem]:block" />
                            <span className="truncate @max-[17rem]:sr-only">{props.children}</span>
                          </button>
                        )} />
                    } />
                  )
                })}
              </ControlGroup>
            </ToggleGroup>
          ))}
        </div>
      </div>
      <div ref={timeline?.host ?? grid} className="crm-calendar min-h-0 flex-1 overflow-hidden rounded-md border border-record-divider bg-record-row"
        data-manual-all-day={allDayHeight ? true : undefined}
        style={allDayHeight ? { '--calendar-all-day-height': allDayHeight + 'px' } as CSSProperties : undefined}
        onPointerDownCapture={setup?.rowDates ? event => {
          const id = taskRow(event.target)
          pressedRow.current = id ? { id, x: event.clientX, y: event.clientY } : null
        } : undefined}
        onClick={setup?.rowDates && timeline ? event => {
          const id = taskRow(event.target)
          const pressed = pressedRow.current
          pressedRow.current = null
          // The browser can target the lane when a drag ends over Scheduler's
          // event mirror. Navigating then interrupts the eventChange callback.
          if (event.detail && (!pressed || pressed.id !== id ||
            Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 4)) return
          const date = id && setup.rowDates?.get(id)
          if (date) timeline.goTo(date)
        } : undefined}>
        <CalendarSurface {...timeline?.transition}>
          {/* Changing locale in place refreshes FullCalendar's NowTimer during React render.
              Recreate that timer with the same view and date. Bookings live outside the grid. */}
          <FullCalendar key={locale} ref={calendar} plugins={activePlugins} schedulerLicenseKey="AGPL-My-Frontend-And-Backend-Are-Open-Source"
            {...appearance} {...setup?.options} views={views} {...(resources && { resources })}
            // The linked scrollers need a measurable header width even when the upper pane owns the scale.
            {...(setup?.hideTimelineHeader && { tableHeaderClass: 'invisible h-0 overflow-hidden' })}
            {...timeline?.options} initialView={mode} initialDate={timeline?.options.mpTimeline.center ?? anchor} locale={locale === 'ru' ? ru : 'en'}
            headerToolbar={false} height="100%" eventsHint={t('events')} noEventsContent={t('noEvents')} allDayText={t('allDay')}
            datesSet={info => {
              setup?.options.datesSet?.(info)
              const { view } = info
              if (setup?.timeline) return
              setMode(view.type)
              setAnchor(view.calendar.getDate().getTime())
              if (setup) {
                const zone = setup.options.timeZone
                const week = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric',
                  timeZone: zone === 'local' ? undefined : zone })
                setTitle(view.type.endsWith('Week')
                  ? week.formatRange(view.currentStart, new Date(+view.currentEnd - 1)) : view.title)
                return
              }
              // Thursday belongs to the majority month of a Monday-based week.
              const date = view.type === 'timeGridWeek' ? addDays(view.currentStart, 3) : view.currentStart
              setTitle(new Intl.DateTimeFormat(locale, { month: 'long' }).format(date) + ' ' + date.getFullYear())
            }}
            events={events} eventOrder={setup?.options.eventOrder ?? 'position'}
            eventOrderStrict={setup?.options.eventOrderStrict ?? true} listDayHeaderContent={scheduleHeader}
            editable={setup?.options.editable ?? true} eventResizableFromStart forceEventDuration allDayMaintainDuration dragRevertDuration={0}
            eventChange={({ event, revert }) => {
              if (!event.start || !event.end || event.end <= event.start) return revert()
              const resource = resources ? event.getResources()[0] : undefined
              onReschedule?.(event.id, { date: event.start, end: event.end, allDay: event.allDay }, resource?.id, revert)
            }}
            eventContent={({ event, timeText, view }) => {
              const source = event.extendedProps.source
              const content = <EventLabel title={event.title} source={source} time={event.allDay ? '' : timeText} />
              return view.type.startsWith('list') ? <ScheduleEvent event={event}>{content}</ScheduleEvent> : content
            }}
            eventClick={({ event }) => {
              const record = records.find(row => row.id === event.id)
              if (record) open(record)
            }} />
        </CalendarSurface>
      </div>
    </section>
  )
}
