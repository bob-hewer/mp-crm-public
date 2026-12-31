import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import type { RecordRow } from '../records'
import { BoardCard } from './BoardCard'
import { useCapabilities } from './runtime'
import { useBoardRights, usePageRights } from './page-rights'

afterEach(() => vi.unstubAllGlobals())

const field = { create: true, update: true, multiple: false }
const schema = { object: 'Task', revision: 'r', maxHops: 1, fields: {
  deadline: { ...field, type: 'date', attributes: [{ key: 'deadline', role: 'value', kind: 'date', sortable: true }] },
  schedule: { ...field, type: 'schedule', schedule: { deadline: 'deadline' }, attributes: [] },
} }

function row(): RecordRow {
  return { id: crypto.randomUUID(), version: 1, values: { deadline: '2026-03-10' } }
}

function grants(ids: string[], version = 1) {
  return Response.json({ revision: schema.revision, items: ids.map(id => ({ id, version, actions: ['update'] })) })
}

function Cards({ rows }: { rows: RecordRow[] }) {
  const { access } = useBoardRights(schema, rows, 'csrf', 1)
  return rows.map(item => <BoardCard key={item.id} schema={schema} fields={['schedule']} dark={false} csrfToken="csrf"
    row={item} title={item.id} access={access(item)} saved={vi.fn()} onOpen={vi.fn()} />)
}

it('checks only new cards while the schedules in both columns stay mounted and editable', async () => {
  const [first, next, neighbour] = [row(), row(), row()]
  const requests: string[][] = []
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    const { ids } = JSON.parse(String(init.body))
    requests.push(ids)
    if (ids.includes(next.id)) await pending
    return grants(ids)
  })
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const view = render(<Cards rows={[first, neighbour]} />, { wrapper: ({ children }) =>
    <I18nProvider i18n={i18n}><QueryClientProvider client={client}>{children}</QueryClientProvider></I18nProvider> })
  const dates = () => view.container.querySelectorAll('[data-card-schedule]')
  await waitFor(() => expect(dates()[1]).toBeEnabled())
  const before = dates()
  view.rerender(<Cards rows={[first, next, neighbour]} />)
  expect(dates()[0]).toBe(before[0])
  expect(dates()[2]).toBe(before[1])
  expect(dates()[0]).toBeEnabled()
  expect(dates()[2]).toBeEnabled()
  expect(dates()[1]).toBeDisabled()
  await waitFor(() => expect(requests).toEqual([[first.id, neighbour.id], [next.id]]))
  release()
  await waitFor(() => expect(dates()[1]).toBeEnabled())
  expect(dates()[0]).toBe(before[0])
  expect(dates()[2]).toBe(before[1])
})

it('withholds edit access when the record version or either board ACL changes', async () => {
  const client = new QueryClient()
  const item = row()
  const changed = { ...item, version: 2 }
  const read = vi.fn().mockResolvedValueOnce(grants([item.id])).mockResolvedValueOnce(grants([item.id], 2))
    .mockResolvedValueOnce(grants([item.id], 2)).mockResolvedValueOnce(grants([]))
  vi.stubGlobal('fetch', read)
  const { result, rerender } = renderHook(({ card, acl, backlog }) =>
    useBoardRights(schema, [card], 'csrf', acl, backlog).access(card), {
    initialProps: { card: item, acl: 1, backlog: 1 },
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current).toBe('granted'))
  rerender({ card: changed, acl: 1, backlog: 1 })
  expect(result.current).toBe('checking')
  await waitFor(() => expect(result.current).toBe('granted'))
  rerender({ card: changed, acl: 2, backlog: 1 })
  expect(result.current).toBe('checking')
  await waitFor(() => expect(result.current).toBe('granted'))
  rerender({ card: changed, acl: 2, backlog: 2 })
  expect(result.current).toBe('checking')
  await waitFor(() => expect(result.current).toBe('denied'))
})

it('keeps existing batches across the 200 ID limit and isolates a failed continuation', async () => {
  const client = new QueryClient()
  const rows = Array.from({ length: 201 }, row)
  const added = row()
  const sizes: number[] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    const { ids } = JSON.parse(String(init.body))
    sizes.push(ids.length)
    return ids.includes(added.id) ? new Response(null, { status: 403 }) : grants(ids)
  })
  const { result, rerender } = renderHook(items => useBoardRights(schema, items, 'csrf', 1), {
    initialProps: rows,
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current.grants.size).toBe(201))
  rerender([added, ...rows])
  await waitFor(() => expect(result.current.access(added)).toBe('denied'))
  expect(result.current.grants.size).toBe(201)
  expect(sizes).toEqual([200, 1, 1])
})

it('shares pending and completed page grants with editors and requests only missing versions', async () => {
  const client = new QueryClient()
  const [a, b, c] = [row(), row(), row()]
  const requests: string[][] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    const { ids } = JSON.parse(String(init.body))
    requests.push(ids)
    return grants(ids)
  })
  const { result, rerender } = renderHook(item => {
    usePageRights(schema, [{ items: [a, b] }], 'csrf')
    return useCapabilities({ schema, csrfToken: 'csrf', dark: false }, [item.id], false, item.version)
  }, { initialProps: a, wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
  for (const item of [a, b, c]) {
    rerender(item)
    await waitFor(() => expect(result.current.data?.[0]?.id).toBe(item.id))
  }
  expect(requests).toEqual([[a.id, b.id], [c.id]])
})

it('retries every row of a failed batch together without reporting a denial', async () => {
  const client = new QueryClient()
  const rows = [row(), row()]
  const read = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(grants(rows.map(item => item.id)))
  vi.stubGlobal('fetch', read)
  const { result } = renderHook(() => useBoardRights(schema, rows, 'csrf', 1), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current.rights.every(query => query.isError)).toBe(true))
  expect(rows.map(result.current.access)).toEqual(['checking', 'checking'])
  await Promise.all(result.current.rights.map(query => query.refetch()))
  await waitFor(() => expect(rows.map(result.current.access)).toEqual(['granted', 'granted']))
  expect(read).toHaveBeenCalledTimes(2)
})
