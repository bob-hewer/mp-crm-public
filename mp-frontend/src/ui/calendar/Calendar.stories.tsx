import { setupI18n } from '@lingui/core'
import { compileMessage } from '@lingui/message-utils/compileMessage'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  createCapacitySchedule, type GanttTask, type ResourceDragConfig, type TaskEdit, type TimeAxis,
} from '@mp-crm/fullcalendar-gantt'
import { IconX } from '@tabler/icons-react'
import { addDays, addMinutes, addMonths, differenceInCalendarDays, setHours, startOfDay, startOfMonth } from 'date-fns'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import en from '../../../resources/i18n/en/calendar.json'
import fieldsEn from '../../../resources/i18n/en/fields.json'
import ru from '../../../resources/i18n/ru/calendar.json'
import fieldsRu from '../../../resources/i18n/ru/fields.json'
import { ButtonControl } from '../ActionControls'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { Modal } from '../Modal'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { color } from '../order-theme'
import { usePreviewTheme } from '../preview-theme'
import { RecordDetails } from '../records/RecordCard'
import { ShellCalendar } from '../shell/ShellCalendar'
import { useShellLabels } from '../shell/shell-labels'
import type { CalendarRange } from '../shell/shell-records'
import { administrator, previewUsers, type PreviewUser } from '../shell/shell-views'
import { ResourceTimeline } from './AssignmentTimeline'
import { GanttPreview } from './GanttPreview'
import { defaultColumnsPercent, TimelineColumns } from './useTimelineViewport'
import {
  resourceCalendar, sampleWorkdays, standard, studios, taskColor, workShift,
  type CalendarPreviewProps, type CalendarSelection, type TaskAppearance,
} from './calendar-layouts'

// Task owners are the same musicians as in the relation picker preview.
const messages = {
  en: { ...fieldsEn, ...en },
  ru: { ...fieldsRu satisfies typeof fieldsEn, ...ru satisfies typeof en },
}

type Kind = 'standard' | 'resources' | 'timeline' | 'gantt' | 'planning'
type Studio = keyof typeof studios
const studioIds = Object.keys(studios) as Studio[]
type Booking = CalendarRange & { name: keyof typeof en; room: Studio }

function bookingStyle(name: Booking['name']): TaskAppearance {
  switch (name) {
    case 'vocal': return { board: 'recording', palette: 'rose' }
    case 'podcast': case 'voiceover': return { board: 'broadcasts' }
    case 'mixing': case 'mastering': case 'editing': case 'review': return { board: 'postproduction' }
    case 'album': case 'tour': case 'film': case 'festival': return { board: 'release' }
    default: return { board: 'recording' }
  }
}

function bookings(today: Date) {
  function session(room: Studio, name: Booking['name'], day: number, hour: number, minutes: number): Booking {
    const date = setHours(addDays(today, day), hour)
    return { name, room, date, end: addMinutes(date, minutes), allDay: false }
  }
  function block(room: Studio, name: Booking['name'], day: number, length: number): Booking {
    const date = addDays(today, day)
    return { name, room, date, end: addDays(date, length), allDay: true }
  }
  // Keep the annual scale populated even when the current day is near December.
  const projects = studioIds.flatMap((room, index) =>
    [-12, -6, 2, 8].map((offset, cycle) => {
      const first = startOfMonth(addMonths(today, offset + index % 4))
      const date = addDays(first, (index * 5 + cycle * 8) % 18)
      const name = (['album', 'tour', 'book', 'course'] as const)[(index + cycle) % 4]
      return { name, room, date, end: addDays(date, 9 + index * 2), allDay: true }
    }),
  )
  return [
    session('studioA', 'vocal', 0, 10, 180), session('studioA', 'duet', 0, 16, 150),
    session('studioB', 'drums', 0, 13, 180), session('studioB', 'piano', 0, 18, 180),
    session('hall', 'strings', 0, 9, 240), session('hall', 'concert', 0, 18, 210),
    session('voice', 'podcast', 0, 14, 210), session('voice', 'voiceover', 0, 19, 120),
    session('mix', 'mixing', 0, 9, 210), session('mix', 'review', 0, 14, 120),
    session('production', 'editing', 0, 11, 240), session('production', 'mastering', 0, 17, 180),
    session('rehearsal', 'band', 0, 15, 240),
    session('studioA', 'retake', 1, 11, 150), session('hall', 'soundcheck', -1, 14, 90),
    block('studioB', 'video', -3, 2), block('voice', 'book', 1, 3), block('mix', 'mastering', -5, 3),
    block('rehearsal', 'tour', -8, 6), block('studioA', 'album', 3, 5), block('hall', 'audition', 2, 2),
    block('production', 'course', -13, 8), block('hall', 'festival', 9, 4), block('studioB', 'session', 7, 3),
    block('voice', 'film', -34, 18), block('mix', 'album', 24, 10), block('hall', 'tour', 42, 18),
    ...projects,
  ].map((booking, index) => ({ ...booking, id: String(index + 1), color: taskColor(bookingStyle(booking.name)) }))
}

function PreviewColumns({ viewer, children }: { viewer: PreviewUser; children: ReactNode }) {
  const key = 'mp-crm.storybook.timeline-width.v1.' + viewer
  const read = useCallback(() => {
    try {
      const percent = Number(localStorage.getItem(key))
      if (percent >= 10 && percent <= 80) return percent
    } catch {
      // Storage can be disabled for embedded stories.
    }
    return defaultColumnsPercent
  }, [key])
  const [percent, setPercent] = useState(read)
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null) setPercent(read())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key, read])
  const resize = useCallback((fraction: number, finished: boolean) => {
    const next = Math.min(80, Math.max(10, Math.round(fraction * 10000) / 100))
    setPercent(next)
    if (!finished) return
    try {
      localStorage.setItem(key, String(next))
    } catch {
      // Both panes still share the width for this page.
    }
  }, [key])
  return <TimelineColumns value={{ percent, resize }}>{children}</TimelineColumns>
}

function CalendarPreview({ kind, viewer = administrator }: { kind: Kind; viewer?: PreviewUser }) {
  const page = <CalendarPage key={kind} kind={kind} />
  if (kind === 'standard' || kind === 'resources') return page
  return <PreviewColumns key={viewer} viewer={viewer}>{page}</PreviewColumns>
}

function bookingRooms(text: CalendarPreviewProps['text'], today: Date) {
  const daily = workShift([0, 1, 2, 3, 4, 5, 6], 8, 20)
  const weekdays = workShift(sampleWorkdays(today, 2), 8, 20)
  const hall = workShift(sampleWorkdays(today, 1, 6), 10, 23)
  return studioIds.map((id, order) => ({
    id, order, title: text(id), eventColor: color({ palette: studios[id], shade: '500' }),
    hours: id === 'hall' ? hall : id === 'studioA' || id === 'studioB' ? daily : weekdays,
  }))
}

const limits = new Map<string, number>(studioIds.map(id =>
  [id, id === 'studioA' || id === 'studioB' || id === 'rehearsal' ? 1 : 2]))

type StudioBooking = Omit<GanttTask, 'title'> & { name: Booking['name']; allDay: boolean; assignee: Studio }

function StudioTimeline({ context, text, today, open }: CalendarPreviewProps) {
  const [items, setItems] = useState<readonly StudioBooking[]>(() => bookings(today).map(({ date, room, ...booking }) => ({
    ...booking, start: date, assignee: room,
  })))
  const [draft, setDraft] = useState<readonly GanttTask[]>()
  const [invalid, setInvalid] = useState(false)
  const snap = useRef<TimeAxis['snapDuration'] | null>(null)
  const rooms = useMemo(() => bookingRooms(text, today), [text, today])
  const tasks = useMemo(() => items.map(item => ({ ...item, title: text(item.name) })), [items, text])
  const drag = useMemo<ResourceDragConfig & { onOpen: (id: string) => void }>(() => {
    const hours = new Map(rooms.map(room => [room.id, room.hours]))
    const schedule = createCapacitySchedule(tasks, limits, [], hours)
    function plan(edit: TaskEdit) {
      const index = tasks.findIndex(task => task.id === edit.id)
      const task = tasks[index]
      if (!task || !snap.current || !limits.has(edit.assignee ?? task.assignee)) return null
      if (!task.allDay) return schedule(edit, false, snap.current)

      // An all-day move keeps the number of local days, including across DST.
      const midnight = (date: Date) => addDays(startOfDay(date), date.getHours() >= 12 ? 1 : 0)
      const days = differenceInCalendarDays(task.end, task.start)
      const start = midnight(edit.start)
      const end = edit.part === 'move' ? addDays(start, days) : midnight(edit.end)
      const result = schedule({ ...edit, start, end }, false, snap.current)
      const slot = result?.[index]
      if (!slot || (+slot.start === +start && +slot.end === +end)) return result

      // A neighbouring timed session can leave the nearest gap inside a day.
      // Move the free boundary inward to midnight and recheck the full slot.
      let from = startOfDay(slot.start)
      let to = startOfDay(slot.end)
      if (from < slot.start) from = addDays(from, 1)
      if (edit.part === 'move') {
        if (slot.start < start) from = addDays(to, -days)
        else to = addDays(from, days)
      }
      if (from >= to) return null
      const aligned = schedule({ ...edit, start: from, end: to }, false, snap.current)
      return aligned && +aligned[index].start === +from && +aligned[index].end === +to ? aligned : null
    }
    return {
      tasks, autoSchedule: false, onSnapChange(duration) { snap.current = duration }, plan, reportInvalid: setInvalid,
      onOpen(id) {
        const task = tasks.find(item => item.id === id)
        if (task) open({ ...task, date: task.start, room: task.assignee })
      },
      onPreview: (_, proposal) => setDraft(proposal),
      onEdit(edit) {
        const next = plan(edit)
        if (!next) return false
        setItems(next)
        return true
      },
    }
  }, [tasks, rooms, open])
  return (
    <>
      {invalid && <span role="alert" className="absolute top-12 z-10 self-center rounded-md border border-danger bg-danger-surface p-2 text-sm text-danger">
        {text('outsideShift')}
      </span>}
      <ResourceTimeline context={context} today={today} text={text} heading={text('rooms')}
        resources={rooms} limits={limits} tasks={draft ?? tasks} drag={drag} />
    </>
  )
}

function BookingPreview({ kind, ...props }: CalendarPreviewProps & { kind: Exclude<Kind, 'gantt' | 'planning'> }) {
  return kind === 'timeline' ? <StudioTimeline {...props} /> : <BookingGrid {...props} kind={kind} />
}

function BookingGrid({ kind, context, text, today, open }: CalendarPreviewProps & { kind: 'standard' | 'resources' }) {
  const [items, setItems] = useState(() => bookings(today))
  const setup = useMemo(() => kind === 'standard' ? standard : resourceCalendar(bookingRooms(text, today)), [kind, text, today])
  const records = useMemo(() => items.map(item => ({
    ...item, title: text(item.name), ...(kind !== 'standard' && { resourceId: item.room }),
  })), [items, kind, text])
  return (
    <ShellCalendar setup={setup} context={context} today={today} records={records} open={open}
      onReschedule={(id, range, resourceId) => {
        const room = studioIds.find(key => key === resourceId)
        setItems(rows => rows.map(row => row.id === id ? { ...row, ...range, room: room ?? row.room } : row))
      }} />
  )
}

function CalendarPage({ kind }: { kind: Kind }) {
  const [locale, setLocale] = useState<InterfaceLocale>('ru')
  const [dark, setDark] = useState(false)
  const { style } = usePreviewTheme(dark)
  const portal = useRef<HTMLDivElement>(null)
  const t = useShellLabels(locale)
  const text = useMemo<CalendarPreviewProps['text']>(() => {
    // Compile each label once, including ICU parameters in static Storybook builds.
    const catalog = Object.fromEntries(Object.entries(messages[locale]).map(([key, value]) => [key, compileMessage(value)]))
    const i18n = setupI18n({ locale, messages: { [locale]: catalog } })
    return (key, params) => i18n._(key, params)
  }, [locale])
  const [today] = useState(() => startOfDay(new Date()))
  const [selected, select] = useState<CalendarSelection>()
  const preview = { context: { locale, dark, t }, today, text, open: select }
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', ...(!selected?.allDay && { timeStyle: 'short', hour12: false }) })

  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={style} className="relative isolate flex h-dvh flex-col overflow-auto bg-page p-2.5 font-sans text-content">
        <header className="flex flex-wrap items-center justify-between gap-2 px-2 pb-2">
          <h1 className="text-xl font-semibold">{text(kind)}</h1>
          <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
        </header>
        {kind === 'gantt' || kind === 'planning'
          ? <GanttPreview {...preview} combined={kind === 'planning'} />
          : <BookingPreview {...preview} kind={kind} />}
        {selected && (
          <Modal open onClose={() => select(undefined)} title={text(selected.name)}>
            <div className="grid w-80 max-w-full gap-3 p-2">
              <div className="flex items-center justify-between gap-2">
                <span aria-hidden className="font-semibold">{text(selected.name)}</span>
                <ButtonControl label={text('close')} iconOnly leading={<IconX />} onClick={() => select(undefined)}
                  appearance={{ ...defaultAppearance, dark, size: 'sm', tone: 'content', variant: 'ghost' }} />
              </div>
              <RecordDetails fields={[
                'room' in selected
                  ? { key: 'room', label: text('room'), value: text(selected.room) }
                  : { key: 'assignee', label: text('assignee'), value: text(selected.assignee) },
                { key: 'period', label: text(selected.milestone ? 'milestone' : 'period'), value: selected.milestone
                  ? date.format(selected.date)
                  : date.formatRange(selected.date, selected.allDay ? addDays(selected.end, -1) : selected.end) },
                ...(selected.deadline
                  ? [{ key: 'deadline', label: text('deadline'), value: date.format(selected.deadline) }] : []),
              ]} />
            </div>
          </Modal>
        )}
        <div ref={portal} className="absolute inset-x-0 top-0" />
      </main>
    </ControlPortalContext.Provider>
  )
}

const meta = {
  title: 'Календарь', id: 'calendar', component: CalendarPreview,
  argTypes: { kind: { control: false }, viewer: { control: 'select', options: previewUsers } },
} satisfies Meta<typeof CalendarPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Standard: Story = { name: 'Обычный календарь', args: { kind: 'standard' } }
export const Resources: Story = { name: 'Календарь ресурсов', args: { kind: 'resources' } }
export const Timeline: Story = { name: 'Таймлайн ресурсов', args: { kind: 'timeline' } }
export const Gantt: Story = { name: 'Гантт', args: { kind: 'gantt' } }
export const Planning: Story = { name: 'Гантт и ресурсы', args: { kind: 'planning' } }
