import { ToggleGroup } from '@base-ui/react/toggle-group'
import FullCalendar, { type CalendarOptions, type CalendarRef } from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/react/daygrid'
import interactionPlugin from '@fullcalendar/react/interaction'
import listPlugin from '@fullcalendar/react/list'
import ru from '@fullcalendar/react/locales/ru'
import classicThemePlugin from '@fullcalendar/react/themes/classic'
import timeGridPlugin from '@fullcalendar/react/timegrid'
import scrollGridPlugin from '@fullcalendar/react-scheduler/scrollgrid'
import {
  IconCalendarEvent, IconCalendarMonth, IconCalendarWeek, IconChevronLeft, IconChevronRight, IconList, IconX,
} from '@tabler/icons-react'
import { addDays } from 'date-fns'
import { useMemo, useRef, useState } from 'react'
import '@fullcalendar/react/skeleton.css'
import '@fullcalendar/react/themes/classic/theme.css'
import '@fullcalendar/react/themes/classic/palette.css'
import './ShellCalendar.css'
import { ButtonControl, ToggleControl } from '../ActionControls'
import { ControlGroup } from '../ControlGroup'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import { CalendarSchedule, ScheduleEvent, scheduleHeader } from './CalendarSchedule'
import type { ShellContext } from './ShellChrome'
import type { SearchRecord } from './search-data'
import type { CalendarRange } from './shell-records'

const plugins = [classicThemePlugin, dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, scrollGridPlugin]
const modes = [
  { value: 'dayGridMonth', label: 'month', icon: IconCalendarMonth },
  { value: 'timeGridWeek', label: 'week', icon: IconCalendarWeek },
  { value: 'timeGridDay', label: 'day', icon: IconCalendarEvent },
  { value: 'listMonth', label: 'schedule', icon: IconList },
] as const
const dayMinWidth = 112
const clock = { hour: '2-digit', minute: '2-digit', hour12: false } as const

// Use FullCalendar's public class hooks so the theme is independent of its generated selectors.
const appearance = {
  expandRows: true,
  dayMaxEvents: true,
  firstDay: 1,
  views: {
    dayGridMonth: { dayMinWidth },
    timeGridWeek: { dayMinWidth },
    timeGridDay: { dayHeaderFormat: { weekday: 'long', day: 'numeric', month: 'long' } },
  },
  dayHeaderClass: info => `calendar-day-header${info.isToday ? ' text-record-selection!' : ''}`,
  dayCellClass: info => info.isToday ? 'calendar-today' : '',
  dayLaneClass: info => info.isToday ? 'calendar-today' : '',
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
  nowIndicator: true,
  allDayDividerClass: 'calendar-all-day-divider',
  displayEventEnd: true,
  eventTimeFormat: clock,
  eventInnerClass: 'calendar-event-inner',
  eventClass: ({ view, event }) => {
    const mode = view.type.startsWith('list') ? 'calendar-event--list'
      : event.allDay ? 'calendar-event--all-day' : view.type.startsWith('timeGrid') ? 'calendar-event--timed' : ''
    return `calendar-event ${mode} cursor-grab active:cursor-grabbing`
  },
  popoverCloseContent: <IconX aria-hidden className="size-5" />,
} satisfies CalendarOptions

export function ShellCalendar({ context, today, records, sourceLabel, open, onReschedule }: {
  context: ShellContext
  today: Date
  records: readonly (SearchRecord & CalendarRange)[]
  sourceLabel?: (record: SearchRecord) => string
  open: (record: SearchRecord) => void
  onReschedule: (id: string, range: CalendarRange) => void
}) {
  const { t, locale, dark } = context
  const calendar = useRef<CalendarRef>(null)
  const [mode, setMode] = useState<string>(modes[0].value)
  const [month, setMonth] = useState(today.getTime())
  const monthName = new Intl.DateTimeFormat(locale, { month: 'long' }).format(month)
  const [previous, next] = mode === 'timeGridWeek' ? [t('previousWeek'), t('nextWeek')]
    : mode === 'timeGridDay' ? [t('previousDay'), t('nextDay')] : [t('previousMonth'), t('nextMonth')]
  const controls = { ...defaultAppearance, dark, tone: 'content', size: 'sm', fontSize: 'sm' } as const
  // Keep the view's order within each day, including records that share a date.
  const events = useMemo(() => records.map((record, position) => ({
    id: record.id, title: record.title, start: record.date, end: record.end, allDay: record.allDay,
    extendedProps: { position, source: sourceLabel?.(record) },
  })), [records, sourceLabel])

  return (
    <section aria-label={t('calendar')} className="@container flex min-h-96 flex-1 flex-col text-record-ink">
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-2 py-1.5">
        <h2 className="grow text-center font-semibold capitalize" aria-live="polite">
          {monthName} {new Date(month).getFullYear()}
        </h2>
        <div className="flex items-center gap-2">
          <ButtonControl label={t('today')} appearance={controls} onClick={() => calendar.current?.getApi().today()} />
          <ControlGroup appearance={controls}>
            <Hint content={previous} hoverable={false} trigger={
              <ButtonControl label={previous} iconOnly leading={<IconChevronLeft />} appearance={controls}
                onClick={() => calendar.current?.getApi().prev()} />
            } />
            <Hint content={next} hoverable={false} trigger={
              <ButtonControl label={next} iconOnly leading={<IconChevronRight />} appearance={controls}
                onClick={() => calendar.current?.getApi().next()} />
            } />
          </ControlGroup>
        </div>
        <ToggleGroup aria-label={t('calendarView')} value={[mode]} className="flex max-w-full overflow-x-auto"
          onValueChange={([value], details) => {
            if (!value) return details.cancel()
            calendar.current?.getApi().changeView(value)
          }}>
          <ControlGroup appearance={controls}>
            {modes.map(({ value, label, icon: Icon }) => (
              <Hint key={value} content={t(label)} onlyOverflow hoverable={false} trigger={
                <ToggleControl value={value} label={t(label)} appearance={controls} activeTone="accent" activeVariant="soft"
                  className="@max-[17rem]:w-control-sm" render={props => (
                    <button {...props}>
                      <Icon aria-hidden className="hidden size-icon-sm @max-[17rem]:block" />
                      <span className="truncate @max-[17rem]:sr-only">{props.children}</span>
                    </button>
                  )} />
              } />
            ))}
          </ControlGroup>
        </ToggleGroup>
      </div>
      <div className="crm-calendar min-h-0 flex-1 overflow-hidden rounded-md border border-record-divider bg-record-row">
        <CalendarSchedule>
          <FullCalendar ref={calendar} plugins={plugins} schedulerLicenseKey="AGPL-My-Frontend-And-Backend-Are-Open-Source"
            {...appearance} initialView={modes[0].value} initialDate={today} locale={locale === 'ru' ? ru : 'en'}
            headerToolbar={false} height="100%" noEventsContent={t('noEvents')} allDayText={t('allDay')}
            datesSet={({ view }) => {
              setMode(view.type)
              // Thursday belongs to the majority month of a Monday-based week.
              setMonth((view.type === 'timeGridWeek' ? addDays(view.currentStart, 3) : view.currentStart).getTime())
            }}
            events={events} eventOrder="position" eventOrderStrict listDayHeaderContent={scheduleHeader}
            editable eventResizableFromStart forceEventDuration allDayMaintainDuration dragRevertDuration={0}
            eventChange={({ event, revert }) => {
              if (!event.start || !event.end || event.end <= event.start) return revert()
              onReschedule(event.id, { date: event.start, end: event.end, allDay: event.allDay })
            }}
            eventContent={({ event, timeText, view }) => {
              const source = event.extendedProps.source
              const content = (
                <Hint content={source ? event.title + ' · ' + source : event.title} onlyOverflow hoverable={false} trigger={
                  <span className="calendar-event-content block min-w-0 overflow-hidden text-xs leading-4">
                    <span className="calendar-event-title block truncate">{event.title}</span>
                    {source && <span className="block truncate opacity-80">{source}</span>}
                    {timeText && !event.allDay && <span className="block text-[10px]/3.5 text-muted">{timeText}</span>}
                  </span>
                } />
              )
              return view.type === 'listMonth' ? <ScheduleEvent event={event}>{content}</ScheduleEvent> : content
            }}
            eventClick={({ event }) => {
              const record = records.find(row => row.id === event.id)
              if (record) open(record)
            }} />
        </CalendarSchedule>
      </div>
    </section>
  )
}
