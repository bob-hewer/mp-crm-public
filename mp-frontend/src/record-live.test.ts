import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRecordPatcher, RecordRequestError } from './records'
import { useDraftSave } from './workspace/useDraftSave'
import { useLiveRecords, type LiveQuery, type LiveRecords, type LiveRecordsOptions } from './record-live'

const order = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const other = '439d64f1-2432-4453-a3ba-911d5c9ca0cd'
const first = { id: order, version: 3, values: { name: 'Album' } }
const second = { id: other, version: 2, values: { name: 'Project' } }
const subscription = { object: 'Order', csrfToken: 'session-one', query: { fields: ['name'] } }
const sockets: Socket[] = []

class Socket {
  sent: { stream: number }[] = []
  get stream() { return this.sent[0].stream }
  close = vi.fn()
  interrupt() {
    act(() => this.onclose?.({ code: 1006 }))
  }
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void

  constructor(readonly url: URL) {
    sockets.push(this)
  }

  send(body: string) {
    this.sent.push(JSON.parse(body))
  }

  receive(data: object, stream = this.stream) {
    act(() => this.onmessage?.({ data: JSON.stringify({ ...data, stream }) }))
  }

  ready(page = {}, index = 0) {
    if (!this.sent.length) this.onopen?.()
    this.receive({ type: 'ready', selection: 1, cursor: 9, page: { order: [order], items: [first], nextCursor: '', ...page } }, this.sent[index].stream)
  }

  delta(selection: number, page: object, cursor = 10) {
    this.receive({ type: 'update', selection, cursor, page: { items: [], nextCursor: '', ...page } })
  }
}

function watch(initialProps: LiveRecordsOptions = subscription) {
  return renderHook<LiveRecords, LiveRecordsOptions | null>(options => useLiveRecords(options), { initialProps, reactStrictMode: true })
}

const unexpectedRead = vi.fn()
function pendingRead() {
  const read = vi.fn(() => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', read)
  return read
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', unexpectedRead.mockClear())
})

afterEach(async () => {
  cleanup()
  await Promise.resolve()
  // Ordinary subscriptions must never start a parallel HTTP read.
  expect(unexpectedRead).not.toHaveBeenCalled()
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
  expect(socket.sent).toEqual([{ ...subscription, stream: socket.stream }])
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
  expect(socket.sent.slice(1)).toEqual([{ stream: socket.stream, field: 'name' }, { stream: socket.stream, field: '' }])
  const update = { type: 'update', selection: 1, cursor: 9, presence: [{ userId: other, field: 'name' }] }
  socket.receive({ ...update, comments: true, personal: true })
  expect(result.current.rows).toBe(rows)
  expect(result.current.discussion).toMatchObject({ peers: update.presence, comments: 1, personal: 1 })
  socket.receive({ ...update, presence: [] })
  expect(result.current.discussion).toMatchObject({ peers: [], comments: 1, personal: 1 })
  const read = pendingRead()
  socket.interrupt()
  expect(read).toHaveBeenCalledOnce()
  expect(result.current.discussion).toBeUndefined()
  act(() => vi.advanceTimersByTime(501))
  sockets[1].ready()
  socket.receive(update)
  report('name')
  expect(sockets[1].sent).toHaveLength(1)
  expect(result.current.discussion).toMatchObject({ peers: [], comments: 0, personal: 0 })
  result.current.discussion!.report('name')
  expect(sockets[1].sent.at(-1)).toEqual({ field: 'name', stream: sockets[1].stream })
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
  const read = pendingRead()
  socket.interrupt()
  expect(read).toHaveBeenCalledOnce()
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
  expect(socket.sent).toEqual([{ ...subscription, stream: socket.stream }, { query: intermediate, stream: socket.stream }])
  socket.receive({ type: 'update', selection: 1, cursor: 9, presence: [] })
  socket.delta(1, { items: [{ ...first, version: 4 }] })
  socket.delta(2, { extend: [{ id: order, version: 4, values: { price: null } }] })
  expect(socket.sent).toEqual([{ ...subscription, stream: socket.stream },
    { query: intermediate, stream: socket.stream }, { query: target, stream: socket.stream }])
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
  expect(socket.sent).toEqual([{ ...subscription, stream: socket.stream },
    { query: b, stream: socket.stream }, { query: subscription.query, stream: socket.stream }])
  socket.delta(3, { order: [order] })
  expect(result.current).toMatchObject({ rows: [updated], selection: 3 })
})

it('restores the HTTP deadline after scrolling back and away while a window is still in flight', async () => {
  const read = vi.fn<typeof fetch>().mockResolvedValueOnce(snapshot(second))
  vi.stubGlobal('fetch', read)
  const windowAt = (offset: number) => ({ ...subscription, query: { fields: ['name'], offset } })
  const { result, rerender } = watch(windowAt(0))
  const socket = sockets[0]
  socket.ready()
  rerender(windowAt(50))
  rerender(windowAt(0))
  act(() => vi.advanceTimersByTime(1000))
  expect(read).not.toHaveBeenCalled()

  rerender(windowAt(100))
  act(() => vi.advanceTimersByTime(999))
  expect(read).not.toHaveBeenCalled()
  expect(result.current).toMatchObject({ query: windowAt(0).query, rows: [first] })
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(read).toHaveBeenCalledOnce()
  expect(JSON.parse(String(read.mock.calls[0][1]?.body))).toEqual({ object: 'Order', query: windowAt(100).query })
  expect(result.current).toMatchObject({ query: windowAt(100).query, rows: [second] })
  expect(socket.sent).toHaveLength(2)
  expect(socket.close).not.toHaveBeenCalled()
})

it('keeps independent windows when only one reader changes its selection', () => {
  const a = watch()
  const b = watch()
  sockets[0].ready()
  b.rerender({ ...subscription, query: { fields: [], offset: 200 } })
  expect(sockets).toHaveLength(1)
  sockets[0].ready({ items: [second], order: [other] }, 1)
  expect(a.result.current.rows).toEqual([first])
  expect(b.result.current.rows).toEqual([second])
  expect(sockets[0].sent).toHaveLength(2)
  expect(sockets[0].sent[1].stream).toBeGreaterThan(sockets[0].stream)
})

it('separates card identities and clears data synchronously on login change and logout', () => {
  const card = { ...subscription, id: order }
  const { result, rerender } = watch(card)
  sockets[0].ready()
  expect(sockets[0].sent).toEqual([{ ...card, stream: sockets[0].stream }])
  const session = { ...card, csrfToken: 'other-session' }
  rerender(session)
  expect(result.current.rows).toEqual([])
  sockets[1].ready()
  expect(sockets[1].sent).toEqual([{ ...session, stream: sockets[1].stream }])
  rerender({ ...session, id: other })
  sockets[1].ready({ order: [other], items: [second] }, 1)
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
  const read = pendingRead()
  sockets[0].receive({ type: 'unavailable' })
  expect(result.current).toEqual({ status: 'reconnecting', rows: [] })
  const next = { ...subscription, query: { fields: [], offset: 40 } }
  rerender(next)
  act(() => vi.advanceTimersByTime(500))
  sockets[1].ready({ items: [second], order: [other] })
  expect(sockets[1].sent).toEqual([{ ...next, stream: sockets[1].stream }])
  sockets[0].receive({ type: 'revoked' })
  expect(result.current.rows).toEqual([second])
  sockets[1].interrupt()
  unmount()
  await Promise.resolve()
  act(() => vi.advanceTimersByTime(60000))
  expect(sockets).toHaveLength(2)
  expect(read).toHaveBeenCalledTimes(3)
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

function snapshot(row = first, cursor = 9) {
  return Response.json({ type: 'ready', cursor, selection: 1, page: { items: [row], order: [row.id], nextCursor: '' } })
}

function deferRead() {
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  return { pending, resolve }
}

it('keeps an authorized HTTP card editable across failed upgrades, refreshing once after a confirmed write', async () => {
  vi.stubGlobal('WebSocket', class { constructor() { throw new Error('WebSocket unavailable') } })
  const saved = { ...first, version: 4, values: { name: 'Changed' } }
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(Response.json(saved)).mockResolvedValueOnce(snapshot(saved, 10))
  vi.stubGlobal('fetch', fetch)
  const { result } = watch({ ...subscription, id: order })
  await act(async () => vi.advanceTimersByTimeAsync(65000))
  expect(result.current).toMatchObject({ status: 'ready', rows: [first] })
  expect(fetch).toHaveBeenCalledOnce()
  const [path, init] = fetch.mock.calls[0]
  expect(path).toBe('/api/web/live/snapshot')
  expect(init).toMatchObject({ method: 'POST', headers: { 'X-CSRF-Token': subscription.csrfToken } })
  expect(JSON.parse(String(init?.body))).toEqual({ object: 'Order', id: order, query: subscription.query })
  const save = createRecordPatcher({ ...subscription, id: order, version: first.version })
  await act(async () => { await save(saved.values) })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, '/api/web/records/Order/' + order, path])
  expect(result.current).toMatchObject({ status: 'ready', rows: [saved] })
})

it('retires late snapshot responses on window changes, live recovery and logout', async () => {
  const old = deferRead()
  const pending = deferRead()
  const retired = deferRead()
  const read = vi.fn<typeof fetch>().mockReturnValueOnce(old.pending).mockResolvedValueOnce(snapshot(second))
    .mockReturnValueOnce(pending.pending).mockReturnValueOnce(retired.pending)
  vi.stubGlobal('fetch', read)
  const onReset = vi.fn()
  const { result, rerender } = watch({ ...subscription, onReset })
  sockets[0].interrupt()
  const next = { ...subscription, onReset, query: { fields: ['name'], offset: 1 } }
  await act(async () => rerender(next))
  expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(JSON.parse(String(read.mock.calls[1][1]?.body))).toEqual({ object: 'Order', query: next.query })
  await act(async () => old.resolve(snapshot(first)))
  expect(result.current).toMatchObject({ query: next.query, rows: [second] })
  rerender({ ...subscription, onReset })
  act(() => vi.advanceTimersByTime(500))
  sockets[1].ready()
  expect(read.mock.calls[2][1]?.signal?.aborted).toBe(true)
  await act(async () => pending.resolve(Response.json({ type: 'revoked' })))
  expect(result.current).toMatchObject({ status: 'ready', rows: [first] })
  sockets[1].interrupt()
  await act(async () => rerender(null))
  expect(read.mock.calls[3][1]?.signal?.aborted).toBe(true)
  await act(async () => retired.resolve(snapshot(first)))
  expect(onReset).not.toHaveBeenCalled()
  expect(result.current).toEqual({ status: 'idle', rows: [] })
})

it('refreshes only the HTTP list after draft creation without duplicating a connected read', async () => {
  const read = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(Response.json(second))
    .mockResolvedValueOnce(snapshot(second)).mockResolvedValueOnce(Response.json(first))
  vi.stubGlobal('fetch', read)
  const { result } = watch()
  const draft = renderHook(() => useDraftSave(subscription.csrfToken, 'Order'))
  await act(async () => sockets[0].interrupt())
  expect(result.current.rows).toEqual([first])
  await act(async () => { await draft.result.current(other, 4, undefined, false) })
  expect(result.current.rows).toEqual([second])
  act(() => vi.advanceTimersByTime(500))
  sockets[1].ready()
  await act(async () => { await draft.result.current(order, 5, undefined, false) })
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    '/api/web/live/snapshot', '/api/web/records/Order/drafts/' + other + '/save',
    '/api/web/live/snapshot', '/api/web/records/Order/drafts/' + order + '/save',
  ])
})

it('retries only the unavailable channel and ignores late frames after unsubscribe', async () => {
  const read = vi.fn().mockResolvedValueOnce(snapshot())
  vi.stubGlobal('fetch', read)
  const table = watch()
  const card = watch({ ...subscription, id: order })
  const [socket] = sockets
  socket.ready()
  const { stream } = socket.sent[1]
  expect(Number.isSafeInteger(stream) && stream > socket.stream && socket.stream > 0).toBe(true)
  await act(async () => socket.receive({ type: 'unavailable' }, stream))
  expect(socket.sent[2]).toEqual({ stream, unsubscribe: true })
  expect(socket.close).not.toHaveBeenCalled()
  expect(card.result.current.rows).toEqual([first])
  socket.delta(1, { items: [second], order: [other] })
  expect(table.result.current.rows).toEqual([second])
  act(() => vi.advanceTimersByTime(500))
  expect(sockets).toHaveLength(1)
  expect(socket.sent[3].stream).toBeGreaterThan(stream)
  socket.ready({ items: [{ ...first, version: 4 }] }, 3)
  socket.receive({ type: 'revoked' }, stream)
  expect(card.result.current.rows[0].version).toBe(4)
  expect(read).toHaveBeenCalledOnce()
})

it.each(['revoked', 'resync'] as const)('stops retries when the HTTP fallback reports %s', async reason => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ type: reason })))
  const onReset = vi.fn()
  const { result } = watch({ ...subscription, onReset })
  sockets[0].ready()
  await act(async () => sockets[0].interrupt())
  act(() => vi.advanceTimersByTime(60000))
  expect(result.current).toEqual({ status: reason, rows: [] })
  expect(onReset).toHaveBeenCalledWith(reason)
  expect(sockets).toHaveLength(1)
})

it.each([
  [401, 'revoked'], [403, 'revoked'], [404, 'revoked'], [409, 'resync'],
  [400, 'invalid'], [413, 'invalid'], [422, 'invalid'],
] as const)('keeps the HTTP %i snapshot error when resetting the subscription as %s', async (status, reason) => {
  const code = status === 404 ? 'record_not_found' : 'rejected'
  const read = vi.fn().mockResolvedValueOnce(Response.json({ error: code }, { status }))
  vi.stubGlobal('fetch', read)
  const onReset = vi.fn()
  const { result } = watch({ ...subscription, id: order, onReset })
  sockets[0].ready({ total: 1 })
  await act(async () => sockets[0].interrupt())
  act(() => vi.advanceTimersByTime(60000))
  expect(result.current).toEqual({ status: reason, rows: [], error: expect.any(RecordRequestError) })
  expect(result.current.error).toMatchObject({ status, code })
  expect(onReset).toHaveBeenCalledExactlyOnceWith(reason)
  expect(read).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(1)
})

it('keeps the virtual scroll extent without stale rows when the reconnect snapshot fails', async () => {
  const failure = new TypeError('Offline')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(failure))
  const { result } = watch()
  sockets[0].ready({ total: 25000 })
  await act(async () => sockets[0].interrupt())
  expect(result.current).toMatchObject({ status: 'reconnecting', rows: [], total: 25000, error: failure })
})

it('reports a network failure only after the snapshot fails and clears it on live recovery', async () => {
  const failure = new TypeError('Offline')
  const read = vi.fn().mockRejectedValueOnce(failure)
  vi.stubGlobal('fetch', read)
  const { result } = watch()
  act(() => vi.advanceTimersByTime(999))
  expect(result.current).toEqual({ status: 'connecting', rows: [] })
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(result.current).toMatchObject({ status: 'reconnecting', rows: [] })
  expect(result.current.error).toBe(failure)
  sockets[0].ready()
  act(() => vi.advanceTimersByTime(60000))
  expect(result.current).toMatchObject({ status: 'ready', rows: [first] })
  expect(result.current.error).toBeUndefined()
  expect(read).toHaveBeenCalledOnce()
})

it.each([{ rows: [] }, { rows: [first] }])('keeps confirmed rows $rows during a failed background refresh', async ({ rows }) => {
  const initial = Response.json({ type: 'ready', cursor: 9, selection: 1,
    page: { items: rows, order: rows.map(row => row.id), nextCursor: '' } })
  const read = vi.fn().mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(Response.json({ type: 'unavailable' })).mockResolvedValueOnce(snapshot(second, 10))
  vi.stubGlobal('fetch', read)
  const { result } = watch()
  await act(async () => sockets[0].interrupt())
  const confirmed = result.current
  expect(confirmed).toMatchObject({ status: 'ready', rows })
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(read).toHaveBeenCalledTimes(2)
  expect(result.current).toBe(confirmed)
  await act(async () => vi.advanceTimersByTimeAsync(1000))
  expect(result.current).toMatchObject({ status: 'ready', rows: [second] })
  expect(result.current.error).toBeUndefined()
})

it('retries the failed selection immediately without showing rows from a different search', async () => {
  const read = vi.fn().mockResolvedValueOnce(snapshot(first))
    .mockRejectedValueOnce(new TypeError('Offline')).mockResolvedValueOnce(snapshot(second, 10))
  vi.stubGlobal('fetch', read)
  const { result, rerender } = watch()
  await act(async () => sockets[0].interrupt())
  expect(result.current.rows).toEqual([first])
  const query = { ...subscription.query, search: 'new search' }
  await act(async () => rerender({ ...subscription, query }))
  expect(result.current).toMatchObject({ status: 'reconnecting', rows: [], error: expect.any(TypeError) })
  const retry = result.current.retry!
  await act(async () => { retry(); retry() })
  expect(result.current).toMatchObject({ status: 'ready', query, rows: [second] })
  expect(read).toHaveBeenCalledTimes(3)
  expect(read.mock.calls[2][1].body).toEqual(read.mock.calls[1][1].body)
  expect(result.current.retry).toBeUndefined()
})

it('starts a snapshot after one silent second without closing the socket, and rejects an older live cursor', async () => {
  const newer = { ...first, version: 4, values: { name: 'Updated' } }
  const read = vi.fn().mockResolvedValueOnce(snapshot(newer, 10))
  vi.stubGlobal('fetch', read)
  const { result } = watch()
  const [socket] = sockets
  socket.onopen?.()
  act(() => vi.advanceTimersByTime(999))
  expect(read).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(result.current).toMatchObject({ status: 'ready', rows: [newer], cursor: 10 })
  expect(socket.close).not.toHaveBeenCalled()
  socket.ready()
  expect(socket.close).toHaveBeenCalledOnce()
  expect(result.current).toMatchObject({ rows: [newer], cursor: 10 })
  act(() => vi.advanceTimersByTime(500))
  const replacement = sockets[1]
  replacement.onopen?.()
  replacement.receive({ type: 'ready', selection: 1, cursor: 11, page: { order: [other], items: [second], nextCursor: '' } })
  expect(result.current).toMatchObject({ rows: [second], cursor: 11 })
  expect(read).toHaveBeenCalledOnce()
})

it('retries temporary HTTP errors with backoff and stops reading after a successful snapshot', async () => {
  vi.stubGlobal('WebSocket', class { constructor() { throw new Error('WebSocket unavailable') } })
  const read = vi.fn().mockResolvedValueOnce(Response.json({ error: 'service_down' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ type: 'unavailable' })).mockResolvedValueOnce(snapshot())
  vi.stubGlobal('fetch', read)
  const { result } = watch()
  await act(async () => vi.advanceTimersByTimeAsync(999))
  expect(result.current).toMatchObject({ status: 'reconnecting', rows: [], error: { status: 503, code: 'service_down' } })
  await act(async () => vi.advanceTimersByTimeAsync(2000))
  expect(result.current).toMatchObject({ status: 'reconnecting', rows: [], error: { status: 503, code: 'records_unavailable' } })
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(result.current).toMatchObject({ status: 'ready', rows: [first] })
  expect(result.current.error).toBeUndefined()
  await act(async () => vi.advanceTimersByTimeAsync(90000))
  expect(read).toHaveBeenCalledTimes(3)
  expect(result.current).toMatchObject({ status: 'ready', rows: [first] })
})

it('retires a stalled HTTP attempt even if the network delivers its response after the retry', async () => {
  const late = deferRead()
  const read = vi.fn<typeof fetch>().mockReturnValueOnce(late.pending).mockResolvedValueOnce(snapshot(second))
  vi.stubGlobal('fetch', read)
  const { result } = watch()
  sockets[0].interrupt()
  await act(async () => vi.advanceTimersByTimeAsync(14999))
  expect(result.current).toEqual({ status: 'reconnecting', rows: [] })
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(result.current).toMatchObject({ status: 'reconnecting', rows: [], error: { status: 408 } })
  expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
  await act(async () => vi.advanceTimersByTimeAsync(1000))
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => late.resolve(snapshot(first)))
  expect(result.current).toMatchObject({ status: 'ready', rows: [second] })
  expect(result.current.error).toBeUndefined()
})

it('leaves a pending live subscription in place after a save and accepts only the confirmed version or later', async () => {
  const saved = { ...first, version: 4, values: { name: 'Changed' } }
  const stale = deferRead()
  const read = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(Response.json(saved)).mockReturnValueOnce(stale.pending)
  vi.stubGlobal('fetch', read)
  const { result } = watch({ ...subscription, id: order })
  await act(async () => sockets[0].interrupt())
  act(() => vi.advanceTimersByTime(500))
  sockets[1].onopen?.()
  const save = createRecordPatcher({ ...subscription, id: order, version: first.version })
  await act(async () => { await save(saved.values) })
  expect(sockets[1].close).not.toHaveBeenCalled()
  sockets[1].ready({ items: [saved] })
  await act(async () => stale.resolve(snapshot(first)))
  expect(result.current).toMatchObject({ status: 'ready', rows: [saved] })
  expect(read).toHaveBeenCalledTimes(3)
})
