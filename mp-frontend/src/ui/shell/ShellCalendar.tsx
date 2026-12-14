import FullCalendar from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/react/daygrid'
import ru from '@fullcalendar/react/locales/ru'
import classicThemePlugin from '@fullcalendar/react/themes/classic'
import scrollGridPlugin from '@fullcalendar/react-scheduler/scrollgrid'
import { formatISO } from 'date-fns'
import '@fullcalendar/react/skeleton.css'
import '@fullcalendar/react/themes/classic/theme.css'
import '@fullcalendar/react/themes/classic/palette.css'
import { Hint } from '../Hint'
import { textClasses } from '../typography'
import type { ShellContext } from './ShellChrome'
import type { SearchRecord } from './search-data'

const plugins = [classicThemePlugin, dayGridPlugin, scrollGridPlugin]
const dayMinWidth = 112

export function ShellCalendar({ context, today, records, open }: {
  context: ShellContext
  today: Date
  records: readonly (SearchRecord & { date: Date })[]
  open: (record: SearchRecord) => void
}) {
  const { t, locale } = context
  const month = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' })
  // Keep the view's order within each day, including records that share a date.
  const events = records.map(({ id, title, date }, position) => ({
    id, title, start: formatISO(date, { representation: 'date' }), allDay: true, extendedProps: { position },
  }))

  return (
    <section aria-label={t('calendar')}
      className="bg-record-row text-record-ink [--fc-classic-background:var(--color-record-row)]
        [--fc-classic-border:var(--color-record-divider)] [--fc-classic-foreground:var(--color-record-ink)]
        [--fc-classic-muted-foreground:var(--color-muted)] [--fc-classic-primary:var(--color-record-selection)]
        [--fc-classic-faint:var(--color-record-header)] [--fc-classic-event-contrast:var(--color-record-ink)]
        [--fc-classic-event:color-mix(in_oklab,var(--color-record-selection)_14%,var(--color-record-row))]
        [--fc-classic-today:color-mix(in_oklab,var(--color-record-selection)_10%,transparent)]">
      <h2 className={`px-3 py-2 capitalize ${textClasses('h6')}`}>{month.format(today)}</h2>
      <FullCalendar plugins={plugins} schedulerLicenseKey="AGPL-My-Frontend-And-Backend-Are-Open-Source"
        initialView="dayGridMonth" initialDate={today} locale={locale === 'ru' ? ru : 'en'}
        headerToolbar={false} height="auto" dayMinWidth={dayMinWidth} fixedWeekCount={false} showNonCurrentDates={false}
        dayHeaderClass="bg-record-header/60 text-record-header-ink"
        events={events} eventOrder="position" eventOrderStrict eventClass="cursor-pointer hover:underline"
        eventContent={({ event }) => (
          <Hint content={event.title} onlyOverflow hoverable={false} trigger={
            <span className={`w-full truncate px-inset-sm py-1 ${textClasses('strong', 'sm')}`}>{event.title}</span>
          } />
        )}
        eventClick={({ event }) => {
          const record = records.find(row => row.id === event.id)
          if (record) open(record)
        }} />
    </section>
  )
}
