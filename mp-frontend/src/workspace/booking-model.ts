import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { getRecord, page, RecordRequestError, request, type RecordRow } from '../records'
import { temporalIssue } from '../ui/calendar-values'
import { instants, type Interval } from './calendar-model'
import { localDateTime } from './field-display'

export type Allocation = { resource: RecordRow; quantity: string; window?: Interval }
export type TaskStatus = 'open' | 'in_progress'
const day = 86400000
const free = z.array(z.object({ start: z.string(), end: z.string() }))

export function isClosedTask(task?: RecordRow) {
  return task?.values.status === 'completed' || task?.values.status === 'cancelled'
}

export function bookingInstant(raw: string, zone: string, current?: Date) {
  if (!raw || temporalIssue('datetime', raw)) return
  if (current && localDateTime(current.toISOString(), zone) === raw) return current
  try {
    const instant = Temporal.PlainDateTime.from(raw).toZonedDateTime(zone, { disambiguation: 'reject' })
    return new Date(instant.epochMilliseconds)
  } catch {
    return
  }
}

export function validQuantity(raw: string) {
  return /^[1-9]\d{0,6}$/.test(raw) && Number(raw) <= 1000000
}

export function validRange({ start, end }: Interval) {
  return start < end && +end - +start <= 366 * day
}

export function eligible({ resource, window }: Allocation, range: Interval) {
  return resource.values.kind === 'person' && !!resource.relationAccess?.contact?.canOpen &&
    typeof resource.values.contactId === 'string' && resource.ruleStates?.contact?.visible !== false &&
    (!window || +window.start === +range.start && +window.end === +range.end)
}

export function reservation(name: string, range: Interval, rows: Allocation[], task?: RecordRow,
  performerId?: string, current?: RecordRow, taskStatus?: TaskStatus) {
  if (!validRange(range) || rows.length < 1 || rows.length > 100 || new Set(rows.map(row => row.resource.id)).size !== rows.length) return
  if (rows.some(({ quantity, window }) => !validQuantity(quantity) ||
    window && (!validRange(window) || window.start < range.start || window.end > range.end))) return
  if (performerId && (!task || !rows.some(row => row.resource.id === performerId && eligible(row, range)))) return
  if (task && (+range.end - +range.start) % 1000) return
  return {
    name: name.trim(), ...instants(range),
    allocations: rows.map(({ resource, quantity, window }) => ({
      resourceId: resource.id, resourceVersion: resource.version, quantity: Number(quantity),
      ...(window ? { window: instants(window) } : {}),
    })),
    ...(task ? { taskId: task.id, taskVersion: task.version } : {}),
    ...(task && taskStatus ? { taskStatus } : {}),
    ...(performerId ? { performerId } : task && current?.values.performerId ? { keepAssignee: true } : {}),
    ...(current ? { id: current.id, version: current.version } : {}),
  }
}

type Reservation = NonNullable<ReturnType<typeof reservation>>
type Offset = { min: number; max: number }

// For each group of allocations with the same window, the server supplies
// maximal free intervals. Intersect the possible shifts of the whole booking
// so every shorter allocation keeps its original offset and duration.
export async function bookingWindows(body: Reservation, csrfToken: string) {
  const horizon = Math.min(7 * day, 366 * day - (Date.parse(body.end) - Date.parse(body.start)))
  let choices: Offset[] = [{ min: 0, max: horizon }]
  const groups = new Map<string, { start: number; end: number; requirements: { resourceId: string; quantity: number }[] }>()
  for (const { resourceId, quantity, window } of body.allocations) {
    const range = window ?? body
    const key = range.start + '/' + range.end
    if (!groups.has(key)) groups.set(key, { start: Date.parse(range.start), end: Date.parse(range.end), requirements: [] })
    groups.get(key)!.requirements.push({ resourceId, quantity })
  }
  for (const { start, end, requirements } of groups.values()) {
    const response = await request('planning/availability', { method: 'POST', csrfToken, body: {
      start: new Date(start).toISOString(), end: new Date(end + horizon).toISOString(), requirements,
      durationSeconds: Math.ceil((end - start) / 1000),
      ...(body.id ? { bookingId: body.id, bookingVersion: body.version } : {}),
    } })
    const windows = free.parse(response)
    const next: Offset[] = []
    let first = 0
    for (const slot of windows) {
      const lower = Date.parse(slot.start) - start
      const upper = Date.parse(slot.end) - end
      while (first < choices.length && choices[first].max < lower) first++
      for (let i = first; i < choices.length && choices[i].min <= upper; i++) {
        const min = Math.ceil(Math.max(choices[i].min, lower) / 60000) * 60000
        const max = Math.min(choices[i].max, upper)
        if (min <= max) next.push({ min, max })
      }
    }
    choices = next
    if (!choices.length) break
  }
  return choices.map(choice => choice.min)
}

export async function relatedRows(object: 'Occupancy' | 'ResourceWorkingHours', field: 'booking' | 'resource',
  id: string, csrfToken: string, signal?: AbortSignal) {
  const result: RecordRow[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const body = { filter: { op: 'has', field, value: id }, cursor, limit: 200, includeAvatar: false, includeCover: false }
    const part = page.parse(await request('records/' + object + '/query', { method: 'POST', csrfToken, body }, signal))
    for (const row of part.items) {
      if (row.values[field + 'Id'] !== id || row.ruleStates?.[field]?.visible === false) throw new RecordRequestError(403)
      result.push(row)
    }
    cursor = part.nextCursor
    if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return result
}

export function projectedRange(row: RecordRow) {
  const { start, end } = row.values
  if (row.ruleStates?.start?.visible === false || row.ruleStates?.end?.visible === false ||
    typeof start !== 'string' || typeof end !== 'string') return
  // Avoid truncating sub-millisecond instants in a replacement request.
  if ([start, end].some(value => /\.\d{3}\d*[1-9]\d*(Z|[+-]\d\d:\d\d)$/.test(value))) return
  const range = { start: new Date(start), end: new Date(end) }
  if (validRange(range)) return range
}

export async function editAllocations(id: string, csrfToken: string, signal?: AbortSignal) {
  const rows = await relatedRows('Occupancy', 'booking', id, csrfToken, signal)
  if (!rows.length || rows.length > 100 || new Set(rows.map(row => row.values.resourceId)).size !== rows.length) {
    throw new RecordRequestError(409)
  }
  const entries = rows.map(row => {
    const { resourceId, quantity } = row.values
    const window = projectedRange(row)
    if (typeof resourceId !== 'string' || !row.relationAccess?.resource?.canOpen || row.ruleStates?.resource?.visible === false ||
      typeof quantity !== 'number' || !validQuantity(String(quantity)) || row.ruleStates?.quantity?.visible === false || !window) {
      throw new RecordRequestError(403)
    }
    return { resourceId, quantity: String(quantity), window }
  })
  const result: Allocation[] = []
  for (let i = 0; i < entries.length; i += 5) {
    const group = await Promise.all(entries.slice(i, i + 5).map(async ({ resourceId, quantity, window }) => ({
      resource: await getRecord('PlanningResource', resourceId, {}, signal), quantity, window,
    })))
    result.push(...group)
  }
  return result
}
