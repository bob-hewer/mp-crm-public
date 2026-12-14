import type { CalendarOptions } from '@fullcalendar/react'
import multiMonthPlugin from '@fullcalendar/react/multimonth'
import resourceTimeGridPlugin from '@fullcalendar/react-scheduler/resource-timegrid'
import resourceTimelinePlugin from '@fullcalendar/react-scheduler/resource-timeline'
import type en from '../../../resources/i18n/en/calendar.json'
import type { CalendarSetup, CalendarViewGroup } from '../shell/ShellCalendar'
import type { ShellContext } from '../shell/ShellChrome'
import type { CalendarRange } from '../shell/shell-records'
import './calendar-timeline.css'

export const studios = {
  studioA: 'blue', studioB: 'teal', hall: 'violet', voice: 'orange',
  mix: 'cyan', production: 'rose', rehearsal: 'indigo',
} as const

export type CalendarSelection = CalendarRange & {
  name: keyof typeof en
  room: keyof typeof studios
  deadline?: Date
  milestone?: boolean
}

export type CalendarPreviewProps = {
  context: Pick<ShellContext, 't' | 'locale' | 'dark'>
  today: Date
  text: (key: keyof typeof en, params?: Record<string, string>) => string
  open: (item: CalendarSelection) => void
}

type Period = 'day' | 'week' | 'month' | 'year'
type Layout = 'byHour' | 'byDay' | 'byMonth' | 'schedule'
type Choice = { label: Layout; value: string }
type Range = { label: Period; layouts: [Choice, ...Choice[]] }

function viewGroups(ranges: Range[]): CalendarSetup['groups'] {
  return view => {
    const current = ranges.find(range => range.layouts.some(choice => choice.value === view))
    if (!current) throw new Error('Unconfigured calendar view ' + view)
    const active = current.layouts.find(choice => choice.value === view)
    const groups: CalendarViewGroup[] = [{
      label: 'calendarRange',
      options: ranges.map(({ label, layouts }) => {
        // Keep Schedule across ranges and the chosen grid between Day and Week.
        // On entering another scale, default to the first supported layout.
        const sameGrid = current.layouts[0].label === layouts[0].label
        const preferred = sameGrid || active?.label === 'schedule'
          ? layouts.find(choice => choice.label === active?.label) : undefined
        return { label, value: (preferred ?? layouts[0]).value }
      }),
    }]
    if (current.layouts.length > 1) groups.push({ label: 'calendarView', options: current.layouts })
    return groups
  }
}

export const standard: CalendarSetup = {
  plugin: multiMonthPlugin,
  initialView: 'dayGridMonth',
  options: { views: { dayGridWeek: { dayMinWidth: 112 } } },
  groups: viewGroups([
    { label: 'day', layouts: [
      { label: 'byHour', value: 'timeGridDay' }, { label: 'byDay', value: 'dayGridDay' }, { label: 'schedule', value: 'listDay' },
    ] },
    { label: 'week', layouts: [
      { label: 'byHour', value: 'timeGridWeek' }, { label: 'byDay', value: 'dayGridWeek' }, { label: 'schedule', value: 'listWeek' },
    ] },
    { label: 'month', layouts: [{ label: 'byDay', value: 'dayGridMonth' }, { label: 'schedule', value: 'listMonth' }] },
    { label: 'year', layouts: [
      { label: 'byMonth', value: 'multiMonthYear' }, { label: 'byDay', value: 'dayGridYear' }, { label: 'schedule', value: 'listYear' },
    ] },
  ]),
}

type Studio = { id: string; title: string; eventColor: string }

export function studioLabel(studio: Studio, subtitle?: string) {
  return (
    <span className="calendar-resource flex min-w-0 items-center gap-2 text-sm font-medium text-record-ink">
      <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: studio.eventColor }} />
      {subtitle
        ? <span className="grid min-w-0">
            <span className="truncate">{studio.title}</span>
            <span className="truncate text-xs font-normal text-muted">{subtitle}</span>
          </span>
        : <span className="truncate">{studio.title}</span>}
    </span>
  )
}

export function resourceCalendar(resources: Studio[]): CalendarSetup {
  return {
    plugin: resourceTimeGridPlugin,
    initialView: 'resourceTimeGridDay',
    options: {
      resources, resourceOrder: 'order', dayMinWidth: 144,
      resourceDayHeaderClass: 'bg-record-header!',
      resourceDayHeaderContent: ({ resource }) => studioLabel(resource),
    },
    groups: viewGroups([
      { label: 'day', layouts: [{ label: 'byHour', value: 'resourceTimeGridDay' }, { label: 'byDay', value: 'resourceDayGridDay' }] },
      { label: 'week', layouts: [{ label: 'byHour', value: 'resourceTimeGridWeek' }, { label: 'byDay', value: 'resourceDayGridWeek' }] },
      { label: 'month', layouts: [{ label: 'byDay', value: 'resourceDayGridMonth' }] },
    ]),
  }
}

const dayLabel = { weekday: 'short', day: 'numeric' } as const
export const timeline = {
  resourceColumnsWidth: 168,
  resourceColumnHeaderClass: 'calendar-timeline-header',
  resourceColumnDividerClass: 'calendar-timeline-divider',
  resourceCellClass: 'calendar-timeline-cell',
  resourceCellContent: ({ resource }) => resource && studioLabel(resource),
  resourceLaneClass: 'calendar-timeline-lane',
  resourceLaneTopClass: 'h-1.5',
  resourceLaneBottomClass: 'h-1.5',
  slotHeaderClass: info => 'calendar-timeline-header' + (info.isToday && !info.isTime ? ' text-record-selection!' : ''),
  slotLaneClass: info => info.isToday && !info.view.type.endsWith('Day') ? 'bg-record-selection/5!' : '',
  eventMinWidth: 12,
  views: {
    resourceTimelineDay: {
      displayEventTime: true, slotMinTime: '08:00', slotMaxTime: '24:00', slotMinWidth: 32, slotDuration: '00:30',
      slotHeaderInterval: '01:00', slotHeaderFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
    },
    resourceTimelineWeek: {
      slotMinWidth: 144, slotDuration: { days: 1 }, slotHeaderFormat: dayLabel,
    },
    resourceTimelineMonth: {
      displayEventTime: false, slotMinWidth: 52, slotDuration: { days: 1 }, slotHeaderFormat: dayLabel,
    },
    resourceTimelineYear: {
      // Reserve both header rows before the scheduler measures the scrollable body.
      tableHeaderClass: 'min-h-15 bg-record-header',
      resourceLaneClass: 'calendar-timeline-lane calendar-year',
      // Month lengths vary. Group daily cells by month above three-week ticks.
      displayEventTime: false, slotMinWidth: 2, slotDuration: { days: 1 }, slotHeaderInterval: { days: 21 },
      slotLaneClass: info => info.isMajor ? 'border-record-divider!' : 'border-transparent!',
      slotHeaderFormat: [{ month: 'long' }, { day: 'numeric' }],
    },
  },
} satisfies CalendarOptions

export function timelineGroups(prefix: 'gantt' | 'resourceTimeline'): CalendarViewGroup[] {
  return [{
    label: 'calendarRange',
    options: [
      { label: 'day', value: prefix + 'Day' }, { label: 'week', value: prefix + 'Week' },
      { label: 'month', value: prefix + 'Month' }, { label: 'year', value: prefix + 'Year' },
    ],
  }]
}

export function resourceTimeline(resources: Studio[], heading: string): CalendarSetup {
  return {
    plugin: resourceTimelinePlugin,
    initialView: 'resourceTimelineDay',
    options: { ...timeline, resources, resourceOrder: 'order', resourceColumnHeaderContent: heading },
    groups: () => timelineGroups('resourceTimeline'),
  }
}
