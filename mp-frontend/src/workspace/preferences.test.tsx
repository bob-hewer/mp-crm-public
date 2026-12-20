import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useWorkspacePreferences } from './preferences'

afterEach(() => vi.unstubAllGlobals())

it('keeps newer access and settings when an older successful personal write arrives late', async () => {
  const previous = {
    aclRevision: 3, canManage: true, workspace: { revision: 1, formatVersion: 1, values: { timeZone: 'UTC' } },
    personal: { revision: 0, values: {} },
  }
  const accepted = { ...previous, personal: { revision: 1, values: { accentColor: 'green' } } }
  const current = {
    ...accepted, aclRevision: 4, canManage: false, adminActions: {},
    workspace: { revision: 2, formatVersion: 1, values: { timeZone: 'Europe/Moscow' } },
  }
  let release!: () => void
  const writing = new Promise<void>(resolve => { release = resolve })
  let reading = previous
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (init.method === 'GET') return Response.json(reading)
    reading = current
    await writing
    return Response.json(accepted)
  }))
  const client = new QueryClient()
  const { result } = renderHook(() => useWorkspacePreferences('user', 'token'), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current.read.isSuccess).toBe(true))
  act(() => result.current.save.mutate({ layer: 'personal', base: result.current.read.data!, patch: { accentColor: 'green' } }))
  await waitFor(() => expect(result.current.save.isPending).toBe(true))
  await act(() => result.current.read.refetch())
  await waitFor(() => expect(result.current.read.data?.canManage).toBe(false))
  release()
  await waitFor(() => expect(result.current.save.isSuccess).toBe(true))
  expect(result.current.read.data).toEqual(current)
})
