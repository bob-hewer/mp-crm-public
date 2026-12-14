import { afterEach, expect, it, vi } from 'vitest'
import type { Schema } from './schema'
import { calendarFields, calendarEntry, calendarMove, loadCalendar, reservation, resourcePage } from './calendar-model'

const field = (key: string, type = 'date') => ({
  type, create: true, update: true, multiple: false,
  attributes: [{ key, kind: type, role: 'value', sortable: true, operators: ['lt', 'gte', 'gt'] }],
})
const schema: Schema = {
  object: 'Order', revision: 'v1', maxHops: 2, titleField: 'title',
  fields: { title: field('title', 'text'), starts: field('starts'), ends: field('ends'), createdAt: field('createdAt', 'datetime'),
    details: field('detailsValue'), list: { ...field('list'), multiple: true } },
}
const source = { object: 'Order', startField: 'starts', endField: 'ends', titleField: 'title' }
const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const row = { id, version: 3, values: { title: 'Order 1', starts: '2026-03-08', ends: '2026-03-10' } }
const range = { start: new Date(2026, 2, 1), end: new Date(2026, 3, 1) }

afterEach(() => vi.unstubAllGlobals())

it('selects only sortable local dates with the required filter operators', () => {
  const hidden = { ...field('hidden'), attributes: [{ ...field('hidden').attributes[0], operators: ['eq'] }] }
  expect(calendarFields({ ...schema, fields: { ...schema.fields, hidden } })).toEqual(['starts', 'ends', 'createdAt'])
})

it('queries a half-open local range and follows the current source cursor without an idempotency key', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ scope: { revision: 'v1', acl: 1, cursor: 2, objects: ['Order'] },
      items: [{ row, source: 0, allDay: true }], sources: [{ nextCursor: 'second' }] }))
  vi.stubGlobal('fetch', fetch)
  const result = await loadCalendar(source, range, 'csrf', 'first')
  expect(result.nextCursor).toBe('second')
  expect(result.scope.revision).toBe('v1')
  expect(result.items[0].row).toEqual(row)
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe('/api/web/presentation/calendar')
  expect(init.headers).not.toHaveProperty('Idempotency-Key')
  expect(JSON.parse(String(init.body))).toMatchObject({
    from: '2026-03-01', to: '2026-04-01', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sources: [{ ...source, query: { cursor: 'first', fields: [] } }],
  })
})

it('preserves local days on a move and omits the visual fallback end of a point', () => {
  const item = calendarEntry(source, { row, source: 0, allDay: true })
  expect(item).toMatchObject({ date: new Date(2026, 2, 8), end: new Date(2026, 2, 10), title: 'Order 1' })
  const move = { date: new Date(2026, 2, 9), end: new Date(2026, 2, 11), allDay: true }
  expect(calendarMove(source, item!, move)).toEqual({ object: 'Order', id, version: 3, startField: 'starts',
    endField: 'ends', start: '2026-03-09', end: '2026-03-11' })
  const point = calendarEntry(source, { row: { ...row, values: { starts: '2026-03-08' } }, source: 0, allDay: true })
  expect(calendarMove(source, point!, move)).toEqual({ object: 'Order', id, version: 3, startField: 'starts', start: '2026-03-09' })
})

it('sends exact instants and versions for every allocation and attached task', () => {
  const task = { ...row, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cd', version: 8 }
  const span = { start: new Date('2026-03-01T10:00:00+03:00'), end: new Date('2026-03-01T11:00:00+03:00') }
  expect(reservation('Session', span, [row], 2, task)).toEqual({
    name: 'Session', start: '2026-03-01T07:00:00.000Z', end: '2026-03-01T08:00:00.000Z',
    allocations: [{ resourceId: id, quantity: 2, resourceVersion: 3 }], taskId: task.id, taskVersion: 8,
  })
})

it('reads resource occupancy in the same interval using its own continuation', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ items: [row], nextCursor: 'more' }))
  vi.stubGlobal('fetch', fetch)
  await expect(resourcePage(range, [id], 'token', 'after')).resolves.toMatchObject({ items: [row], nextCursor: 'more' })
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe('/api/web/planning/calendar')
  expect(JSON.parse(String(init.body))).toMatchObject({
    start: range.start.toISOString(), end: range.end.toISOString(), resourceIds: [id], cursor: 'after',
  })
})
