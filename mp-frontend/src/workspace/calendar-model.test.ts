import { calendarTargets } from './calendar-creation'
import { afterEach, expect, it, vi } from 'vitest'
import type { Schema } from './schema'
import { reservation } from './booking-model'
import {
  calendarFields, calendarEntry, calendarMove, calendarPreset, calendarStreams, calendarTerms, canCalendar, defaultCalendarSource, defaultMapping, loadCalendar,
  loadCalendarStreams, resourcePage, workspaceEntries, configuredSource, calendarDisplay, globalCalendar,
  calendarSourceKey, taskCalendarSource, workspaceSources,
} from './calendar-model'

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

it('keeps mapped datetime events on whole local days across a clock change, including moves', () => {
  const zone = 'America/New_York'
  const mapping = { ...source, durationField: 'seconds', allDayField: 'wholeDay' }
  const whole = { ...row, values: { starts: '2026-03-08T05:00:00Z', seconds: 86400, wholeDay: true } }
  const item = calendarEntry(mapping, { source: 0, row: whole, allDay: true }, zone)
  expect(item).toMatchObject({ date: new Date('2026-03-08T05:00Z'), end: new Date('2026-03-09T04:00Z'), allDay: true, point: false })
  expect(calendarMove(mapping, item!, { date: item!.date, end: item!.end, allDay: true }, zone)).toMatchObject({
    start: '2026-03-08T05:00:00.000Z', end: '2026-03-09T04:00:00.000Z', durationField: 'seconds', dayZone: zone,
  })
  const timed = { ...whole, values: { ...whole.values, wholeDay: false, seconds: 1800 } }
  expect(calendarEntry(mapping, { source: 0, row: timed, allDay: false }, zone)?.end).toEqual(new Date('2026-03-08T05:30Z'))
  const explicit = { ...timed, values: { ...timed.values, ends: '2026-03-08T05:15:00Z' } }
  expect(calendarEntry(mapping, { source: 0, row: explicit, allDay: false }, zone)?.end).toEqual(new Date('2026-03-08T05:15Z'))
  const hidden = { ...timed, ruleStates: { seconds: { visible: false } } }
  expect(calendarEntry(mapping, { source: 0, row: hidden, allDay: false }, zone)?.point).toBe(true)
})

it('converts only the mapped inclusive date end to an exclusive calendar boundary, including the move payload', () => {
  const zone = 'America/New_York'
  const ends = field('ends')
  ends.attributes[0].operators = ['gte', 'isNull']
  const model = { ...schema, schedule: { start: 'starts', end: 'ends' }, fields: { ...schema.fields, ends } }
  const mapping = configuredSource(model, defaultMapping(model)!)
  expect(mapping).toMatchObject({ startField: 'starts', endField: 'ends', inclusiveDateEnd: true })
  expect(defaultCalendarSource(model)?.inclusiveDateEnd).toBe(true)
  const sameDay = { ...row, values: { ...row.values, ends: row.values.starts } }
  const event = { source: 0, row: sameDay, allDay: true }
  const item = calendarEntry(mapping!, event, zone)
  expect(item).toMatchObject({ date: new Date('2026-03-08T05:00Z'), end: new Date('2026-03-09T04:00Z'), point: false })
  expect(calendarMove(mapping!, item!, { date: item!.date, end: item!.end, allDay: true }, zone)).toMatchObject({
    start: '2026-03-08', end: '2026-03-09',
  })
  expect(calendarEntry(source, event, zone)).toBeUndefined()
  expect(calendarFields({ ...model, schedule: undefined }, 'starts')).not.toContain('ends')
})

it('keeps the same all-day selection across date, instant and duration calendars on a short day', () => {
  const zone = 'America/New_York'
  const selection = { date: new Date('2026-03-08T05:00Z'), end: new Date('2026-03-09T04:00Z'), allDay: true }
  expect(calendarPreset(schema, { ...source, inclusiveDateEnd: true }, zone)?.(selection))
    .toEqual({ starts: '2026-03-08', ends: '2026-03-08' })
  const model = { ...schema, fields: { starts: field('starts', 'datetime'), ends: field('ends', 'datetime'),
    seconds: field('seconds', 'integer'), day: field('day', 'boolean') } }
  const schedule = { ...source, durationField: 'seconds', allDayField: 'day' }
  expect(calendarPreset(model, schedule, zone)?.(selection)).toEqual({
    starts: '2026-03-08T05:00:00.000Z', ends: '2026-03-09T04:00:00.000Z', seconds: 82800, day: true,
  })
  expect(calendarPreset(model, { ...schedule, endField: undefined }, zone)?.(selection))
    .toEqual({ starts: '2026-03-08T05:00:00.000Z', seconds: 86400, day: true })
})

it('selects only sortable local dates with the required filter operators', () => {
  const hidden = { ...field('hidden'), attributes: [{ ...field('hidden').attributes[0], operators: ['eq'] }] }
  expect(calendarFields({ ...schema, fields: { ...schema.fields, hidden } })).toEqual(['starts', 'ends', 'createdAt'])
})

it('shares the object schedule with the global calendar and keeps a personal mapping separate', () => {
  const driver = (key: string, type: string, kind = type) => ({
    ...field(key, type), attributes: [{ ...field(key).attributes[0], kind, operators: ['eq', 'gt', 'lt', 'gte', 'isNull'] }],
  })
  const views = { calendarEnabled: true, scheduleStartField: 'from', scheduleEndField: 'until',
    scheduleDurationField: 'seconds', scheduleAllDayField: 'day' }
  const model = { ...schema, views, fields: {
    ...schema.fields, from: driver('from', 'datetime'), until: driver('until', 'datetime'),
    seconds: driver('seconds', 'duration', 'integer'), day: driver('day', 'boolean'),
  } }
  const expected = { startField: 'from', endField: 'until', titleField: 'title', durationField: 'seconds', allDayField: 'day' }
  expect(defaultMapping(model)).toEqual(expected)
  expect(defaultCalendarSource(model)).toMatchObject(expected)
  expect(configuredSource(model, { startField: 'starts' })).toMatchObject({ startField: 'starts' })
  const disabled = { ...model, views: { ...views, calendarEnabled: false } }
  expect(canCalendar(disabled)).toBe(false)
  expect(defaultMapping(disabled)).toBeUndefined()
  expect(defaultCalendarSource(disabled)).toBeUndefined()
})

it('allows explicit point mappings, and rejects stale fields, invalid hours and resource IDs in global options', () => {
  const mapping = { startField: 'ends', titleField: 'title' }
  expect(configuredSource(schema, mapping)).toMatchObject({ object: 'Order', startField: 'ends' })
  expect(configuredSource(schema, { ...mapping, startField: 'removed' })).toBeUndefined()
  expect(configuredSource(schema, { ...mapping, endField: 'createdAt' })).toBeUndefined()
  expect(configuredSource(schema, { ...mapping, titleField: 'starts' })).toBeUndefined()
  expect(configuredSource(schema, { ...mapping, colorField: 'title' })).toBeUndefined()
  const display = { period: 'day', startHour: 10, endHour: 10 }
  expect(calendarDisplay.safeParse(display).success).toBe(false)
  for (const allDayHeight of [23, 24, 120.5, 600, 601]) {
    expect(calendarDisplay.safeParse({ ...display, endHour: 24, allDayHeight }).success).toBe([24, 600].includes(allDayHeight))
  }
  expect(globalCalendar.safeParse({ hidden: ['Order'], objects: { Order: mapping },
    display: { ...display, endHour: 24 } }).success).toBe(true)
  expect(globalCalendar.safeParse({ resources: [id] }).success).toBe(false)
})

it('keeps Inbox, task lists and CRM scopes independent in filters, paging and moves', async () => {
  const task = { ...schema, object: 'Task', titleField: 'name', fields: {
    name: field('name', 'text'), start: field('start', 'datetime'), end: field('end', 'datetime'),
    duration: field('duration', 'integer'), allDay: field('allDay', 'boolean'),
  } }
  const hidden = [{ schema, label: 'Order' }, { schema: task, label: 'List', taskScope: id },
    { schema: task, label: 'Orders', taskScope: 'crm-Order' }].map(calendarSourceKey)
  expect(globalCalendar.parse({ hidden }).hidden).toEqual(['Order', id, 'crm-Order'])
  expect(globalCalendar.safeParse({ hidden: ['crm-'] }).success).toBe(false)
  expect(globalCalendar.parse({ hidden: ['inbox'] }).hidden).toEqual(['inbox'])
  expect(taskCalendarSource(task, 'mine')).toBeUndefined()
  const inbox = { ...taskCalendarSource(task, 'inbox')!, label: 'Inbox' }
  expect(taskCalendarSource({ ...task, fields: { start: task.fields.start } }, id)).toBeUndefined()
  const list = { ...taskCalendarSource(task, id)!, label: 'List' }
  const criteria = { filter: { field: 'allDay', op: 'eq', value: true }, search: 'Private' }
  const crm = { ...taskCalendarSource(task, 'crm-Order')!, label: 'Orders', criteria }
  const sources = [list, source, crm, inbox]
  const calls: object[] = []
  const values = { name: 'Private', start: '2026-03-08T00:00:00Z', duration: 86400, allDay: true }
  const item = { ...row, values, ruleStates: { name: { visible: false } } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('presentation/calendar')) {
      expect(body.sources.map((s: { object: string }) => s.object)).toEqual(['Order'])
      return Response.json({ scope: { revision: 'v1', acl: 1, cursor: 9, objects: ['Order'] },
        items: [{ row, source: 0, allDay: true }], sources: [{}] })
    }
    expect(url).toBe('/api/web/tasks/query')
    calls.push(body)
    return Response.json({ items: [item], nextOffset: body.scope === 'crm' && !body.offset ? 1 : undefined })
  }))
  const first = await loadCalendarStreams(sources, calendarStreams(sources), range, 'csrf')
  const second = await loadCalendarStreams(sources, first.next, range, 'csrf', undefined, first.scope)
  const span = { from: range.start.toISOString(), to: range.end.toISOString(), limit: 50,
    fields: ['start', 'end', 'duration', 'allDay', 'name'] }
  expect(calls).toEqual([{ scope: 'list', id, offset: 0, ...span },
    { scope: 'crm', object: 'Order', offset: 0, ...criteria, ...span }, { scope: 'inbox', offset: 0, ...span },
    { scope: 'crm', object: 'Order', offset: 1, ...criteria, ...span }])
  expect(second.scope).toEqual(first.scope)
  const entries = workspaceEntries(sources, [first, second], 'UTC')
  expect(entries).toHaveLength(2)
  const event = entries.find(entry => entry.object === 'Task')!
  expect(event).toMatchObject({ title: 'List', sourceLabel: 'List', recordId: id, allDay: true })
  expect(calendarMove(list, { ...event, id: event.recordId }, event, 'UTC')).toMatchObject({
    object: 'Task', id, version: 3, endField: 'end', durationField: 'duration', dayZone: 'UTC',
  })
})

it('queries a half-open local range and follows the current source cursor without an idempotency key', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ scope: { revision: 'v1', acl: 1, cursor: 2, objects: ['Order'] },
      items: [{ row, source: 0, allDay: true }], sources: [{ nextCursor: 'second' }] }))
  vi.stubGlobal('fetch', fetch)
  const result = await loadCalendar(source, range, 'csrf', 'first')
  expect(result.nextCursor).toBe('second')
  expect(result.scope?.revision).toBe('v1')
  expect(result.items[0].row).toEqual(row)
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe('/api/web/presentation/calendar')
  expect(init.headers).not.toHaveProperty('Idempotency-Key')
  expect(JSON.parse(String(init.body))).toMatchObject({
    from: '2026-03-01', to: '2026-04-01', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sources: [{ ...source, query: { cursor: 'first', fields: [] } }],
  })
})

it('keeps the active criteria and color mapping on every page, without sending local presentation data', async () => {
  const criteria = { filter: { field: 'title', op: 'eq', value: 'Visit' }, search: 'team' }
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ scope: { revision: 'v1', acl: 1, cursor: 2, objects: ['Order'] }, items: [], sources: [{}] }))
  vi.stubGlobal('fetch', fetch)
  await loadCalendar({ ...source, criteria, colorField: 'stage', colors: { won: '#abcdef' } }, range, 'csrf', 'more')
  expect(JSON.parse(String(fetch.mock.calls[0][1].body)).sources).toEqual([{ ...source, colorField: 'stage',
    query: { ...criteria, fields: [], includeAvatar: false, includeCover: false, cursor: 'more', limit: 200 } }])
})

it('checks field visibility before turning calendar values into a title, time or enum color', () => {
  const mapping = { ...source, colorField: 'stage', colors: { won: '#abcdef' }, label: 'Order' }
  const full = { ...row, values: { ...row.values, stage: 'won' } }
  const event = { row: full, source: 0, allDay: true }
  expect(calendarEntry(mapping, event)).toMatchObject({ title: 'Order 1', color: '#abcdef' })
  const hidden = { visible: false }
  const masked = calendarEntry(mapping, { ...event, row: { ...full, ruleStates: { stage: hidden, title: hidden } } })
  expect(masked?.title).toEqual('Order')
  expect(masked?.color).toBeUndefined()
  expect(calendarEntry(mapping, { ...event, row: { ...full, ruleStates: { starts: hidden } } })).toBeUndefined()
})

it('orders related events across loaded pages, with hidden values last and ties by start, original title and id', () => {
  const fee = { ...field('feeValue', 'decimal'), type: 'currency' }
  const model = { ...schema, fields: { ...schema.fields, fee } }
  const order = calendarTerms(model, [{ field: 'feeValue', desc: true }])
  const related = { ...source, extra: ['label'], order }
  const scope = { revision: 'v1', acl: 1, cursor: 1, objects: ['Order'] }
  function event(number: number, title: string, starts: string, feeValue: string | null, hidden = false) {
    return { source: 0, allDay: true, row: { id: id.slice(0, -1) + number, version: 1, values: { title, starts, feeValue },
      ruleStates: hidden ? { fee: { visible: false } } : undefined } }
  }
  const pages = [
    { scope, items: [event(1, 'A', '2026-03-01', '100', true), event(2, 'Z', '2026-03-04', '8'),
      event(4, 'C', '2026-03-04', '8.0'), event(6, 'Early', '2026-03-03', '8')] },
    { scope, items: [event(3, 'C', '2026-03-04', '8'), event(5, 'D', '2026-03-05', '8.000000000000000001'),
      event(7, 'B', '2026-03-01', null)] },
  ]
  const entries = workspaceEntries([related], pages, 'UTC', (_, row) => row.id.endsWith('3') ? 'Z' : 'A')
  expect(entries.map(item => item.recordId.at(-1))).toEqual(['5', '6', '3', '4', '2', '1', '7'])
  expect(entries[2].title).toEqual('C · Z')
  expect(workspaceEntries([source], pages).map(item => item.recordId.at(-1))).toEqual(['1', '7', '6', '2', '4', '3', '5'])
})

it('uses the saved option order for related calendar events and a secondary sort within each option', () => {
  const stage = { ...field('stage', 'text'), type: 'enum', settings: {
    options: [{ key: 'alpha', order: 2 }, { key: 'zeta', order: 1 }],
  } }
  const model = { ...schema, fields: { ...schema.fields, stage } }
  const order = calendarTerms(model, [{ field: 'stage' }, { field: 'title', desc: true }])
  const items = ['alpha', 'other', 'zeta', 'zeta'].map((stage, index) => ({ source: 0, allDay: true,
    row: { ...row, id: id.slice(0, -1) + index, values: { ...row.values, stage, title: 'Order ' + index } } }))
  const scope = { revision: 'v1', acl: 1, cursor: 1, objects: ['Order'] }
  expect(workspaceEntries([{ ...source, order }], [{ scope, items }]).map(item => item.title))
    .toEqual(['Order 3', 'Order 2', 'Order 0', 'Order 1'])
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
  expect(reservation('Session', span, [{ resource: row, quantity: '2' }], task)).toEqual({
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

it('chooses a business interval, ignores audit dates and requires an authorized end and title', () => {
  const end = field('end', 'datetime')
  end.attributes[0].operators.push('isNull')
  const fields = { createdAt: field('createdAt', 'datetime'), updatedAt: field('updatedAt') }
  expect(defaultCalendarSource({ ...schema, fields })).toBeUndefined()
  expect(defaultCalendarSource({ ...schema, fields: { ...schema.fields, end, start: field('start', 'datetime') } }))
    .toMatchObject({ object: 'Order', startField: 'start', endField: 'end', titleField: 'title', revision: 'v1' })
  const fallback = defaultCalendarSource({ ...schema, fields: { ...fields, start: field('start'), end } })
  expect(fallback?.startField).toBe('start')
  expect(fallback?.endField).toBeUndefined()
  expect(fallback?.titleField).toBeUndefined()
})

it('batches over sixteen sources, budgets 200 records, and translates per-source continuations and identities', async () => {
  const sources = Array.from({ length: 17 }, (_, index) =>
    ({ ...source, object: 'Object' + index, label: 'Label ' + index, revision: 'v1' }))
  const calls: { object: string; label?: string; revision?: string; query: { cursor?: string; limit: number } }[][] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const { sources: batch } = JSON.parse(String(init.body))
    calls.push(batch)
    const page = calls.length
    return Response.json({
      scope: { revision: 'v1', acl: 1, cursor: 9 - page, objects: batch.map((s: { object: string }) => s.object) },
      items: [{ row: { ...row, version: page }, source: 0, allDay: true }],
      sources: batch.map((_: unknown, i: number) => i === 0 && page === 2 ? { nextCursor: 'after' } : {}),
    })
  }))
  const first = await loadCalendarStreams(sources, calendarStreams(sources), range, 'csrf')
  expect(calls.map(call => call.length)).toEqual([16, 1])
  expect(calls.flat().reduce((sum, s) => sum + s.query.limit, 0)).toBeLessThanOrEqual(200)
  expect(calls.flat().every(s => !('label' in s) && !('revision' in s))).toBe(true)
  expect(first.scope?.objects).toEqual(sources.map(s => s.object))
  expect(first.scope?.cursor).toBe(7)
  const second = await loadCalendarStreams(sources, first.next, range, 'csrf')
  expect(calls[2]).toMatchObject([{ object: 'Object16', query: { cursor: 'after', limit: calls[1][0].query.limit } }])
  expect(second.next).toHaveLength(0)
  const entries = workspaceEntries(sources, [first, second])
  expect(entries.map(item => item.id)).toHaveLength(2)
  expect(entries[0].id).not.toEqual(entries[1].id)
  expect(entries.find(item => item.object === 'Object16')).toMatchObject({
    version: 3, recordId: id, title: 'Order 1', sourceLabel: 'Label 16',
  })
})

it('does not merge events across changed catalog revisions', async () => {
  const sources = [{ ...source, revision: 'v1' }]
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    scope: { revision: 'v2', acl: 1, cursor: 1, objects: ['Order'] }, items: [], sources: [{}],
  })))
  await expect(loadCalendarStreams(sources, calendarStreams(sources), range, 'csrf')).rejects.toMatchObject({ status: 409 })
})

it('keeps date-only events at midnight in the selected zone when moving across a DST boundary', () => {
  const zone = 'America/New_York'
  const source = { object: 'Task', startField: 'date', endField: 'end' }
  const item = calendarEntry(source, { source: 0, allDay: true,
    row: { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', version: 3, values: { date: '2026-03-08', end: '2026-03-09' } } }, zone)!
  expect(item.date.toISOString()).toBe('2026-03-08T05:00:00.000Z')
  expect(item.end.toISOString()).toBe('2026-03-09T04:00:00.000Z')
  expect(calendarMove(source, item, { date: new Date('2026-03-09T04:00:00Z'),
    end: new Date('2026-03-10T04:00:00Z'), allDay: true }, zone)).toMatchObject({ start: '2026-03-09', end: '2026-03-10' })
})

it('offers global calendar creation only with manual creation enabled and create permission', () => {
  const ends = field('ends')
  ends.attributes[0].operators.push('isNull')
  const sources = [{ schema: { ...schema, schedule: { start: 'starts', end: 'ends' }, fields: { ...schema.fields, ends } }, label: 'Order' }]
  const catalog = { object: 'Order', actions: ['read', 'create'], navigation: false }
  expect(calendarTargets(sources, [catalog], 'UTC').map(item => item.key)).toEqual(['Order'])
  expect(calendarTargets(sources, [{ ...catalog, allowCreateManual: false }], 'UTC')).toEqual([])
  expect(calendarTargets(sources, [{ ...catalog, actions: ['read'] }], 'UTC')).toEqual([])
})

it('pairs only active CRM list schedules and keeps a separate record deadline', () => {
  const owner = { schema: { ...schema, fields: { ...schema.fields, details: field('details') }, schedule: { start: 'starts', deadline: 'details' } }, label: 'Order' }
  const list = { schema: { ...schema, object: 'Task', fields: {
    start: field('start', 'datetime'), end: field('end', 'datetime'),
  } }, label: 'Tasks', taskScope: 'crm-Order' }
  expect(workspaceSources([owner, list], {})).toMatchObject([
    { startField: 'starts', preferRoot: true }, { startField: 'details' }, { taskScope: 'crm-Order' },
  ])
  const legacy = { objects: { Order: { startField: 'details', colorField: 'removed' } }, colorByObject: false }
  expect(workspaceSources([owner, list], legacy)).toEqual(workspaceSources([owner, list], {}))
  const partial = { ...owner, schema: { ...owner.schema, schedule: { deadline: 'details' } } }
  expect(workspaceSources([partial], legacy)).toMatchObject([{ startField: 'details' }])
  expect(workspaceSources([{ ...owner, schema }], {})).toEqual([])
  const hidden = workspaceSources([owner, list], { showRoots: false })
  expect(hidden[0].preferRoot).toBe(true)
  expect(hidden[1].preferRoot).toBeFalsy()
  expect(hidden[2].excludeRoots).toBe(true)
  expect(workspaceSources([owner], {})[0].preferRoot).toBeFalsy()
  const unreadable = { ...list, schema: { ...list.schema, fields: {} } }
  expect(workspaceSources([owner, unreadable], {})[0].preferRoot).toBeFalsy()
})
