import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RecordValues } from '../records'
import type { Schema } from './schema'
import { useCalculationPreview } from './useCalculationPreview'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const object = 'Order'
const schema: Schema = { object, revision: 'r', maxHops: 2, fields: {
  caption: { type: 'short_text', calculated: true, create: false, update: false, multiple: false,
    attributes: [{ key: 'title', role: 'value', kind: 'text', sortable: true }] },
} }
const initial = { schema, enabled: true, csrfToken: 'test', edits: {}, record: { id, version: 3, values: { title: 'Saved', qty: 2 } } }
function response(values: RecordValues, headers: object = { version: 3, schemaRevision: 'r' }) {
  return Response.json({ ...headers, preview: [
    { object: 'Other', id, values: { title: 'Other' } },
    { object, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cd', values: { title: 'Child' } },
    { object, id, values },
  ] })
}
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps rapid saved edits local and only encodes the latest input after the pause', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockResolvedValue(response({ title: 'Latest' }))
  vi.stubGlobal('fetch', fetch)
  const render = vi.fn(() => useCalculationPreview(initial))
  const { result } = renderHook(render)
  const encode = vi.fn((qty: number) => ({ qty }))
  const initialRenders = render.mock.calls.length
  for (const qty of [1, 2, 3]) {
    act(() => { result.current.previewValues!(() => encode(qty)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  }
  expect(render).toHaveBeenCalledTimes(initialRenders)
  expect(encode).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  expect(encode).toHaveBeenCalledExactlyOnceWith(3)
  expect(fetch).toHaveBeenCalledOnce()
  act(() => { result.current.previewValues!(() => encode(4))() })
  await settle()
  expect(encode).toHaveBeenCalledOnce()
  expect(result.current.display(initial.record.values)).toEqual(initial.record.values)
})

it('ignores a late response to the same version and keeps the accepted row separate from preview outputs', async () => {
  vi.useFakeTimers()
  let release!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { release = resolve })
  const fetch = vi.fn().mockReturnValueOnce(delayed).mockResolvedValueOnce(response({ title: 'Latest', qty: 99 }))
  vi.stubGlobal('fetch', fetch)
  const { result } = renderHook(() => useCalculationPreview(initial))
  const display = () => result.current.display(initial.record.values)
  let cancelFirst!: () => void
  let cancelLast!: () => void
  act(() => { cancelFirst = result.current.previewValues!(() => ({ qty: 3 })) })
  await settle()
  act(() => {
    result.current.previewValues!(() => ({ qty: 4 }))
    cancelLast = result.current.previewValues!(() => ({ qty: 5 }))
    cancelFirst()
  })
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  await settle()
  expect(fetch.mock.calls.map(([, request]) => JSON.parse(request.body))).toEqual([
    { version: 3, values: { qty: 3 } }, { version: 3, values: { qty: 5 } },
  ])
  expect(display()).toEqual({ title: 'Latest', qty: 2 })
  await act(async () => { release(response({ title: 'Late' })) })
  expect(display()).toEqual({ title: 'Latest', qty: 2 })
  act(cancelLast)
  expect(display()).toEqual({ title: 'Saved', qty: 2 })
})

it('requires the current metadata revision and draft revision, distinguishes null from missing and drops previews on access loss', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
    .mockResolvedValueOnce(response({ title: 'Stale' }, { revision: 1, schemaRevision: 'r' }))
    .mockResolvedValueOnce(response({ title: 'Stale' }, { revision: 2, schemaRevision: 'old' }))
    .mockResolvedValueOnce(response({ title: null }, { revision: 2, schemaRevision: 'r' }))
    .mockResolvedValueOnce(response({}, { revision: 2, schemaRevision: 'r' }))
  vi.stubGlobal('fetch', fetch)
  const draft = { id, revision: 2, values: { qty: 2 } }
  const props = (qty: number) => ({ ...initial, record: undefined, draft, edits: { qty } })
  const { result, rerender } = renderHook(useCalculationPreview, { initialProps: props(3) })
  const display = () => result.current.display(initial.record.values)
  await settle()
  expect(display()).toEqual(initial.record.values)
  rerender(props(4))
  await settle()
  expect(display()).toEqual(initial.record.values)
  rerender(props(5))
  await settle()
  expect(display()).toEqual({ title: null, qty: 2 })
  rerender(props(6))
  await settle()
  expect(display()).toEqual({ qty: 2 })
  rerender({ ...props(7), enabled: false })
  expect(display()).toEqual(initial.record.values)
  rerender({ ...props(8), schema: { ...schema, fields: {} } })
  await settle()
  expect(fetch).toHaveBeenCalledTimes(4)
})
