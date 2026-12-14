import type { CalendarOptions } from '@fullcalendar/react'
import multiMonthPlugin from '@fullcalendar/react/multimonth'
import resourceTimeGridPlugin from '@fullcalendar/react-scheduler/resource-timegrid'
import { assignmentOptions, canPlaceDuring, ganttPlugin, timelineSteps, type ResourceDragConfig, type WorkingHours } from '@mp-crm/fullcalendar-gantt'
import { addDays, addMonths, addWeeks, addYears, startOfDay, startOfISOWeek, startOfMonth, startOfYear } from 'date-fns'
import type en from '../../../resources/i18n/en/calendar.json'
import type fields from '../../../resources/i18n/en/fields.json'
import { color, type Tone } from '../order-theme'
import type { CalendarSetup, CalendarViewGroup } from '../shell/ShellCalendar'
import type { ShellContext } from '../shell/ShellChrome'
import type { CalendarRange } from '../shell/shell-records'
import './calendar-timeline.css'

export const studios = {
  studioA: 'blue', studioB: 'teal', hall: 'violet', voice: 'orange',
  mix: 'cyan', production: 'rose', rehearsal: 'indigo',
} as const

const boards = {
  recording: 'indigo', postproduction: 'teal', release: 'violet', broadcasts: 'orange',
} as const

export type TaskAppearance = { board: keyof typeof boards; palette?: Tone['palette'] }

export function taskColor({ board, palette }: TaskAppearance) {
  return color({ palette: palette ?? boards[board], shade: '500' })
}

// Sample shifts follow the recording date, including weekend Storybook runs.
export function sampleWorkdays(today: Date, daysBefore: number, count = 5) {
  return Array.from({ length: count }, (_, i) => (today.getDay() + i + 7 - daysBefore) % 7)
}

export function workShift(daysOfWeek: number[], start: number, end: number): WorkingHours {
  return { shifts: [{ daysOfWeek, startMinute: start * 60, endMinute: end * 60 }] }
}

export type CalendarSelection = CalendarRange & {
  name: keyof typeof en
  deadline?: Date
  milestone?: boolean
} & ({ room: keyof typeof studios } | { assignee: keyof typeof fields })

export type CalendarPreviewProps = {
  context: Pick<ShellContext, 't' | 'locale' | 'dark'>
  today: Date
  text: (key: keyof typeof en | keyof typeof fields, params?: Record<string, string>) => string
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

type Studio = { id: string; title: string; eventColor: string; hours: WorkingHours }

function studioLabel(studio: Pick<Studio, 'eventColor' | 'title'>) {
  return (
    <span className="calendar-resource flex min-w-0 items-center gap-2 text-sm font-medium text-record-ink">
      <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: studio.eventColor }} />
      <span className="truncate">{studio.title}</span>
    </span>
  )
}

export function resourceCalendar(resources: Studio[]): CalendarSetup {
  return {
    plugin: resourceTimeGridPlugin,
    initialView: 'resourceTimeGridDay',
    options: {
      resources, resourceOrder: 'order', dayMinWidth: 144,
      eventAllow: ({ start, end, resource }) =>
        canPlaceDuring(start, end, resources.find(room => room.id === resource?.id)?.hours),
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

type TimelineFamily = 'gantt' | 'mpTimeline'
type Step = typeof timelineSteps[number]

// Calendar-aligned buffers stay below Scheduler's 1000-slot limit, including DST.
// The viewport can move beyond either end by replacing the buffer around its center.
function windowAround(start: (date: Date) => Date, shift: (date: Date, count: number) => Date, radius: number) {
  return (date: Date) => {
    const origin = start(date)
    return { start: shift(origin, -radius), end: shift(origin, radius + 1) }
  }
}

const scales = {
  Hour: {
    visibleRange: windowAround(startOfDay, addDays, 10),
    slotDuration: { hours: 1 }, snapDuration: { minutes: 30 }, slotMinWidth: 64,
    slotHeaderFormat: [
      { weekday: 'long', day: 'numeric', month: 'long' },
      { hour: '2-digit', minute: '2-digit', hour12: false },
    ],
  },
  Day: {
    visibleRange: windowAround(startOfDay, addDays, 64),
    slotDuration: { days: 1 }, slotMinWidth: 92,
    slotHeaderFormat: [{ month: 'long', year: 'numeric' }, { weekday: 'short', day: 'numeric' }],
  },
  Week: {
    visibleRange: windowAround(startOfISOWeek, addWeeks, 52),
    slotDuration: { weeks: 1 }, slotMinWidth: 112,
    slotHeaderFormat: [{ year: 'numeric' }, { day: 'numeric', month: 'short' }],
  },
  Month: {
    visibleRange: windowAround(startOfMonth, addMonths, 60),
    slotDuration: { months: 1 }, slotMinWidth: 112,
    slotHeaderFormat: [{ year: 'numeric' }, { month: 'short' }],
  },
  Year: {
    visibleRange: windowAround(startOfYear, addYears, 24),
    slotDuration: { years: 1 }, slotMinWidth: 128,
    // Group the buffered years in a single sticky cell. Its visible range
    // comes from the live viewport, independently of the much wider buffer.
    slotHeaderFormat: [() => '', { year: 'numeric' }],
  },
} satisfies Record<Step, NonNullable<CalendarOptions['views']>[string]>

export const resizeGrip = 'calendar-timeline-grip absolute inset-y-0 w-1.25! max-w-1/4 motion-safe:transition-colors'

export function timelineOptions(prefix: TimelineFamily, reserved?: ReadonlySet<string>): CalendarOptions {
  return {
    editable: false, virtualization: true, scrollTimeReset: false, nowIndicatorSnap: false,
    tableHeaderClass: 'min-h-15 bg-record-header',
    tableBodyClass: 'calendar-timeline-body',
    resourceColumnsWidth: 168,
    resourceColumnHeaderClass: 'calendar-timeline-header',
    resourceColumnDividerClass: 'calendar-timeline-divider',
    resourceCellClass: 'calendar-timeline-cell',
    resourceCellContent: ({ resource }) => resource && studioLabel(resource),
    resourceLaneClass: 'calendar-timeline-lane [&_.calendar-event]:mx-0! [&_.calendar-event]:my-[calc(var(--spacing)/8)]! [&_.calendar-event]:touch-none',
    // The classic theme contributes a larger bottom spacer. Keep both
    // sides equal. The empty spacers only set height, so a fixed width keeps
    // Scheduler's ResizeObserver out of horizontal zoom frames.
    resourceLaneTopClass: 'h-1.75! w-px!',
    resourceLaneBottomClass: 'h-1.75! w-px!',
    nonBusinessHoursClass: 'calendar-off-hours',
    slotHeaderAlign: 'center',
    slotHeaderInnerClass: 'calendar-timeline-label mx-0! px-0! text-xs! leading-5! text-center',
    slotHeaderClass: info => '@container/slot calendar-timeline-header'
      + (info.isTime ? ' overflow-visible!' : info.isToday ? ' text-record-selection!' : ''),
    slotLaneClass: info => 'calendar-timeline-slot' + (info.isToday && !info.view.type.endsWith('Hour') ? ' bg-record-selection/5!' : ''),
    // Use the time projection even below one CSS pixel on coarse scales.
    eventMinWidth: 0,
    rowEventBeforeClass: info => !reserved?.has(info.event.id) && info.isStart
      ? resizeGrip + ' calendar-grip-start start-0! cursor-ew-resize' : '',
    rowEventAfterClass: info => !reserved?.has(info.event.id) && info.isEnd
      ? resizeGrip + ' end-0! cursor-ew-resize' : '',
    views: Object.fromEntries(timelineSteps.map(step => [prefix + step, {
      ...scales[step], slotHeaderInterval: scales[step].slotDuration,
      displayEventTime: prefix === 'mpTimeline' && step === 'Hour',
    }])),
  }
}

// Linked panes share a time origin in pixels. Give both the same frozen
// width and keep the independent Scheduler divider out of the hit area.
export function taskTimelineOptions(linked: boolean, reserved?: ReadonlySet<string>): CalendarOptions {
  return {
    ...timelineOptions('gantt', reserved),
    resourceColumnsWidth: '38%',
    ...(linked && { resourceColumnDividerClass: 'calendar-timeline-divider pointer-events-none' }),
    resourceOrder: 'order',
    eventResourceEditable: false,
    eventInnerClass: 'calendar-event-inner calendar-gantt-bar',
    expandRows: false,
    displayEventTime: false,
  }
}

// The controls name the visible range. The view id still describes a single grid cell.
const rangeLabels = { Hour: 'day', Day: 'week', Week: 'month', Month: 'year', Year: 'fiveYears' } as const

export function timelineGroups(prefix: TimelineFamily): CalendarViewGroup[] {
  return [{
    label: 'calendarRange',
    options: timelineSteps.map(step => ({ label: rangeLabels[step], value: prefix + step })),
  }]
}

// Scheduler draws the inverse of each weekly shift across the whole lane.
// Keep stable arrays during zoom. At day resolution a partial shift makes
// the day open. A repeating week with any shifts has no full weeks off.
export function timelineResources<T extends { hours?: WorkingHours }>(resources: T[]) {
  const hourly = resources.map(resource => ({
    ...resource,
    businessHours: resource.hours?.shifts.map(({ daysOfWeek, startMinute, endMinute }) => ({
      daysOfWeek, startTime: { minutes: startMinute }, endTime: { minutes: endMinute },
    })),
  }))
  const daily = resources.map(resource => {
    const daysOfWeek = [...new Set(resource.hours?.shifts.flatMap(shift => shift.daysOfWeek))]
    const businessHours = daysOfWeek.length && daysOfWeek.length < 7
      ? { daysOfWeek, startTime: '00:00', endTime: '24:00' } : undefined
    return { ...resource, businessHours }
  })
  return (view: string) => view.endsWith('Hour') ? hourly : view.endsWith('Day') ? daily : resources
}

export function resourceTimeline(resources: Studio[], heading: string, drag: ResourceDragConfig): CalendarSetup {
  return {
    plugin: ganttPlugin,
    initialView: 'mpTimelineHour',
    timeline: 'mpTimeline',
    resourcesForView: timelineResources(resources),
    options: {
      ...timelineOptions('mpTimeline'), ...assignmentOptions(drag),
      eventDidMount: ({ el, event }) => { el.dataset.taskId = event.id },
      resourceOrder: 'order', resourceColumnHeaderContent: heading,
    },
    groups: () => timelineGroups('mpTimeline'),
  }
}
