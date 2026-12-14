import { DragDropProvider, useDraggable, useDroppable } from '@dnd-kit/react'
import type { EventApi, ListDayHeaderInnerInfo } from '@fullcalendar/react'
import { useCallback, useId, useRef, type ReactNode } from 'react'
import { Temporal } from 'temporal-polyfill'
import { recordPointer } from '../records/SortableRecords'

// Let FullCalendar handle Enter and Space on its own event buttons.
const sensors = [recordPointer]

export function CalendarSchedule({ children }: { children: ReactNode }) {
  const origin = useRef<string | null>(null)
  return (
    <DragDropProvider<{ event: EventApi }>
      sensors={sensors}
      onBeforeDragStart={({ operation: { source } }) => {
        // A multi-day event has one row per day. Move by the distance from
        // the grabbed row's day, even when the start is outside this month.
        origin.current = source?.element?.closest('[role="list"]')?.previousElementSibling?.getAttribute('data-date') ?? null
      }}
      onDragEnd={({ canceled, operation: { source, target } }) => {
        const from = origin.current
        origin.current = null
        if (canceled || !source || !target || !from) return
        const days = Temporal.PlainDate.from(String(target.id)).since(from).days
        if (days) source.data.event.moveDates({ days })
      }}
    >
      {children}
    </DragDropProvider>
  )
}

function ScheduleDay({ date, children }: { date: string; children: ReactNode }) {
  const { ref, isDropTarget } = useDroppable({ id: date })
  const dayRef = useCallback((node: HTMLSpanElement | null) => ref(node?.closest('[role="listitem"]') ?? null), [ref])
  return (
    <span ref={dayRef} className={isDropTarget ? 'rounded-md bg-record-selection/15 text-record-selection ring-2 ring-record-selection/50' : undefined}>
      {children}
    </span>
  )
}

export function scheduleHeader({ level, view, date, text }: ListDayHeaderInnerInfo) {
  return level === 0 ? <ScheduleDay date={view.calendar.formatIso(date, true)}>{text}</ScheduleDay> : text
}

export function ScheduleEvent({ event, children }: { event: EventApi; children: ReactNode }) {
  const id = useId()
  const { ref } = useDraggable({ id, data: { event } })
  const eventRef = useCallback((node: HTMLSpanElement | null) => ref(node?.closest('.calendar-event') ?? null), [ref])
  return (
    <span ref={eventRef} data-record-title="" className="block min-w-0 flex-1 cursor-grab active:cursor-grabbing">
      {children}
    </span>
  )
}
