import { color } from '../order-theme'
import { sampleWorkdays, studios, workShift, type CalendarPreviewProps } from './calendar-layouts'

function shifts(today: Date) {
  return {
    daily: workShift([0, 1, 2, 3, 4, 5, 6], 8, 20),
    daytime: workShift(sampleWorkdays(today, 2), 8, 20),
    late: workShift(sampleWorkdays(today, 1), 10, 22),
    evening: workShift(sampleWorkdays(today, 1), 14, 24),
  }
}

// The same assignee keys drive colours, workload limits and lane order.
export const team = {
  producer: { palette: 'violet', limit: 2, shift: 'daily' },
  drummer: { palette: 'teal', limit: 1, shift: 'daytime' },
  guitarist: { palette: 'indigo', limit: 1, shift: 'late' },
  singer: { palette: 'blue', limit: 1, shift: 'late' },
  editor: { palette: 'rose', limit: 2, shift: 'evening' },
  soundEngineer: { palette: 'cyan', limit: 1, shift: 'daytime' },
  conductor: { palette: 'violet', limit: 2, shift: 'daytime' },
  arranger: { palette: 'cyan', limit: 1, shift: 'daytime' },
  artist: { palette: 'orange', limit: 1, shift: 'daytime' },
} as const

export function isAssignee(id?: string): id is keyof typeof team {
  return !!id && Object.hasOwn(team, id)
}

export const studioIds = Object.keys(studios) as (keyof typeof studios)[]

export function bookingRooms(text: CalendarPreviewProps['text'], today: Date) {
  const { daily, daytime } = shifts(today)
  const hall = workShift(sampleWorkdays(today, 1, 6), 10, 23)
  const category = { id: 'place', title: text('places') }
  return studioIds.map((id, order) => ({
    id, order, title: text(id), category, eventColor: color({ palette: studios[id], shade: '500' }),
    limit: id === 'studioA' || id === 'studioB' || id === 'rehearsal' ? 1 : 2,
    hours: id === 'hall' ? hall : id === 'studioA' || id === 'studioB' ? daily : daytime,
  }))
}

export function previewResources(text: CalendarPreviewProps['text'], today: Date, focus: 'people' | 'rooms') {
  const hours = shifts(today)
  const rooms = bookingRooms(text, today)
  const people = Object.keys(team).filter(isAssignee).map(id => ({
    id, title: text(id), category: { id: 'person', title: text('people') },
    eventColor: color({ palette: team[id].palette, shade: '500' }),
    hours: hours[team[id].shift], limit: team[id].limit,
  }))
  const equipment = (['microphone', 'recorder'] as const).map(id => ({
    id, title: text(id), category: { id: 'equipment', title: text('equipment') },
    eventColor: color({ palette: id === 'microphone' ? 'amber' : 'emerald', shade: '500' }),
    hours: hours.daily, limit: 1,
  }))
  const rows = focus === 'people'
    ? [...people, ...rooms.slice(0, 2), ...equipment]
    : [...rooms, ...people.slice(0, 2), ...equipment]
  return {
    rows,
    extraFields(task: { additionalResourceIds?: readonly string[] }) {
      return rows.filter(row => task.additionalResourceIds?.includes(row.id))
        .map(row => ({ key: row.id, label: row.category.title, value: row.title }))
    },
    limits: new Map<string, number>(rows.map(row => [row.id, row.limit])),
    hours: new Map<string, typeof hours.daily>(rows.map(row => [row.id, row.hours])),
  }
}
