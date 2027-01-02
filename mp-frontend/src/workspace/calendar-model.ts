import { addHours, parseISO } from 'date-fns'
import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { page, queryRecords, recordRow, RecordRequestError, request, taskPage, type RecordValues } from '../records'
import { systemZone } from './preferences'
import type { CalendarRange } from '../ui/shell/shell-records'
import { fieldVisible, objectKey, options, type RelationTable, type Schema } from './schema'
import { boardTerms, compareTerms, type Criteria } from './board-model'
import { paint } from './pipeline'
import { enumColors } from './record-colors'
import { scope, type Membership } from './presentation'

export const planningObjects = new Set(['Task', 'Booking', 'PlanningResource', 'Occupancy'])

export function canCalendar(schema: Schema) {
  return schema.views?.calendarEnabled !== false && (planningObjects.has(schema.object) || calendarFields(schema).length > 0)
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
export type Source = Mapping & {
  object: string; label?: string; revision?: string; taskScope?: string
  preferRoot?: boolean; excludeRoots?: boolean
  inclusiveDateEnd?: boolean
  membersOf?: Membership; extra?: string[]; extraFields?: string[]; order?: ReturnType<typeof boardTerms>
  criteria?: Criteria; colors?: Record<string, string>; color?: string
}
const key = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)
export const calendarMapping = z.strictObject({
  startField: key, endField: key.optional(), titleField: key.optional(), colorField: key.optional(),
  allDayField: key.optional(), durationField: key.optional(),
})
export type Mapping = z.infer<typeof calendarMapping>
export const calendarDisplay = z.strictObject({
  period: z.enum(['month', 'week', 'day', 'schedule', 'year']),
  startHour: z.int().min(0).max(23), endHour: z.int().min(1).max(24),
  allDayHeight: z.int().min(24).max(600).optional(),
}).refine(value => value.startHour < value.endHour)
export type Display = z.infer<typeof calendarDisplay>
export const initialDisplay: Display = { period: 'month', startHour: 0, endHour: 24 }
const taskScopeKey = z.union([z.literal('inbox'), recordRow.shape.id, z.string().refine(value =>
  value.startsWith('crm-') && objectKey.safeParse(value.slice(4)).success)])
export const globalCalendar = z.strictObject({
  hidden: z.union([objectKey, taskScopeKey]).array().optional(), objects: z.record(objectKey, calendarMapping).optional(),
  showRoots: z.boolean().optional(), colorByObject: z.boolean().optional(), display: calendarDisplay.optional(),
})
export type GlobalCalendar = z.infer<typeof globalCalendar>
export type CalendarSource = { schema: Schema; label: string; color?: string; icon?: string; taskScope?: string }

// Older schemas publish the schedule in views. Never substitute a different
// date (including a saved personal mapping) when a schedule role is hidden.
export function workspaceSchedule(schema: Schema) {
  const start = schema.schedule ? schema.schedule.start : schema.views?.scheduleStartField
  if (!start) return
  const source = defaultCalendarSource(schema)
  return source && source.startField === start ? source : undefined
}

export function workspaceSources(active: CalendarSource[], settings: GlobalCalendar): Source[] {
  const sources = active.flatMap(({ schema, label, color, taskScope }): Source[] => {
    const legacy = settings.objects?.[schema.object]
    const savedColor = legacy?.colorField
    const colorField = settings.colorByObject === false && savedColor && enumColors(schema).includes(savedColor) ? savedColor : undefined
    const source = taskScope ? taskCalendarSource(schema, taskScope) : workspaceSchedule(schema)
    const titleField = legacy?.titleField && titleFields(schema).includes(legacy.titleField) ? legacy.titleField : source?.titleField
    const style = { label, titleField, colorField, colors: calendarColors(schema, colorField), color: settings.colorByObject === false ? undefined : color }
    if (taskScope) return source ? [{ ...source, ...style,
      excludeRoots: taskScope.startsWith('crm-') && settings.showRoots === false || undefined }] : []
    const result: Source[] = []
    if (source) result.push({ ...source, ...style })
    const deadline = schema.schedule?.deadline
    if (schema.views?.calendarEnabled !== false && deadline && deadline !== source?.startField && calendarFields(schema).includes(deadline)) {
      result.push({ ...style, object: schema.object, revision: schema.revision, startField: deadline })
    }
    return result
  })
  const lists = new Set(sources.map(source => source.taskScope))
  for (const source of sources) {
    if (lists.has('crm-' + source.object) && active.some(item =>
      item.schema.object === source.object && item.schema.schedule?.start === source.startField)) source.preferRoot = true
  }
  return sources
}

export function calendarSourceKey(item: CalendarSource) {
  return item.taskScope ?? item.schema.object
}

// Related calendars use the configured option order. Automatic boards must
// follow the server's scalar order when inserting a provisional card.
export function calendarTerms(schema: Schema, sort: RelationTable['sort']) {
  return boardTerms(schema, sort).map(term => {
    const field = schema.fields[term.key]
    const values = field.settings?.options
    if (field.type !== 'enum' || !Array.isArray(values)) return term
    const ordered = values.flatMap((item, index) => {
      if (typeof item === 'string') return [{ key: item, order: index }]
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.key !== 'string') return []
      return [{ key: item.key, order: typeof item.order === 'number' ? item.order : index }]
    }).sort((a, b) => a.order - b.order)
    return { ...term, ranks: Object.fromEntries(ordered.map(({ key }, index) => [key, index])) }
  })
}

const event = z.object({ source: z.int().nonnegative(), allDay: z.boolean(), row: recordRow })
const calendarPage = z.object({
  scope,
  items: event.array(),
  sources: z.array(z.object({ nextCursor: z.string().optional(), total: z.int().nonnegative().optional() })),
})

// Only the mapped pair of civil dates stores the last occupied day.
// Other date pairs and the calendar move API use an exclusive end.
function inclusiveDateEnd(schema: Schema, start: string, end?: string) {
  return !!end && schema.schedule?.start === start && schema.schedule.end === end &&
    schema.fields[start]?.attributes[0]?.kind === 'date'
}

// The presentation endpoint sorts and filters by a local scalar attribute.
// An end field is filtered but need not itself be sortable.
export function calendarFields(schema: Schema, start?: string) {
  return Object.keys(schema.fields).filter(key => {
    const { multiple, attributes, relation } = schema.fields[key]
    if (multiple || relation || attributes.length !== 1 || attributes[0].key !== key) return false
    const { kind, sortable, operators } = attributes[0]
    if (kind !== 'datetime' && kind !== 'date') return false
    return start
      ? key !== start && schema.fields[start]?.attributes[0]?.kind === kind &&
        operators?.includes(inclusiveDateEnd(schema, start, key) ? 'gte' : 'gt') && operators.includes('isNull')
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
  if (schema.views?.calendarEnabled === false) return
  const starts = calendarFields(schema).filter(key => !auditDates.has(key) && !auditDates.has(schema.fields[key].type))
  const mapped = schema.schedule ?? { start: schema.views?.scheduleStartField, end: schema.views?.scheduleEndField,
    duration: schema.views?.scheduleDurationField, allDay: schema.views?.scheduleAllDayField }
  const schedule = mapped.start && starts.includes(mapped.start) ? mapped : undefined
  const startField = schedule?.start ?? Array.from(intervalPairs.keys()).find(key => starts.includes(key))
    ?? starts.find(key => schema.fields[key].update) ?? starts[0]
  if (!startField) return
  const end = schedule ? schedule.end : intervalPairs.get(startField)
  const endField = end && calendarFields(schema, startField).includes(end) ? end : undefined
  const duration = schedule?.duration
  const allDay = schedule?.allDay
  const titles = titleFields(schema)
  const titleField = [schema.titleField, 'name'].find(key => key && titles.includes(key))
  return {
    object: schema.object, revision: schema.revision, startField, titleField,
    endField, inclusiveDateEnd: inclusiveDateEnd(schema, startField, endField),
    durationField: duration && timeFields(schema, startField, 'integer').includes(duration) ? duration : undefined,
    allDayField: allDay && timeFields(schema, startField, 'boolean').includes(allDay) ? allDay : undefined,
  }
}

export function defaultMapping(schema: Schema): Mapping | undefined {
  if (schema.views?.calendarEnabled === false) return
  const preferred = defaultCalendarSource(schema)
  const startField = preferred?.startField ?? calendarFields(schema)[0]
  if (!startField) return
  const endField = preferred?.endField
  const titleField = preferred?.titleField ?? titleFields(schema).find(key => key === schema.titleField || key === 'name')
  return {
    startField, ...endField && { endField }, ...titleField && { titleField },
    ...preferred?.durationField && { durationField: preferred.durationField },
    ...preferred?.allDayField && { allDayField: preferred.allDayField },
  }
}

export function timeFields(schema: Schema, start: string, kind: 'integer' | 'boolean') {
  if (schema.fields[start]?.attributes[0]?.kind !== 'datetime') return []
  return Object.keys(schema.fields).filter(key => {
    const { multiple, relation, attributes } = schema.fields[key]
    return !multiple && !relation && attributes.length === 1 && attributes[0].key === key &&
      attributes[0].kind === kind && attributes[0].operators?.includes(kind === 'integer' ? 'gt' : 'eq')
  })
}

function calendarColors(schema: Schema, colorField?: string) {
  if (colorField) return Object.fromEntries(options(schema.fields[colorField])
    .flatMap(item => item.color ? [[item.key, item.color]] : []))
}

export function configuredSource(schema: Schema, mapping: Mapping): Source | undefined {
  const { startField, endField, titleField, colorField, allDayField, durationField } = mapping
  if (!calendarFields(schema).includes(startField) || endField && !calendarFields(schema, startField).includes(endField) ||
      allDayField && !timeFields(schema, startField, 'boolean').includes(allDayField) ||
      durationField && !timeFields(schema, startField, 'integer').includes(durationField) ||
      titleField && !titleFields(schema).includes(titleField) || colorField && !enumColors(schema).includes(colorField)) return
  return { object: schema.object, revision: schema.revision, ...mapping, colors: calendarColors(schema, colorField),
    inclusiveDateEnd: inclusiveDateEnd(schema, startField, endField) }
}

// Task selections are filtered by their actual schedule on the server.
// Never substitute an audit field or a different calendar mapping here.
export function taskCalendarSource(schema: Schema, taskScope: string, mapping?: Mapping): Source | undefined {
  if (schema.object !== 'Task' || schema.views?.calendarEnabled === false || !taskScopeKey.safeParse(taskScope).success ||
    schema.fields.start?.type !== 'datetime' || schema.fields.end?.type !== 'datetime') return
  const titles = titleFields(schema)
  const titleField = [mapping?.titleField, schema.titleField, 'name'].find(key => key && titles.includes(key))
  const colorField = mapping?.colorField && enumColors(schema).includes(mapping.colorField) ? mapping.colorField : undefined
  return {
    object: schema.object, revision: schema.revision, taskScope, startField: 'start', endField: 'end', titleField,
    durationField: schema.fields.duration?.attributes[0]?.kind === 'integer' ? 'duration' : undefined,
    allDayField: schema.fields.allDay?.attributes[0]?.kind === 'boolean' ? 'allDay' : undefined,
    colorField, colors: calendarColors(schema, colorField),
  }
}

type Stream = { hierarchy?: boolean; index: number; limit: number; cursor?: string; offset?: number }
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
      const { object, startField, endField, titleField, colorField, allDayField, durationField, criteria, membersOf, extraFields, extra, order } = sources[index]
      const fields = [...new Set([...(extraFields ?? extra ?? []), ...(order ?? []).map(term => term.key)])]
      return { object, preferRoot: sources[index].preferRoot, membersOf, startField, endField, titleField, colorField, allDayField, durationField, query: {
        search: criteria?.search, filter: criteria?.filter, cursor, limit, fields, includeAvatar: false, includeCover: false,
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

async function taskWindow(source: Source, { index, limit, offset = 0, hierarchy }: Stream, range: Interval | undefined, csrfToken: string,
  signal?: AbortSignal) {
  const value = taskScopeKey.parse(source.taskScope)
  const selection = value === 'inbox' ? { scope: 'inbox' }
    : value.startsWith('crm-') ? { scope: 'crm', object: value.slice(4), excludeRoots: source.excludeRoots } : { scope: 'list', id: value }
  const fields = [source.startField, source.endField, source.durationField, source.allDayField, source.titleField, source.colorField]
    .filter(field => field !== undefined)
  if (hierarchy) fields.push('parentTask')
  const body = { ...selection, ...source.criteria, fields, limit, offset, from: range?.start.toISOString(), to: range?.end.toISOString() }
  const result = taskPage.parse(await request('tasks/query', { method: 'POST', body, csrfToken }, signal))
  if (result.nextOffset !== undefined && result.nextOffset <= offset) throw new RecordRequestError(409)
  const key = source.allDayField
  const items = result.items.map(row => ({ source: index, row,
    allDay: !!key && row.ruleStates?.[key]?.visible !== false && row.values[key] === true }))
  return { items, next: result.nextOffset === undefined ? undefined : { index, limit, hierarchy, offset: result.nextOffset } }
}

// Backlog streams keep the same indices as the grid, but only the main
// schedule participates. An empty deadline is not an unscheduled record.
export function backlogStreams(sources: Source[], schemas: Schema[]): Stream[] {
  return calendarStreams(sources).filter(({ index }) => {
    const source = sources[index]
    const schema = schemas.find(item => item.object === source.object)
    if (!schema || !schema.fields[source.startField]?.attributes[0]?.operators?.includes('isNull')) return false
    return source.taskScope || source.object === 'Task' && source.startField === 'start' || source.startField === (schema.schedule?.start ?? schema.views?.scheduleStartField)
  }).map(stream => {
    const source = sources[stream.index]
    const hierarchy = source.object === 'Task' && !!schemas.find(schema => schema.object === source.object)?.fields.parentTask
    return { ...stream, hierarchy }
  })
}

export async function loadBacklog(sources: Source[], streams: Stream[], csrfToken: string, signal: AbortSignal) {
  const results = await Promise.all(streams.slice(0, batchSize).map(async stream => {
    const { index, limit, cursor } = stream
    const source = sources[index]
    const missing = { field: source.startField, op: 'isNull' }
    const filter = source.criteria?.filter ? { op: 'and', args: [source.criteria.filter, missing] } : missing
    if (source.taskScope) {
      // Keep the owning record in the queue and omit its mirrored root.
      const excludeRoots = source.excludeRoots || sources.some(owner => owner.preferRoot && source.taskScope === 'crm-' + owner.object)
      return taskWindow({ ...source, excludeRoots, criteria: { ...source.criteria, filter } }, stream, undefined, csrfToken, signal)
    }
    const fields = [stream.hierarchy ? 'parentTask' : undefined, source.titleField, source.startField, source.endField, source.durationField, source.allDayField]
      .filter(field => field !== undefined)
    const result = await queryRecords(source.object, { ...source.criteria, filter, fields, limit, cursor, includeAvatar: false, includeCover: false }, csrfToken, signal)
    return { items: result.items.map(row => ({ source: index, row, allDay: false })),
      next: result.nextCursor ? { index, limit, cursor: result.nextCursor } : undefined }
  }))
  return { scope: undefined, items: results.flatMap(result => result.items),
    next: [...streams.slice(batchSize), ...results.flatMap(result => result.next ? [result.next] : [])] }
}

export async function loadCalendar(source: Source, range: Interval, csrfToken: string, cursor?: string | number, signal?: AbortSignal) {
  if (source.taskScope) {
    if (typeof cursor === 'string') throw new RecordRequestError(400)
    const result = await taskWindow(source, { index: 0, limit: pageSize, offset: cursor }, range, csrfToken, signal)
    return { scope: undefined, items: result.items, nextCursor: result.next?.offset }
  }
  if (typeof cursor === 'number') throw new RecordRequestError(400)
  const result = await batch([source], [{ index: 0, cursor, limit: pageSize }], range, csrfToken, signal)
  return { scope: result.scope, items: result.items, ...result.sources[0] }
}

// Keep each cursor paired with its original mapping and page limit. Its
// response index is local to the current batch, not the workspace selection.
export async function loadCalendarStreams(sources: Source[], streams: Stream[], range: Interval, csrfToken: string,
  signal?: AbortSignal, previous?: z.infer<typeof scope>) {
  if (!streams.length) throw new RecordRequestError(400)
  const selected = streams.slice(0, pageSize)
  const pending = selected.filter(stream => !sources[stream.index].taskScope)
  const tasks = selected.filter(stream => sources[stream.index].taskScope)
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
  // Unlike presentation pages, task pages have an offset and no journal cursor.
  for (let offset = 0; offset < tasks.length; offset += batchSize) {
    const results = await Promise.all(tasks.slice(offset, offset + batchSize).map(stream =>
      taskWindow(sources[stream.index], stream, range, csrfToken, signal)))
    for (const result of results) {
      items.push(...result.items)
      if (result.next) next.push(result.next)
    }
  }
  return { scope: current && { ...current, objects: Array.from(objects) }, items, next }
}

export function calendarEntry(source: Source, { row, allDay }: z.infer<typeof event>, zone = systemZone) {
  const value = (key?: string) => key && row.ruleStates?.[key]?.visible !== false ? row.values[key] : undefined
  const start = value(source.startField)
  if (typeof start !== 'string') return
  // A mapped whole-day timestamp still uses instants on the wire. Only a
  // date-only source can be decoded and written as a plain calendar date.
  const civil = allDay && !source.allDayField
  const date = civil ? startOfDay(start, zone) : parseISO(start)
  const finish = value(source.endField)
  const seconds = value(source.durationField)
  let end: Date
  let point = false
  if (typeof finish === 'string' && finish) {
    end = civil ? startOfDay(finish, zone, source.inclusiveDateEnd ? 1 : 0) : parseISO(finish)
  } else if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0) {
    if (allDay && seconds % 86400 === 0) {
      try {
        end = new Date(Temporal.Instant.from(start).toZonedDateTimeISO(zone).add({ days: seconds / 86400 }).epochMilliseconds)
      } catch {
        // An arbitrary integer mapping can exceed the calendar's representable dates.
        return
      }
    } else {
      end = new Date(date.getTime() + seconds * 1000)
    }
  } else {
    point = true
    end = allDay ? startOfDay(localDay(date, zone), zone, 1) : addHours(date, 1)
  }
  if (!(date < end)) return
  const label = value(source.titleField)
  const title = typeof label === 'string' && label || source.label || source.object
  const key = value(source.colorField)
  const color = paint(source.color ?? (typeof key === 'string' ? source.colors?.[key] : undefined))?.backgroundColor
  return { id: row.id, version: row.version, title, date, end, allDay, point, color }
}

type Entry = NonNullable<ReturnType<typeof calendarEntry>>

export type EventPage = Pick<Awaited<ReturnType<typeof loadCalendarStreams>>, 'items' | 'scope'>
export function workspaceEntries(sources: Source[], pages: EventPage[], zone = systemZone,
  describe?: (source: Source, row: z.infer<typeof recordRow>, key: string) => string) {
  const entries = new Map<string, { entry: Entry; source: Source; row: z.infer<typeof recordRow> }>()
  for (const page of pages) for (const item of page.items) {
    const source = sources[item.source]
    const entry = calendarEntry(source, item, zone)
    if (!entry) continue
    // A task can be in a list and also linked to more than one CRM object.
    const id = source.taskScope ? 'Task:' + entry.id : item.source + ':' + source.object + ':' + entry.id
    const previous = entries.get(id)
    if (source.taskScope && previous && previous.entry.version >= entry.version) continue
    entries.set(id, { entry: { ...entry, id }, source, row: item.row })
  }
  // The server pages chronologically. Rank all loaded rows together before
  // adding card details so they cannot affect the original title tie-breaker.
  const order = sources.length === 1 && sources[0].order
  return Array.from(entries.values()).sort((a, b) => {
    const start = +a.entry.date - +b.entry.date
    if (!order || !order.length) return start
    return compareTerms(a.row, b.row, order) || start || a.entry.title.localeCompare(b.entry.title) || a.entry.id.localeCompare(b.entry.id)
  }).map(({ entry, source, row }) => {
    if (source.extra && describe) {
      const values = source.extra.map(key => row.ruleStates?.[key]?.visible === false ? '' : describe(source, row, key))
      entry.title = [entry.title, ...values].filter(Boolean).join(' · ')
    }
    const states = row.ruleStates
    const fieldsEditable = states?.[source.startField]?.editable !== false &&
      [source.endField, source.durationField].every(key => !key || states?.[key]?.visible !== false && states?.[key]?.editable !== false)
    const flag = source.allDayField
    const canChangeDay = !!flag && states?.[flag]?.visible !== false && states?.[flag]?.editable !== false
    return { ...entry, canChangeDay, source, object: source.object, recordId: row.id, sourceLabel: source.label || source.object, fieldsEditable }
  })
}

export function calendarClick(date: Date, allDay: boolean, minutes: number, zone: string): CalendarRange {
  const end = allDay ? startOfDay(localDay(date, zone), zone, 1) : new Date(+date + minutes * 60000)
  return { date, end, allDay }
}

export function calendarPreset(schema: Schema, source: Source, zone: string, mode: 'create' | 'update' = 'create') {
  const { startField, endField, durationField, allDayField } = source
  const writable = (key: string) => schema.fields[key]?.[mode] && (mode === 'update' || fieldVisible(schema.fields[key], 'create'))
  if (mode === 'create' && !endField && !durationField || !writable(startField) || endField && !writable(endField) ||
      durationField && !writable(durationField)) return
  const civil = schema.fields[startField].attributes[0].kind === 'date'
  return ({ date, end, allDay }: CalendarRange): RecordValues | undefined => {
    if (civil) {
      if (!allDay) return
      if (!endField) return { [startField]: localDay(date, zone) }
      const last = Temporal.PlainDate.from(localDay(end, zone))
      return { [startField]: localDay(date, zone), [endField]: source.inclusiveDateEnd ? last.subtract({ days: 1 }).toString() : last.toString() }
    }
    // A whole day with duration alone counts civil days. A complete schedule stores elapsed
    // seconds between the two instants, including clock changes.
    if (allDay && allDayField && !writable(allDayField)) return
    const seconds = allDay && allDayField && !endField
      ? Temporal.PlainDate.from(localDay(date, zone)).until(localDay(end, zone)).days * 86400
      : (+end - +date) / 1000
    return {
      [startField]: date.toISOString(),
      ...endField && { [endField]: end.toISOString() },
      ...durationField && { [durationField]: seconds },
      ...allDayField && writable(allDayField) && { [allDayField]: allDay },
    }
  }
}

export function calendarMove(source: Source, item: Entry, range: CalendarRange, zone = systemZone) {
  const encode = (date: Date) => item.allDay && !source.allDayField ? localDay(date, zone) : date.toISOString()
  return {
    object: source.object, id: item.id, version: item.version, startField: source.startField, start: encode(range.date),
    ...(!item.point && (source.endField || source.durationField) ? {
      end: encode(range.end),
      ...source.endField && { endField: source.endField },
      ...source.durationField && { durationField: source.durationField, ...item.allDay && { dayZone: zone } },
    } : {}),
  }
}

export function instants(range: Interval) {
  return { start: range.start.toISOString(), end: range.end.toISOString() }
}

export async function resourcePage(range: Interval, resourceIds: string[], csrfToken: string, cursor?: string, signal?: AbortSignal) {
  const body = { ...instants(range), resourceIds, cursor, limit: 200 }
  return page.parse(await request('planning/calendar', { method: 'POST', body, csrfToken }, signal))
}
