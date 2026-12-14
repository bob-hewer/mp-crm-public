import { setupI18n } from '@lingui/core'
import { compileMessage } from '@lingui/message-utils/compileMessage'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { canPlaceDuring, type GanttTask, type TaskEdit } from '@mp-crm/fullcalendar-gantt'
import { IconX } from '@tabler/icons-react'
import { addDays, addMinutes, addMonths, differenceInCalendarDays, setHours, startOfDay, startOfMonth } from 'date-fns'
import { useMemo, useRef, useState } from 'react'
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
import { GanttPreview } from './GanttPreview'
import {
  resourceCalendar, resourceTimeline, sampleWorkdays, standard, studios, taskColor, workShift,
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

function CalendarPreview({ kind }: { kind: Kind }) {
  // A separate instance keeps each story's date, resource assignments and edits local.
  return <CalendarPage key={kind} kind={kind} />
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

function BookingPreview({ kind, context, text, today, open }: CalendarPreviewProps & { kind: Exclude<Kind, 'gantt' | 'planning'> }) {
  const [items, setItems] = useState(() => bookings(today))
  const [draft, setDraft] = useState<readonly GanttTask[]>()
  const [invalid, setInvalid] = useState(false)
  const setup = useMemo(() => {
    if (kind === 'standard') return standard
    const rooms = bookingRooms(text, today)
    if (kind === 'resources') return resourceCalendar(rooms)

    // Use the same drag surface and exact origin as the assignment timeline.
    // Studio bookings retain full local days and cannot become milestones.
    const tasks = items.map(item => ({
      ...item, title: text(item.name), start: item.date, assignee: item.room,
    }))
    function plan(edit: TaskEdit) {
      const index = tasks.findIndex(task => task.id === edit.id)
      const task = tasks[index]
      const room = rooms.find(row => row.id === (edit.assignee ?? task?.room))
      if (!room || !task || edit.start >= edit.end) return null
      let { start, end } = edit
      if (task.allDay) {
        const midnight = (date: Date) => addDays(startOfDay(date), date.getHours() >= 12 ? 1 : 0)
        start = midnight(start)
        end = edit.part === 'move' ? addDays(start, differenceInCalendarDays(task.end, task.start)) : midnight(end)
      }
      if (start >= end || !canPlaceDuring(start, end, room.hours)) return null
      const next = tasks.slice()
      next[index] = { ...task, start, date: start, end, assignee: room.id, room: room.id }
      return next
    }
    return resourceTimeline(rooms, text('rooms'), {
      tasks, autoSchedule: false, onSnapChange() {}, plan, reportInvalid: setInvalid,
      onPreview: (_, proposal) => setDraft(proposal),
      onEdit(edit) {
        const next = plan(edit)
        if (!next) return false
        setItems(next)
        return true
      },
    })
  }, [items, kind, text, today])
  const records = useMemo(() => items.map((item, index) => {
    const preview = draft?.[index]
    return {
      ...item, title: text(item.name), date: preview?.start ?? item.date, end: preview?.end ?? item.end,
      ...(kind !== 'standard' && { resourceId: preview?.assignee ?? item.room }),
    }
  }), [items, draft, kind, text])
  return (
    <>
      {invalid && <span role="alert" className="absolute top-12 z-10 self-center rounded-md border border-danger bg-danger-surface p-2 text-sm text-danger">
        {text('outsideShift')}
      </span>}
      <ShellCalendar setup={setup} context={context} today={today} records={records} open={open}
        onReschedule={(id, range, resourceId) => {
          const room = studioIds.find(key => key === resourceId)
          setItems(rows => rows.map(row => row.id === id ? { ...row, ...range, room: room ?? row.room } : row))
        }} />
    </>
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
  argTypes: { kind: { control: false } },
} satisfies Meta<typeof CalendarPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Standard: Story = { name: 'Обычный календарь', args: { kind: 'standard' } }
export const Resources: Story = { name: 'Календарь ресурсов', args: { kind: 'resources' } }
export const Timeline: Story = { name: 'Таймлайн ресурсов', args: { kind: 'timeline' } }
export const Gantt: Story = { name: 'Гантт', args: { kind: 'gantt' } }
export const Planning: Story = { name: 'Гантт и ресурсы', args: { kind: 'planning' } }
