import { afterEach, expect, it, vi } from 'vitest'
import { bookingInstant, bookingWindows, editAllocations, reservation } from './booking-model'

const start = new Date('2026-03-01T10:00:00+03:00')
const end = new Date('2026-03-01T11:00:00+03:00')
const range = { start, end }
const person = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cd', version: 3,
  values: { name: 'Anna', kind: 'person', contactId: 'aa99bbff-c2c0-436f-a374-11aed5b95fff' },
  relationAccess: { contact: { canOpen: true } } }
const room = { id: 'd4e3ed66-8542-4c64-9a7a-f895394652e3', version: 6, values: { name: 'Hall', kind: 'place' } }
const task = { id: 'dfd75277-6b16-429d-aa85-0ed4b8aa6315', version: 8, values: {} }
const appointment = { id: 'a7d05220-15d7-4b9e-8524-6a5386f0f9f8', version: 5, values: {} }
const allocations = [{ resource: person, quantity: '2' },
  { resource: room, quantity: '1', window: { start: new Date(+start + 1800000), end } }]
afterEach(() => vi.unstubAllGlobals())

it('preserves the full allocation set and versions, per-resource intervals and a full-time performer on replacement', () => {
  expect(reservation('Session', range, allocations, task, person.id, appointment, 'in_progress')).toEqual({
    name: 'Session', start: '2026-03-01T07:00:00.000Z', end: '2026-03-01T08:00:00.000Z',
    allocations: [
      { resourceId: person.id, quantity: 2, resourceVersion: 3 },
      { resourceId: room.id, quantity: 1, resourceVersion: 6, window: { start: '2026-03-01T07:30:00.000Z', end: end.toISOString() } },
    ], taskId: task.id, taskVersion: 8, performerId: person.id, taskStatus: 'in_progress', id: appointment.id, version: 5,
  })
  expect(reservation('A', range, allocations, task, room.id)).toBeUndefined()
  expect(reservation('A', range, allocations, undefined, person.id)).toBeUndefined()
  expect(reservation('A', range, [allocations[1], allocations[1]])).toBeUndefined()
  expect(reservation('A', range, [{ resource: person, quantity: '0' }])).toBeUndefined()
  expect(reservation('A', range, [{ resource: person, quantity: '1', window: { start, end: new Date(+end + 1) } }])).toBeUndefined()
})

it('resolves wall times in the selected zone and rejects nonexistent and ambiguous clocks except an unchanged stored instant', () => {
  expect(bookingInstant('2026-03-01 10:00', 'Europe/Moscow')).toEqual(start)
  expect(bookingInstant('2026-03-08 02:15', 'America/New_York')).toBeUndefined()
  expect(bookingInstant('2026-11-01 01:15', 'America/New_York')).toBeUndefined()
  const stored = new Date('2026-11-01T06:15:12Z')
  expect(bookingInstant('2026-11-01 01:15', 'America/New_York', stored)).toEqual(stored)
})

it('intersects feasible start offsets, keeping a shorter allocation relative to the full booking', async () => {
  const calls: object[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(body)
    if (body.durationSeconds === 3600) return Response.json([{ start: start.toISOString(), end: new Date(+end + 7200000).toISOString() }])
    return Response.json([{ start: end.toISOString(), end: new Date(+end + 1800000).toISOString() }])
  }))
  const body = reservation('A', range, allocations)!
  expect(await bookingWindows(body, 'token')).toEqual([1800000])
  expect(calls).toHaveLength(2)
})

it('loads every booking allocation and refuses a partial projection before editing', async () => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    expect(body.filter).toEqual({ op: 'has', field: 'booking', value: appointment.id })
    const row = { ...task, values: { start: start.toISOString(), end: end.toISOString(), quantity: 1, bookingId: appointment.id,
      resourceId: person.id }, relationAccess: { resource: { canOpen: true } } }
    return Response.json(body.cursor ? { items: [{ ...row, id: room.id, values: { ...row.values, resourceId: null } }] } :
      { items: [row], nextCursor: 'next' })
  })
  vi.stubGlobal('fetch', fetcher)
  await expect(editAllocations(appointment.id, 'token', new AbortController().signal)).rejects.toMatchObject({ status: 403 })
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('disables synchronization explicitly when editing a booking with a performer', () => {
  const linked = { ...appointment, values: { performerId: person.id } }
  const command = reservation('Session', range, allocations, task, undefined, linked)
  expect(command).toHaveProperty('keepAssignee', true)
  expect(command).not.toHaveProperty('performerId')
  expect(reservation('Session', range, allocations, task, undefined, appointment)).not.toHaveProperty('keepAssignee')
})
