import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { usePresentationUpdates } from './presentation'
import { DatasetSubscriptions, useDatasetUpdates } from './DatasetSubscriptions'
import { useLiveRecords, type LiveRecords } from '../record-live'
import { useCardRelations } from './useCardRelations'
import { useInboxHead } from './personal-data'
import { useWorkspaceUpdates } from './workspace-updates'

class Socket {
  constructor() { current.push(this) }
  send = vi.fn()
  close = vi.fn()
  onopen?: () => void
  onclose?: () => void
  onmessage?: (event: { data: string }) => void
  stream(index = 0) {
    if (!this.send.mock.calls.length) this.onopen?.()
    return JSON.parse(this.send.mock.calls[index][0]).stream as number
  }
  receive(data: object, index = 0) { this.onmessage?.({ data: JSON.stringify({ ...data, stream: this.stream(index) }) }) }
}
const current: Socket[] = []
afterEach(() => {
  current.length = 0
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('shares one socket across the workspace, journal and record reader without cross-delivery', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const refresh = vi.fn()
  const theme = vi.fn()
  const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Sale'] }
  const { result, unmount } = renderHook(() => {
    useWorkspaceUpdates({ state: 'authenticated', subjectId: 'user', csrfToken: 'token' }, true, theme)
    usePresentationUpdates(scope, 'token', refresh)
    return useLiveRecords({ object: 'Sale', csrfToken: 'token', query: { fields: ['name'] } })
  }, { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  expect(current).toHaveLength(1)
  const [socket] = current
  socket.onopen?.()
  const requests = socket.send.mock.calls.map(([body]) => JSON.parse(body))
  expect(requests).toHaveLength(3)
  expect(new Set(requests.map(body => body.stream)).size).toBe(3)
  expect(requests.every(body => body.csrfToken === 'token')).toBe(true)
  const page = requests.findIndex(body => body.query)
  const journal = requests.findIndex(body => body.after === 9)
  const personal = requests.findIndex(body => !body.object)
  act(() => socket.receive({ type: 'ready', selection: 1, cursor: 10, page: { order: [], items: [], nextCursor: '' } }, page))
  expect(result.current.status).toBe('ready')
  expect(theme).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  act(() => socket.receive({ type: 'revoked' }, page))
  expect(result.current.status).toBe('revoked')
  expect(socket.close).not.toHaveBeenCalled()
  act(() => socket.receive({ type: 'update', changes: [{}] }, journal))
  expect(refresh).toHaveBeenCalledWith('Sale')
  act(() => socket.receive({ type: 'update', settings: ['theme'] }, personal))
  expect(theme).toHaveBeenCalledOnce()
  unmount()
  await Promise.resolve()
  expect(socket.close).toHaveBeenCalledOnce()
  client.clear()
})

it('follows all scope objects from the committed cursor and ignores retired streams', () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const refresh = vi.fn()
  const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Sale', 'Account'] }
  const { rerender, unmount } = renderHook((cursor: number) => usePresentationUpdates({ ...scope, cursor }, 'token', refresh),
    { initialProps: 9, wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  expect(current).toHaveLength(1)
  const [socket] = current
  socket.onopen?.()
  expect(JSON.parse(socket.send.mock.calls[1][0])).toEqual({ object: 'Account', csrfToken: 'token', after: 9, stream: socket.stream(1) })
  expect(socket.stream(1)).toBeGreaterThan(socket.stream(0))
  act(() => socket.receive({ type: 'ready', cursor: 9, changes: [] }, 1))
  expect(refresh).not.toHaveBeenCalled()
  act(() => socket.receive({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }))
  expect(refresh).toHaveBeenCalledTimes(1)
  rerender(10)
  unmount()
  act(() => socket.receive({ type: 'update', cursor: 11, changes: [{ eventId: 11 }] }, 1))
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(socket.close).toHaveBeenCalled()
})

it('retains the editing baseline on a catalog resync and keeps following the object', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const role = ['crm', 'role-inspection', 'active']
  client.setQueryData(role, { revision: 'before' })
  const reload = vi.fn()
  const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Sale'] }
  const { unmount } = renderHook(() => usePresentationUpdates(scope, 'token', reload),
    { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  await act(async () => current[0].receive({ type: 'resync', cursor: 10 }))
  expect(client.getQueryData(role)).toEqual({ revision: 'before' })
  expect(client.getQueryState(role)?.isInvalidated).toBe(true)
  act(() => current[0].receive({ type: 'update', changes: [{ eventId: 11 }] }))
  expect(reload).toHaveBeenCalledWith('Sale')
  unmount()
  client.clear()
})

it('shares only indirect membership dependencies and never polls idle card tables', () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const selection = vi.fn()
  const totals = vi.fn()
  const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Order', 'Item', 'Rate'] }
  const membership = { source: 'Order', target: 'Item' }
  const { unmount } = renderHook(() => {
    useDatasetUpdates(scope, 'token', selection, membership)
    useDatasetUpdates(scope, 'token', totals, membership)
  }, { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client },
    createElement(DatasetSubscriptions, { csrfToken: 'token', mode: 'changes', children })) })
  expect(current).toHaveLength(1)
  const [rate] = current
  rate.onopen?.()
  expect(JSON.parse(rate.send.mock.calls[0][0])).toEqual({ object: 'Rate', csrfToken: 'token', after: 9, stream: rate.stream() })
  act(() => rate.receive({ type: 'ready', cursor: 9 }))
  act(() => vi.advanceTimersByTime(60000))
  expect(selection).not.toHaveBeenCalled()
  expect(totals).not.toHaveBeenCalled()
  act(() => rate.receive({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }))
  expect(selection).toHaveBeenCalledTimes(1)
  expect(totals).toHaveBeenCalledTimes(1)
  unmount()
  expect(rate.close).toHaveBeenCalled()
})

it('replaces an in-flight membership read and catches up once per card reconnect', async () => {
  const client = new QueryClient()
  const schema = { revision: 'r', maxHops: 1, object: 'Order', fields: {
    people: { type: 'relation_many', multiple: true, create: false, update: false, attributes: [],
      relation: 'many', targets: ['Person'] },
  } }
  const row = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', version: 1, values: { people: [] } }
  const ready: LiveRecords = { status: 'ready', rows: [row] }
  const pending = new Promise<number>(() => {})
  const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(1)
  const { rerender, result, unmount } = renderHook((live: LiveRecords) => {
    useCardRelations(schema, live)
    const membersOf = { object: 'Order', id: row.id, field: 'people', version: live.rows[0]?.version ?? 1 }
    return useQuery({ queryKey: ['crm', 'analytics', 'Person', 'r', { membersOf, kind: 'metric' }], queryFn: read })
  }, { initialProps: ready, wrapper: ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client, children }) })
  expect(read).toHaveBeenCalledTimes(1)
  rerender({ ...ready, relationCursors: new Map([['people', 3]]) })
  await waitFor(() => expect(result.current.data).toBe(1))
  expect(read).toHaveBeenCalledTimes(2)
  rerender({ status: 'reconnecting', rows: [] })
  rerender(ready)
  expect(read).toHaveBeenCalledTimes(3)
  rerender({ status: 'reconnecting', rows: [] })
  rerender({ ...ready, rows: [{ ...row, version: 2 }] })
  expect(read).toHaveBeenCalledTimes(4)
  unmount()
  client.clear()
})

it('limits journal subscriptions, catches up after transport failures and rereads all sources on the visible-page timer', () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const refresh = vi.fn()
  const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Sale', 'Account', 'Lead', 'Payment', 'Product'] }
  const { unmount } = renderHook(() => usePresentationUpdates(scope, 'token', refresh),
    { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  expect(current).toHaveLength(1)
  const [socket] = current
  socket.onopen?.()
  expect(socket.send).toHaveBeenCalledTimes(4)
  act(() => socket.receive({ type: 'unavailable' }))
  expect(socket.close).not.toHaveBeenCalled()
  expect(JSON.parse(socket.send.mock.calls[4][0])).toEqual({ stream: socket.stream(), unsubscribe: true })
  act(() => vi.advanceTimersByTime(1000))
  expect(current).toHaveLength(1)
  expect(socket.stream(5)).toBeGreaterThan(socket.stream(3))
  act(() => socket.receive({ type: 'ready', cursor: 9, changes: [] }, 5))
  expect(refresh).toHaveBeenCalledWith('Sale')
  act(() => vi.advanceTimersByTime(14000))
  expect(refresh).toHaveBeenLastCalledWith()
  expect(refresh).toHaveBeenCalledTimes(2)
  unmount()
  act(() => vi.advanceTimersByTime(15000))
  expect(refresh).toHaveBeenCalledTimes(2)
})

function watchSession() {
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const check = vi.fn(async () => 'authenticated')
  const { unmount } = renderHook(() => {
    useWorkspaceUpdates({ state: 'authenticated', subjectId: 'user', csrfToken: 'token' }, true, vi.fn())
    return useQuery({ queryKey: ['web', 'iam', 'auth'], queryFn: check, networkMode: 'always', staleTime: Infinity })
  }, { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  return { check, unmount, client }
}

it('rechecks a reachable local workspace after page restoration even when the browser reports offline', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  const { check, unmount, client } = watchSession()
  await act(async () => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) })
  expect(check).toHaveBeenCalledTimes(2)
  expect(current).toHaveLength(2)
  await act(async () => current[1].onclose?.())
  expect(check).toHaveBeenCalledTimes(3)
  unmount()
  client.clear()
})

it('defers session checks during an outage and backs off after failed reconnections', async () => {
  vi.useFakeTimers()
  const { check, unmount, client } = watchSession()
  try {
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
      current[0].onclose?.()
      await vi.advanceTimersByTimeAsync(30000)
    })
    expect(check).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { window.dispatchEvent(new Event('online')) })
  }
  expect(check).toHaveBeenCalledTimes(2)
  const connected = current.length
  await act(async () => {
    current.at(-1)!.receive({ type: 'ready' })
    current.at(-1)!.onclose?.()
    await vi.advanceTimersByTimeAsync(500)
    current.at(-1)!.onclose?.()
    await vi.advanceTimersByTimeAsync(500)
  })
  expect(current).toHaveLength(connected + 1)
  expect(check).toHaveBeenCalledTimes(3)
  unmount()
  client.clear()
})

it('replaces pending task counts on the personal stream without restarting unrelated reads', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  let resolve!: (value: number) => void
  const old = new Promise<number>(complete => { resolve = complete })
  const tasks = vi.fn().mockReturnValueOnce(old).mockResolvedValue(0)
  const unrelated = vi.fn(async () => 'unrelated')
  const { result, unmount } = renderHook(() => {
    useWorkspaceUpdates({ state: 'authenticated', subjectId: 'user', csrfToken: 'token' }, true, vi.fn())
    return {
      count: useQuery({ queryKey: ['crm', 'tasks', 'Order', 'id'], queryFn: tasks }),
      booking: useQuery({ queryKey: ['crm', 'planning', 'booking', 'id'], queryFn: unrelated }),
      board: useQuery({ queryKey: ['crm', 'kanban', 'Order', 'r'], queryFn: unrelated }),
      calendar: useQuery({ queryKey: ['crm', 'calendar', 'Order', 'r'], queryFn: unrelated }),
    }
  }, { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  expect(current).toHaveLength(1)
  await act(async () => current[0].receive({ type: 'update', settings: ['tasks'] }))
  await waitFor(() => expect(result.current.count.data).toBe(0))
  await act(async () => resolve(2))
  expect(result.current.count.data).toBe(0)
  expect(unrelated).toHaveBeenCalledTimes(3)
  unmount()
  client.clear()
})

it('reads the inbox on a personal signal and polls only during lost delivery', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  const inbox = vi.fn(async () => Response.json({ items: [], unread: 0 }))
  vi.stubGlobal('fetch', inbox)
  const client = new QueryClient()
  const { unmount } = renderHook(() => {
    const live = useWorkspaceUpdates({ state: 'authenticated', subjectId: 'user', csrfToken: 'token' }, true, vi.fn())
    return useInboxHead(true, live)
  }, { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  await act(async () => current[0].receive({ type: 'ready' }))
  inbox.mockClear()
  await act(async () => vi.advanceTimersByTimeAsync(30000))
  expect(inbox).not.toHaveBeenCalled()
  await act(async () => current[0].receive({ type: 'update', personal: true }))
  expect(inbox).toHaveBeenCalledTimes(1)
  await act(async () => current[0].onclose?.())
  await act(async () => vi.advanceTimersByTimeAsync(15000))
  expect(inbox).toHaveBeenCalledTimes(2)
  unmount()
  client.clear()
})
