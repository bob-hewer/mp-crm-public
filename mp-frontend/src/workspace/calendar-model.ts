import { addDays, addHours, parseISO } from 'date-fns'
import { z } from 'zod'
import { page, recordRow, request, type RecordRow } from '../records'
import { dayString } from '../ui/calendar-values'
import type { CalendarRange } from '../ui/shell/shell-records'
import type { Schema } from './schema'
import { scope } from './presentation'

export const planningObjects = new Set(['Task', 'Booking', 'PlanningResource', 'Occupancy'])

export function canCalendar(schema: Schema) {
  return planningObjects.has(schema.object) || calendarFields(schema).length > 0
}

export type Interval = { start: Date; end: Date }
export type Source = { object: string; startField: string; endField?: string; titleField?: string }

const event = z.object({ source: z.literal(0), allDay: z.boolean(), row: recordRow })
const calendarPage = z.object({
  scope,
  items: event.array(),
  sources: z.tuple([z.object({ nextCursor: z.string().optional(), total: z.int().nonnegative().optional() })]),
})

// The presentation endpoint sorts and filters by a local scalar attribute.
// An end field is filtered but need not itself be sortable.
export function calendarFields(schema: Schema, start?: string) {
  return Object.keys(schema.fields).filter(key => {
    const { multiple, attributes } = schema.fields[key]
    if (multiple || attributes.length !== 1 || attributes[0].key !== key) return false
    const { kind, sortable, operators } = attributes[0]
    if (kind !== 'datetime' && kind !== 'date') return false
    return start
      ? key !== start && schema.fields[start].attributes[0].kind === kind && operators?.includes('gt') && operators.includes('isNull')
      : sortable && operators?.includes('lt') && operators.includes('gte')
  })
}

export async function loadCalendar(source: Source, range: Interval, csrfToken: string, cursor?: string, signal?: AbortSignal) {
  const body = {
    from: dayString(range.start), to: dayString(range.end), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sources: [{ ...source, query: { cursor, limit: 200, fields: [], includeAvatar: false, includeCover: false } }],
  }
  const result = calendarPage.parse(await request('presentation/calendar', { method: 'POST', body, csrfToken }, signal))
  return { scope: result.scope, items: result.items, ...result.sources[0] }
}

export function calendarEntry(source: Source, { row, allDay }: z.infer<typeof event>) {
  const start = row.values[source.startField]
  if (typeof start !== 'string') return
  const date = parseISO(start)
  const finish = source.endField && row.values[source.endField]
  const point = typeof finish !== 'string' || !finish
  const end = point ? allDay ? addDays(date, 1) : addHours(date, 1) : parseISO(finish)
  if (!(date < end)) return
  const label = source.titleField && row.values[source.titleField]
  const title = typeof label === 'string' && label || source.object
  return { id: row.id, version: row.version, title, date, end, allDay, point }
}

type Entry = NonNullable<ReturnType<typeof calendarEntry>>

export function calendarMove(source: Source, item: Entry, range: CalendarRange) {
  const encode = (date: Date) => item.allDay ? dayString(date) : date.toISOString()
  return {
    object: source.object, id: item.id, version: item.version, startField: source.startField, start: encode(range.date),
    ...(!item.point && source.endField ? { endField: source.endField, end: encode(range.end) } : {}),
  }
}

export function instants(range: Interval) {
  return { start: range.start.toISOString(), end: range.end.toISOString() }
}

export async function resourcePage(range: Interval, resourceIds: string[], csrfToken: string, cursor?: string, signal?: AbortSignal) {
  const body = { ...instants(range), resourceIds, cursor, limit: 200 }
  return page.parse(await request('planning/calendar', { method: 'POST', body, csrfToken }, signal))
}

export function reservation(name: string, range: Interval, resources: RecordRow[], quantity: number, task?: RecordRow) {
  return {
    name: name.trim(), ...instants(range),
    allocations: resources.map(resource => ({ resourceId: resource.id, resourceVersion: resource.version, quantity })),
    ...(task ? { taskId: task.id, taskVersion: task.version } : {}),
  }
}
