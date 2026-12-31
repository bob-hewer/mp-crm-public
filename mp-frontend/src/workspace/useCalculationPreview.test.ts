import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RecordValues } from '../records'
import { recordSchema, type Schema } from './schema'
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

const selector = { type: 'short_text', create: true, update: true, multiple: false,
  attributes: [{ key: 'gate', kind: 'text', role: 'value', sortable: true, operators: ['eq', 'ne'] }] }
const gate = (value: string) => [{ field: 'gate', op: 'eq', value }]
const row = { id, version: 1, values: { gate: 'Open' }, ruleStates: { phase: { optionKeys: ['old'] } } }

it('applies the first matching option rule against the requested row without saving or fetching', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const schema = recordSchema.parse({ object, revision: 'r', maxHops: 1, fields: { gate: selector,
    phase: { ...selector, type: 'enum', attributes: [{ ...selector.attributes[0], key: 'phase' }],
      settings: { options: ['old', 'new', { key: 'inactive', active: false }] },
      optionRules: [
        { conditions: gate('Closed'), optionKeys: [] },
        { conditions: gate('Lock'), optionKeys: ['new', 'inactive'] },
        { input: 'persisted', conditions: gate('Open'), optionKeys: ['old'] },
      ] },
  } })
  const props: Parameters<typeof useCalculationPreview>[0] = { ...initial, schema, record: row }
  const { result, rerender } = renderHook(useCalculationPreview, { initialProps: props })
  const options = () => result.current.project(row).ruleStates.phase.optionKeys
  act(() => { result.current.previewValues!(() => ({ gate: 'Lock' }), 'gate') })
  expect(options()).toEqual(['new'])
  act(() => { result.current.previewValues!(() => ({ gate: 'Closed' }), 'gate') })
  expect(options()).toEqual([])
  act(() => { result.current.previewValues!(() => ({ gate: 'Other' }), 'gate') })
  expect(options()).toEqual(['old'])
  rerender({ ...initial, schema, record: undefined, draft: { id, revision: 1, values: {} } })
  expect(options()).toEqual(['old', 'new'])
  await settle()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps inaccessible conditions on the server and discards stale preview hints', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockResolvedValue(Response.json({
    version: 1, schemaRevision: 'r', ruleStates: { link: { allowCreateRelation: true }, memo: { visible: true } },
  }))
  vi.stubGlobal('fetch', fetch)
  const source = { ...row, ruleStates: { link: { allowCreateRelation: false }, memo: { visible: false } } }
  const schema: Schema = { ...initial.schema, fields: { ...initial.schema.fields, gate: selector, link: { ...selector, relation: 'one', conditionalCreation: true },
    memo: { ...selector, attributes: [{ ...selector.attributes[0], key: 'memo' }], rules: { visible: gate('Bad') } } } }
  const { result } = renderHook(() => useCalculationPreview({ ...initial, schema, record: source }))
  const hints = () => result.current.project(source).ruleStates
  let cancel!: () => void
  for (const value of ['Bad', 'Other']) {
    act(() => { cancel = result.current.previewValues!(() => ({ gate: value }), 'gate') })
    expect(hints().link.allowCreateRelation).toBe(false)
    expect(hints().memo.visible).toBe(value === 'Other')
  }
  expect(fetch).not.toHaveBeenCalled()
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  expect(hints().link.allowCreateRelation).toBe(true)
  act(cancel)
  expect(hints().link.allowCreateRelation).toBe(false)
})

it('compares local fields before blur while preserving the write channel, capability and persisted flag', () => {
  const field = (key: string) => ({ ...selector, attributes: [{ ...selector.attributes[0], key }] })
  const rules = { editable: [{ op: 'or', args: [
    { field: 'gate', op: 'eq', value: { field: 'limit' } },
    { field: '$persisted', op: 'eq', value: true },
  ] }] }
  const schema: Schema = { ...initial.schema, fields: {
    gate: selector, limit: field('limit'), memo: { ...field('memo'), rules },
    inverse: { ...field('inverse'), settings: { editability: 'read_only' }, rules },
    restricted: { ...field('restricted'), settings: { editability: 'read_only' }, create: false, update: false, rules },
    integration: { ...field('integration'), settings: { editability: 'api_only' }, rules },
  } }
  const draft = { id, revision: 1, values: { gate: 'Open', limit: 'Lock' } }
  const props: Parameters<typeof useCalculationPreview>[0] = { ...initial, schema, draft, record: undefined }
  const { result, rerender } = renderHook(useCalculationPreview, { initialProps: props })
  const states = (gate: string) => result.current.project({ values: { gate, limit: 'Lock' }, ruleStates: {} }).ruleStates
  expect(states('Open')).toMatchObject({ memo: { editable: true }, inverse: { editable: false }, integration: { editable: false } })
  expect(states('Lock')).toMatchObject({ memo: { editable: false }, inverse: { editable: true }, restricted: { editable: false } })
  rerender({ ...initial, schema, record: row })
  expect(states('Open')).toMatchObject({ memo: { editable: false }, inverse: { editable: true }, restricted: { editable: false } })
})

it('keeps server hints until the next projection without requesting validation for a private rule', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const draft = { id, revision: 2, values: {}, ruleStates: { gate: { visible: false } } }
  const schema = { ...initial.schema, fields: { gate: selector } }
  const { result } = renderHook(() => useCalculationPreview({ ...initial, schema, record: undefined, draft, edits: { qty: 5 } }))
  await settle()
  expect(fetch).not.toHaveBeenCalled()
  expect(result.current.project(draft).ruleStates.gate.visible).toBe(false)
})

it('coalesces server-only previews for affected inputs on drafts and saved cards without calculations', async () => {
  vi.useFakeTimers()
  const hints = { review: { allowCreateRelation: false } }
  const fetch = vi.fn().mockImplementation((_url, init) => {
    const { revision, version } = JSON.parse(init.body)
    return Response.json({ revision, version, schemaRevision: 'r', ruleStates: { review: { allowCreateRelation: true } } })
  })
  vi.stubGlobal('fetch', fetch)
  const schema = recordSchema.parse({ object, revision: 'r', maxHops: 1, fields: {
    gate: { ...selector, previewRules: true },
    review: { ...selector, relation: 'one', conditionalCreation: true, attributes: [] },
  } })
  const draft = { id, revision: 2, values: { gate: 'old' }, ruleStates: hints }
  const props: Parameters<typeof useCalculationPreview>[0] = { ...initial, schema, draft, record: undefined }
  const { result, rerender } = renderHook(useCalculationPreview, { initialProps: props })
  const allowed = () => result.current.project(draft).ruleStates.review.allowCreateRelation
  rerender({ ...props, edits: { qty: 3 } })
  await settle()
  expect(fetch).not.toHaveBeenCalled()
  for (const gate of ['a', 'ab', 'abc']) rerender({ ...props, edits: { gate, qty: 3 } })
  expect(allowed()).toBe(false)
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  expect(allowed()).toBe(true)
  rerender({ ...props, edits: { gate: 'abc', qty: 4 } })
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  rerender({ ...props, edits: { gate: 'old', qty: 4 } })
  expect(allowed()).toBe(false)
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  rerender({ ...initial, schema, record: row })
  act(() => { result.current.previewValues!(() => ({ qty: 3 }), 'qty') })
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  act(() => { result.current.previewValues!(() => ({ gate: 'new' }), 'gate') })
  await settle()
  expect(allowed()).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(2)
})
