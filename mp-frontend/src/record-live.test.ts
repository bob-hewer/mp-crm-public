import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLiveRecords, type LiveQuery, type LiveRecords, type LiveRecordsOptions } from './record-live'

const order = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const other = '439d64f1-2432-4453-a3ba-911d5c9ca0cd'
const first = { id: order, version: 3, values: { name: 'Album' } }
const second = { id: other, version: 2, values: { name: 'Project' } }
const subscription = { object: 'Order', csrfToken: 'session-one', query: { fields: ['name'] } }
const sockets: Socket[] = []

class Socket {
  sent: unknown[] = []
  close = vi.fn()
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void

  constructor(readonly url: URL) {
    sockets.push(this)
  }

  send(body: string) {
    this.sent.push(JSON.parse(body))
  }

  receive(data: object) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }))
  }

  ready(page = {}) {
    this.onopen?.()
    this.receive({ type: 'ready', selection: 1, cursor: 9, page: { order: [order], items: [first], nextCursor: '', ...page } })
  }

  delta(selection: number, page: object, cursor = 10) {
    this.receive({ type: 'update', selection, cursor, page: { items: [], nextCursor: '', ...page } })
  }
}

function watch(initialProps: LiveRecordsOptions = subscription) {
  return renderHook<LiveRecords, LiveRecordsOptions | null>(options => useLiveRecords(options), { initialProps, reactStrictMode: true })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(async () => {
  cleanup()
  await Promise.resolve()
  expect(fetch).not.toHaveBeenCalled()
  sockets.length = 0
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('shares a same-session subscription and its initial page, closing it only after the last reader leaves', async () => {
  const view = watch()
  const socket = sockets[0]
  expect(socket.url.pathname).toBe('/api/web/live')
  expect(socket.url.search).toBe('')
  expect(socket.url.protocol).toBe(location.protocol === 'https:' ? 'wss:' : 'ws:')
  socket.ready()
  const copy = watch({ ...subscription, query: { fields: ['name'] } })
  expect(sockets).toHaveLength(1)
  expect(socket.sent).toEqual([subscription])
  expect(copy.result.current).toBe(view.result.current)
  view.unmount()
  await Promise.resolve()
  expect(socket.close).not.toHaveBeenCalled()
  copy.unmount()
  await Promise.resolve()
  expect(socket.close).toHaveBeenCalledTimes(1)
})

it('keeps the card while peers and inbox change, discards stale signals and binds focus to the current connection', () => {
  const { result } = watch({ ...subscription, id: order })
  const [socket] = sockets
  socket.ready()
  const rows = result.current.rows
  const report = result.current.discussion!.report
  report('name')
  report('unknown')
  report('')
  expect(socket.sent.slice(1)).toEqual([{ field: 'name' }, { field: '' }])
  const update = { type: 'update', selection: 1, cursor: 9, presence: [{ userId: other, field: 'name' }] }
  socket.receive({ ...update, comments: true, personal: true })
  expect(result.current.rows).toBe(rows)
  expect(result.current.discussion).toMatchObject({ peers: update.presence, comments: 1, personal: 1 })
  socket.receive({ ...update, presence: [] })
  expect(result.current.discussion).toMatchObject({ peers: [], comments: 1, personal: 1 })
  act(() => socket.onclose?.({ code: 1006 }))
  expect(result.current.discussion).toBeUndefined()
  act(() => vi.advanceTimersByTime(501))
  sockets[1].ready()
  socket.receive(update)
  report('name')
  expect(sockets[1].sent).toHaveLength(1)
  expect(result.current.discussion).toMatchObject({ peers: [], comments: 0, personal: 0 })
  result.current.discussion!.report('name')
  expect(sockets[1].sent.at(-1)).toEqual({ field: 'name' })
})

it('keeps per-field card invalidations across consecutive updates without a new card page', () => {
  const { result } = watch({ ...subscription, id: order, query: { fields: ['people', 'lines'] } })
  const [socket] = sockets
  socket.ready()
  const rows = result.current.rows
  socket.receive({ type: 'update', selection: 1, cursor: 10, relations: ['people'] })
  socket.receive({ type: 'update', selection: 1, cursor: 12, relations: ['lines'] })
  socket.receive({ type: 'update', selection: 1, cursor: 13, comments: true })
  expect(result.current.rows).toBe(rows)
  expect(result.current.relationCursors).toEqual(new Map([['people', 10], ['lines', 12]]))
  act(() => socket.onclose?.({ code: 1006 }))
  act(() => vi.advanceTimersByTime(501))
  sockets[1].ready()
  expect(result.current.relationCursors?.size ?? 0).toBe(0)
})

it('replaces equal-version links, rules and related data atomically without disturbing untouched rows', () => {
  const { result } = watch()
  const socket = sockets[0]
  const link = { ...first, values: { ownerId: other, ownerName: 'Alex' }, relatedValues: { 'owner.phone': '+12025550129' },
    relationAccess: { owner: { canOpen: true, avatar: { id: order, width: 32, height: 32 } } },
    ruleStates: { owner: { editable: true } } }
  socket.ready({ order: [order, other], items: [link, second], total: 15, nextCursor: 'more' })
  const stable = result.current.rows[1]
  expect(result.current).toMatchObject({ rows: [link, second], total: 15, nextCursor: 'more' })
  const restricted = { ...first, values: { ownerName: 'Taylor' }, relationAccess: { owner: { canOpen: false } } }
  socket.delta(1, { items: [restricted], order: [other, order] })
  expect(result.current.rows).toEqual([second, restricted])
  expect(result.current.rows[0]).toBe(stable)
  expect(result.current.total).toBeUndefined()
  expect(result.current.nextCursor).toBeUndefined()
  socket.delta(1, { order: [], total: 0 })
  expect(result.current).toMatchObject({ rows: [], total: 0 })
})

it('serializes window queries, consumes unseen deltas and publishes only the latest coherent snapshot', () => {
  const { result, rerender } = watch()
  const socket = sockets[0]
  socket.ready()
  const original = result.current
  const select = (query: LiveQuery) => rerender({ ...subscription, query })
  const intermediate = { fields: ['name', 'price'], offset: 0 }
  select(intermediate)
  select({ fields: [], offset: 20 })
  const target = { ...intermediate, offset: 10, limit: 50, relatedFields: ['owner.name'], sort: [{ field: 'name' }] }
  select(target)
  expect(socket.sent).toEqual([subscription, { query: intermediate }])
  socket.receive({ type: 'update', selection: 1, cursor: 9, presence: [] })
  socket.delta(1, { items: [{ ...first, version: 4 }] })
  socket.delta(2, { extend: [{ id: order, version: 4, values: { price: null } }] })
  expect(socket.sent).toEqual([subscription, { query: intermediate }, { query: target }])
  expect(result.current).toBe(original)
  socket.delta(3, { extend: [{ id: order, version: 4, values: {}, relatedValues: { 'owner.name': null } }] })
  expect(result.current).toMatchObject({ status: 'ready', selection: 3, query: target, rows: [
    { ...first, version: 4, values: { name: 'Album', price: null }, relatedValues: { 'owner.name': null } },
  ] })
  socket.delta(2, { order: [] })
  expect(result.current.rows).toHaveLength(1)
  select({ limit: 50, sort: target.sort, offset: 10, fields: target.fields, relatedFields: target.relatedFields })
  expect(socket.sent).toHaveLength(3)
  expect(sockets).toHaveLength(1)
})

it('returns to an updated A while B is in flight without exposing the intervening insertion', () => {
  const { result, rerender } = watch()
  const socket = sockets[0]
  socket.ready()
  const b = { fields: ['name'], limit: 100 }
  rerender({ ...subscription, query: b })
  const secondReader = watch({ ...subscription, query: b })
  expect(secondReader.result.current.rows).toEqual([])
  secondReader.unmount()
  const updated = { ...first, version: 4, values: { name: 'Updated' } }
  socket.delta(1, { items: [updated] })
  rerender(subscription)
  expect(result.current.rows).toEqual([updated])
  const thirdReader = watch({ ...subscription, query: { fields: ['name'] } })
  expect(thirdReader.result.current.rows).toEqual([updated])
  socket.delta(2, { items: [second], order: [other, order] })
  expect(result.current.rows).toEqual([updated])
  expect(socket.sent).toEqual([subscription, { query: b }, { query: subscription.query }])
  socket.delta(3, { order: [order] })
  expect(result.current).toMatchObject({ rows: [updated], selection: 3 })
})

it('keeps independent windows when only one reader changes its selection', () => {
  const a = watch()
  const b = watch()
  sockets[0].ready()
  b.rerender({ ...subscription, query: { fields: [], offset: 200 } })
  sockets[1].ready({ items: [second], order: [other] })
  expect(a.result.current.rows).toEqual([first])
  expect(b.result.current.rows).toEqual([second])
  expect(sockets[0].sent).toHaveLength(1)
})

it('separates card identities and clears data synchronously on login change and logout', () => {
  const card = { ...subscription, id: order }
  const { result, rerender } = watch(card)
  sockets[0].ready()
  expect(sockets[0].sent).toEqual([card])
  const session = { ...card, csrfToken: 'other-session' }
  rerender(session)
  expect(result.current.rows).toEqual([])
  sockets[1].ready()
  expect(sockets[1].sent).toEqual([session])
  rerender({ ...session, id: other })
  sockets[2].ready({ order: [other], items: [second] })
  sockets[1].delta(1, { order: [] })
  expect(result.current.rows).toEqual([second])
  rerender(null)
  expect(result.current).toEqual({ status: 'idle', rows: [] })
})

it.each(['revoked', 'resync'] as const)('clears %s subscriptions and waits for a new authorized selection', reason => {
  const onReset = vi.fn()
  const { result } = watch({ ...subscription, onReset })
  const socket = sockets[0]
  socket.ready()
  socket.receive({ type: reason, cursor: 0, presence: [] })
  socket.delta(1, { items: [first] })
  act(() => vi.advanceTimersByTime(60000))
  expect(socket.close).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(1)
  expect(result.current).toEqual({ status: reason, rows: [] })
  expect(onReset).toHaveBeenCalledWith(reason)
})

it('reconnects with the latest query, ignores old sockets and cancels pending retries on unmount', async () => {
  const { result, rerender, unmount } = watch()
  sockets[0].ready()
  sockets[0].receive({ type: 'unavailable' })
  expect(result.current).toEqual({ status: 'reconnecting', rows: [] })
  const next = { ...subscription, query: { fields: [], offset: 40 } }
  rerender(next)
  act(() => vi.advanceTimersByTime(500))
  sockets[1].ready({ items: [second], order: [other] })
  expect(sockets[1].sent).toEqual([next])
  sockets[0].receive({ type: 'revoked' })
  expect(result.current.rows).toEqual([second])
  act(() => sockets[1].onclose?.({ code: 1006 }))
  unmount()
  await Promise.resolve()
  act(() => vi.advanceTimersByTime(60000))
  expect(sockets).toHaveLength(2)
})

it.each([
  { order: [other] },
  { order: [order, order] },
  { extend: [{ ...first, version: 4, values: { email: null } }] },
  { extend: [first] },
  { items: [first, first] },
])('fails closed on an inconsistent page %j', page => {
  const { result } = watch()
  sockets[0].ready()
  sockets[0].delta(1, page)
  expect(result.current).toEqual({ status: 'invalid', rows: [] })
})
