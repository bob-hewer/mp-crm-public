import { addHours, parseISO } from 'date-fns'
import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { page, recordRow, RecordRequestError, request, type RecordRow } from '../records'
import { systemZone } from './preferences'
import type { CalendarRange } from '../ui/shell/shell-records'
import { objectKey, options, type Schema } from './schema'
import type { Criteria } from './board-model'
import { paint } from './pipeline'
import { enumColors } from './record-colors'
import { scope } from './presentation'

export const planningObjects = new Set(['Task', 'Booking', 'PlanningResource', 'Occupancy'])

export function canCalendar(schema: Schema) {
  return planningObjects.has(schema.object) || calendarFields(schema).length > 0
}

export type Interval = { start: Date; end: Date; timeZone?: string }

function localDay(value: Date, zone = systemZone) {
  return Temporal.Instant.fromEpochMilliseconds(value.getTime()).toZonedDateTimeISO(zone).toPlainDate().toString()
}

// Calendar dates have no offset. Each boundary must resolve separately because
// a local day can be shorter or longer than 24 hours.
function startOfDay(raw: string, zone: string, offset = 0) {
  const day = Temporal.PlainDate.from(raw).add({ days: offset })
  return new Date(day.toZonedDateTime(zone).epochMilliseconds)
}
export type Source = {
  object: string; startField: string; endField?: string; titleField?: string; label?: string; revision?: string
  criteria?: Criteria; colorField?: string; colors?: Record<string, string>; color?: string
}
const key = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)
export const calendarMapping = z.strictObject({
  startField: key, endField: key.optional(), titleField: key.optional(), colorField: key.optional(),
})
export type Mapping = z.infer<typeof calendarMapping>
export const calendarDisplay = z.strictObject({
  period: z.enum(['month', 'week', 'day', 'schedule', 'year']),
  startHour: z.int().min(0).max(23), endHour: z.int().min(1).max(24),
}).refine(value => value.startHour < value.endHour)
export type Display = z.infer<typeof calendarDisplay>
export const initialDisplay: Display = { period: 'month', startHour: 0, endHour: 24 }
export const globalCalendar = z.strictObject({
  hidden: objectKey.array().optional(), objects: z.record(objectKey, calendarMapping).optional(),
  colorByObject: z.boolean().optional(), display: calendarDisplay.optional(),
})
export type GlobalCalendar = z.infer<typeof globalCalendar>
export type CalendarSource = { schema: Schema; label: string; color?: string }

const event = z.object({ source: z.int().nonnegative(), allDay: z.boolean(), row: recordRow })
const calendarPage = z.object({
  scope,
  items: event.array(),
  sources: z.array(z.object({ nextCursor: z.string().optional(), total: z.int().nonnegative().optional() })),
})

// The presentation endpoint sorts and filters by a local scalar attribute.
// An end field is filtered but need not itself be sortable.
export function calendarFields(schema: Schema, start?: string) {
  return Object.keys(schema.fields).filter(key => {
    const { multiple, attributes, relation } = schema.fields[key]
    if (multiple || relation || attributes.length !== 1 || attributes[0].key !== key) return false
    const { kind, sortable, operators } = attributes[0]
    if (kind !== 'datetime' && kind !== 'date') return false
    return start
      ? key !== start && schema.fields[start]?.attributes[0]?.kind === kind && operators?.includes('gt') && operators.includes('isNull')
      : sortable && operators?.includes('lt') && operators.includes('gte')
  })
}

const intervalPairs = new Map([
  ['start', 'end'], ['starts', 'ends'], ['startAt', 'endAt'], ['startsAt', 'endsAt'], ['startDate', 'endDate'],
])
const auditDates = new Set(['createdAt', 'updatedAt', 'deletedAt'])

export function titleFields(schema: Schema) {
  return Object.keys(schema.fields).filter(key => {
    const field = schema.fields[key]
    return !field.multiple && !field.relation && field.attributes.length === 1 &&
      field.attributes[0].kind === 'text' && field.attributes[0].key === key
  })
}

export function defaultCalendarSource(schema: Schema): Source | undefined {
  const starts = calendarFields(schema).filter(key => !auditDates.has(key) && !auditDates.has(schema.fields[key].type))
  const startField = Array.from(intervalPairs.keys()).find(key => starts.includes(key))
    ?? starts.find(key => schema.fields[key].update) ?? starts[0]
  if (!startField) return
  const end = intervalPairs.get(startField)
  const titles = titleFields(schema)
  const titleField = [schema.titleField, 'name'].find(key => key && titles.includes(key))
  return {
    object: schema.object, revision: schema.revision, startField, titleField,
    endField: end && calendarFields(schema, startField).includes(end) ? end : undefined,
  }
}

export function defaultMapping(schema: Schema): Mapping | undefined {
  const preferred = defaultCalendarSource(schema)
  const startField = preferred?.startField ?? calendarFields(schema)[0]
  if (!startField) return
  const endField = preferred?.endField
  const titleField = preferred?.titleField ?? titleFields(schema).find(key => key === schema.titleField || key === 'name')
  return { startField, ...endField && { endField }, ...titleField && { titleField } }
}

export function configuredSource(schema: Schema, mapping: Mapping): Source | undefined {
  const { startField, endField, titleField, colorField } = mapping
  if (!calendarFields(schema).includes(startField) || endField && !calendarFields(schema, startField).includes(endField) ||
      titleField && !titleFields(schema).includes(titleField) || colorField && !enumColors(schema).includes(colorField)) return
  const colors = colorField ? Object.fromEntries(options(schema.fields[colorField])
    .flatMap(item => item.color ? [[item.key, item.color]] : [])) : undefined
  return { object: schema.object, revision: schema.revision, ...mapping, colors }
}

type Stream = { index: number; limit: number; cursor?: string }
const pageSize = 200
const batchSize = 16

export function calendarStreams(sources: Source[]): Stream[] {
  const limit = Math.max(1, Math.floor(pageSize / sources.length))
  return sources.map((_, index) => ({ index, limit }))
}

async function batch(sources: Source[], streams: Stream[], range: Interval, csrfToken: string, signal?: AbortSignal) {
  const body = {
    from: localDay(range.start, range.timeZone), to: localDay(range.end, range.timeZone), timeZone: range.timeZone ?? systemZone,
    sources: streams.map(({ index, cursor, limit }) => {
      const { object, startField, endField, titleField, colorField, criteria } = sources[index]
      return { object, startField, endField, titleField, colorField, query: {
        search: criteria?.search, filter: criteria?.filter, cursor, limit, fields: [], includeAvatar: false, includeCover: false,
      } }
    }),
  }
  const result = calendarPage.parse(await request('presentation/calendar', { method: 'POST', body, csrfToken }, signal))
  if (result.sources.length !== streams.length || result.items.some(item => item.source >= streams.length)) {
    throw new RecordRequestError(502)
  }
  if (streams.some(({ index }) => sources[index].revision && result.scope.revision !== sources[index].revision)) {
    throw new RecordRequestError(409)
  }
  return result
}

export async function loadCalendar(source: Source, range: Interval, csrfToken: string, cursor?: string, signal?: AbortSignal) {
  const result = await batch([source], [{ index: 0, cursor, limit: pageSize }], range, csrfToken, signal)
  return { scope: result.scope, items: result.items, ...result.sources[0] }
}

// Keep each cursor paired with its original mapping and page limit. Its
// response index is local to the current batch, not the workspace selection.
export async function loadCalendarStreams(sources: Source[], streams: Stream[], range: Interval, csrfToken: string,
  signal?: AbortSignal, previous?: z.infer<typeof scope>) {
  const pending = streams.slice(0, pageSize)
  const next = streams.slice(pageSize)
  const items: z.infer<typeof event>[] = []
  let current = previous && { ...previous }
  const objects = new Set(previous?.objects)
  for (let offset = 0; offset < pending.length; offset += batchSize) {
    const chunk = pending.slice(offset, offset + batchSize)
    const result = await batch(sources, chunk, range, csrfToken, signal)
    if (current && (result.scope.revision !== current.revision || result.scope.acl !== current.acl)) {
      throw new RecordRequestError(409)
    }
    current ??= result.scope
    current.cursor = Math.min(current.cursor, result.scope.cursor)
    for (const object of result.scope.objects) objects.add(object)
    for (const item of result.items) items.push({ ...item, source: chunk[item.source].index })
    result.sources.forEach(({ nextCursor }, index) => {
      if (nextCursor) next.push({ ...chunk[index], cursor: nextCursor })
    })
  }
  if (!current) throw new RecordRequestError(400)
  return { scope: { ...current, objects: Array.from(objects) }, items, next }
}

export function calendarEntry(source: Source, { row, allDay }: z.infer<typeof event>, zone = systemZone) {
  const value = (key?: string) => key && row.ruleStates?.[key]?.visible !== false ? row.values[key] : undefined
  const start = value(source.startField)
  if (typeof start !== 'string') return
  const date = allDay ? startOfDay(start, zone) : parseISO(start)
  const finish = value(source.endField)
  const point = typeof finish !== 'string' || !finish
  const end = point ? allDay ? startOfDay(start, zone, 1) : addHours(date, 1) :
    allDay ? startOfDay(finish, zone) : parseISO(finish)
  if (!(date < end)) return
  const label = value(source.titleField)
  const title = typeof label === 'string' && label || source.label || source.object
  const key = value(source.colorField)
  const color = paint(source.color ?? (typeof key === 'string' ? source.colors?.[key] : undefined))?.backgroundColor
  return { id: row.id, version: row.version, title, date, end, allDay, point, color }
}

type Entry = NonNullable<ReturnType<typeof calendarEntry>>

type WorkspacePage = Awaited<ReturnType<typeof loadCalendarStreams>>
export function workspaceEntries(sources: Source[], pages: WorkspacePage[], zone = systemZone) {
  const entries = new Map<string, Entry & { object: string; recordId: string; sourceLabel: string }>()
  for (const page of pages) for (const item of page.items) {
    const source = sources[item.source]
    const entry = calendarEntry(source, item, zone)
    if (!entry) continue
    const id = item.source + ':' + source.object + ':' + entry.id
    entries.set(id, { ...entry, id, object: source.object, recordId: entry.id, sourceLabel: source.label || source.object })
  }
  return Array.from(entries.values()).sort((a, b) => +a.date - +b.date)
}

export function calendarMove(source: Source, item: Entry, range: CalendarRange, zone = systemZone) {
  const encode = (date: Date) => item.allDay ? localDay(date, zone) : date.toISOString()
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
