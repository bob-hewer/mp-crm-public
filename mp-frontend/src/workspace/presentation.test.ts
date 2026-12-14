import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { usePresentationUpdates } from './presentation'

class Socket {
  constructor() { current.push(this) }
  send = vi.fn()
  close = vi.fn()
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  receive(data: object) { this.onmessage?.({ data: JSON.stringify(data) }) }
}
const current: Socket[] = []
afterEach(() => {
  current.length = 0
  vi.unstubAllGlobals()
})

it('follows all scope objects from the committed cursor and ignores retired streams', () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = new QueryClient()
  const refresh = vi.fn()
  const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Sale', 'Account'] }
  const { rerender, unmount } = renderHook((cursor: number) => usePresentationUpdates({ ...scope, cursor }, 'token', refresh),
    { initialProps: 9, wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client, children }) })
  expect(current).toHaveLength(2)
  const [sale, account] = current
  account.onopen?.()
  expect(JSON.parse(account.send.mock.calls[0][0])).toEqual({ object: 'Account', csrfToken: 'token', after: 9 })
  act(() => account.receive({ type: 'ready', cursor: 9, changes: [] }))
  expect(refresh).not.toHaveBeenCalled()
  act(() => sale.receive({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }))
  expect(refresh).toHaveBeenCalledTimes(1)
  rerender(10)
  unmount()
  act(() => account.receive({ type: 'update', cursor: 11, changes: [{ eventId: 11 }] }))
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(account.close).toHaveBeenCalled()
})
