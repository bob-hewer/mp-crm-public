import FullCalendar, { type CalendarOptions, type CalendarRef } from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/react/daygrid'
import ru from '@fullcalendar/react/locales/ru'
import classicThemePlugin from '@fullcalendar/react/themes/classic'
import scrollGridPlugin from '@fullcalendar/react-scheduler/scrollgrid'
import { IconChevronLeft, IconChevronRight, IconX } from '@tabler/icons-react'
import { formatISO } from 'date-fns'
import { useMemo, useRef, useState } from 'react'
import '@fullcalendar/react/skeleton.css'
import '@fullcalendar/react/themes/classic/theme.css'
import '@fullcalendar/react/themes/classic/palette.css'
import './ShellCalendar.css'
import { ButtonControl } from '../ActionControls'
import { ControlGroup } from '../ControlGroup'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import type { ShellContext } from './ShellChrome'
import type { SearchRecord } from './search-data'

const plugins = [classicThemePlugin, dayGridPlugin, scrollGridPlugin]
const dayMinWidth = 112
const clock = { hour: '2-digit', minute: '2-digit', hour12: false } as const

// Use FullCalendar's public class hooks so the theme is independent of its generated selectors.
const appearance = {
  expandRows: true,
  dayMaxEvents: true,
  firstDay: 1,
  dayHeaderClass: info => `calendar-day-header${info.isToday ? ' text-record-selection!' : ''}`,
  dayCellClass: info => info.isToday ? 'calendar-today' : '',
  dayLaneClass: info => info.isToday ? 'calendar-today' : '',
  slotHeaderFormat: clock,
  slotHeaderInterval: '01:00:00',
  slotHeaderAlign: 'start',
  slotHeaderContent: info => info.isFirst ? '' : info.text,
  slotHeaderClass: 'calendar-hour-label',
  slotHeaderInnerClass: 'inline-block -translate-y-[calc(50%+3px)] px-2 tabular-nums leading-3',
  slotLaneClass: 'calendar-hour-lane',
  allDayDividerClass: 'calendar-all-day-divider',
  displayEventEnd: true,
  eventTimeFormat: clock,
  eventInnerClass: 'calendar-event-inner',
  eventClass: ({ view, event }) => {
    const mode = view.type.startsWith('list') ? 'calendar-event--list'
      : event.allDay ? 'calendar-event--all-day' : view.type.startsWith('timeGrid') ? 'calendar-event--timed' : ''
    return `calendar-event ${mode} cursor-pointer`
  },
  popoverCloseContent: <IconX aria-hidden className="size-5" />,
} satisfies CalendarOptions

export function ShellCalendar({ context, today, records, sourceLabel, open }: {
  context: ShellContext
  today: Date
  records: readonly (SearchRecord & { date: Date })[]
  sourceLabel?: (record: SearchRecord) => string
  open: (record: SearchRecord) => void
}) {
  const { t, locale, dark } = context
  const calendar = useRef<CalendarRef>(null)
  const [month, setMonth] = useState(today.getTime())
  const [todayVisible, setTodayVisible] = useState(true)
  const monthName = new Intl.DateTimeFormat(locale, { month: 'long' }).format(month)
  const controls = { ...defaultAppearance, dark, tone: 'content', size: 'sm', fontSize: 'sm' } as const
  // Keep the view's order within each day, including records that share a date.
  const events = useMemo(() => records.map((record, position) => ({
    id: record.id, title: record.title, start: formatISO(record.date, { representation: 'date' }), allDay: true,
    extendedProps: { position, source: sourceLabel?.(record) },
  })), [records, sourceLabel])

  return (
    <section aria-label={t('calendar')} className="@container flex min-h-96 flex-1 flex-col text-record-ink">
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-2 py-1.5">
        <h2 className="grow text-center font-semibold capitalize" aria-live="polite">
          {monthName} {new Date(month).getFullYear()}
        </h2>
        <div className="flex items-center gap-2">
          <ButtonControl label={t('today')} appearance={todayVisible ? { ...controls, tone: 'accent' } : controls}
            onClick={() => calendar.current?.getApi().today()} />
          <ControlGroup appearance={controls}>
            <Hint content={t('previousMonth')} hoverable={false} trigger={
              <ButtonControl label={t('previousMonth')} iconOnly leading={<IconChevronLeft />} appearance={controls}
                onClick={() => calendar.current?.getApi().prev()} />
            } />
            <span className="inline-flex min-w-32 items-center justify-center bg-record-row px-2 text-sm @max-sm:min-w-16">{t('month')}</span>
            <Hint content={t('nextMonth')} hoverable={false} trigger={
              <ButtonControl label={t('nextMonth')} iconOnly leading={<IconChevronRight />} appearance={controls}
                onClick={() => calendar.current?.getApi().next()} />
            } />
          </ControlGroup>
        </div>
      </div>
      <div className="crm-calendar min-h-0 flex-1 overflow-hidden rounded-md border border-record-divider bg-record-row">
        <FullCalendar ref={calendar} plugins={plugins} schedulerLicenseKey="AGPL-My-Frontend-And-Backend-Are-Open-Source"
          {...appearance} initialView="dayGridMonth" initialDate={today} locale={locale === 'ru' ? ru : 'en'}
          headerToolbar={false} height="100%" dayMinWidth={dayMinWidth}
          datesSet={({ view, start, end }) => {
            setMonth(view.currentStart.getTime())
            setTodayVisible(start <= today && today < end)
          }}
          events={events} eventOrder="position" eventOrderStrict
          eventContent={({ event, timeText }) => {
            const source = event.extendedProps.source
            return (
              <Hint content={source ? event.title + ' · ' + source : event.title} onlyOverflow hoverable={false} trigger={
                <span className="calendar-event-content block min-w-0 overflow-hidden text-xs leading-4">
                  <span className="calendar-event-title block truncate">{event.title}</span>
                  {source && <span className="block truncate opacity-80">{source}</span>}
                  {timeText && !event.allDay && <span className="block text-[10px]/3.5 text-muted">{timeText}</span>}
                </span>
              } />
            )
          }}
          eventClick={({ event }) => {
            const record = records.find(row => row.id === event.id)
            if (record) open(record)
          }} />
      </div>
    </section>
  )
}
