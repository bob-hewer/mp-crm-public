import { expect, it } from 'vitest'
import type { Definition } from './builder-model'
import {
  activatePipeline, addPipeline, canLink, graphIssue, readGraph, removeStage, saveStage, stageOptions, writeGraph,
} from './pipeline-editor'

const labels = { stage: 'Stage', start: 'New', normal: 'Working', success: 'Won', failure: 'Lost' }
const existing: Definition = {
  settings: { label: 'Order', indexes: { fields: [{ field: 'name', unique: true }] } },
  fields: {
    stage: { type: 'short_text' },
    phase: { type: 'enum', settings: { required: true, defaultValue: 'queue', options: [
      'work', { key: 'queue', label: 'В очереди', color: '#123456', description: 'Original' },
      { key: 'unused', label: 'Unused', active: false }, 'won', 'lost',
    ] } },
  },
}

it('activates a stage graph without taking over an unrelated field', () => {
  const draft = activatePipeline(existing, undefined, labels)
  const graph = readGraph(draft)!
  expect(graph.field).toBe('stage2')
  expect(draft.fields).toMatchObject(existing.fields!)
  expect(draft.settings).toMatchObject(existing.settings!)
  expect(graphIssue(graph)).toBeUndefined()
  expect(existing.settings).not.toHaveProperty('pipeline')
})

it('binds only active options and preserves the original default and authored option metadata', () => {
  const draft = activatePipeline(existing, 'phase', labels)
  const graph = readGraph(draft)!
  expect(graph.stages.map(stage => stage.key)).toEqual(['queue', 'work', 'won', 'lost'])
  expect(draft.fields).toEqual(existing.fields)
  const changed = saveStage(draft, graph, { ...graph.stages[0], required: ['name'] }, 'Waiting', '#654321', 0)
  expect(changed.fields?.phase.settings?.options).toEqual(['work', {
    key: 'queue', label: 'Waiting', color: '#654321', description: 'Original',
  }, { key: 'unused', label: 'Unused', active: false }, 'won', 'lost'])
  expect(readGraph(changed)?.stages[0].required).toEqual(['name'])
  expect(existing.fields?.phase.settings?.defaultValue).toBe('queue')
})

it('moves the start role and its configured default together', () => {
  const draft = activatePipeline(existing, 'phase', labels)
  const graph = readGraph(draft)!
  const next = saveStage(draft, graph, { ...graph.stages[1], kind: 'start' }, 'work', '', 0)
  expect(readGraph(next)?.stages.slice(0, 2)).toEqual([{ key: 'work', kind: 'start' }, { key: 'queue', kind: 'normal' }])
  expect(next.fields?.phase.settings?.defaultValue).toBe('work')
})

it('removes incident edges without deleting a record option and supports restoring that option', () => {
  const draft = activatePipeline(existing, 'phase', labels)
  const next = removeStage(readGraph(draft)!, 'work')
  expect(next.transitions.every(item => item.from !== 'work' && item.to !== 'work')).toBe(true)
  expect(stageOptions(writeGraph(draft, next), 'phase').some(option => option.key === 'work')).toBe(true)
  expect(graphIssue(next)).toBe('unreachable')
  const restored = saveStage(draft, next, { key: 'work', kind: 'normal' }, 'Working', '', 1)
  expect(stageOptions(restored, 'phase').filter(option => option.key === 'work')).toHaveLength(1)
})

it('checks reachability without counting reopen edges and prevents illegal pairs', () => {
  const graph = readGraph(activatePipeline(existing, 'phase', labels))!
  expect(canLink(graph, 'won', 'lost')).toBe(false)
  expect(canLink(graph, 'won', 'queue')).toBe(true)
  expect(canLink(graph, 'queue', 'queue')).toBe(false)
  expect(canLink(graph, 'queue', 'work')).toBe(false)
  expect(canLink(graph, 'queue', 'work', 0)).toBe(true)
  expect(graphIssue({ ...graph, transitions: [{ from: 'queue', to: 'won' }, { from: 'won', to: 'work' },
    { from: 'work', to: 'lost' }] })).toBe('unreachable')
  expect(graphIssue({ ...graph, perAssignee: 3 })).toBe('missingAssignee')
})

it('retains authored stage conditions and effect values through unrelated changes', () => {
  const draft = activatePipeline(existing, 'phase', labels)
  const graph = readGraph(draft)!
  graph.stages[0].exit = [{ op: 'not', args: [{ field: 'amount', op: 'lt', value: '5.10' }] }]
  graph.transitions[0].effects = [{ kind: 'set', field: 'price', value: { value: '45.00', currency: 'EUR' } }]
  const next = writeGraph(draft, { ...graph, wip: 8 })
  expect(readGraph(next)).toEqual({ ...graph, wip: 8 })
  expect(next.fields).toEqual(draft.fields)
})

it('prepares a standalone enum before activation on populated objects, with no business transition', () => {
  const draft = activatePipeline(existing, undefined, labels, true)
  expect(draft.settings).toEqual(existing.settings)
  expect(draft.fields?.stage2).toMatchObject({ type: 'enum' })
  const next = activatePipeline(draft, 'stage2', labels)
  expect(readGraph(next)?.field).toBe('stage2')
  expect(next.fields).toEqual(draft.fields)
})

it('preserves the shared catalog binding without writing labels back to the enum', () => {
  const id = 'cfc047b3-2284-47de-be2a-86757f959940'
  const catalogs = { [id]: { name: 'Stages', options: ['open', 'done', 'cancelled'] } }
  const source: Definition = {
    fields: { phase: { type: 'enum', settings: { optionSource: { kind: 'catalog', catalogId: id } } } },
  }
  expect(stageOptions(source, 'phase', catalogs)).toHaveLength(3)
  const draft = activatePipeline(source, 'phase', labels, false, catalogs)
  const graph = readGraph(draft)!
  const next = saveStage(draft, graph, { ...graph.stages[0], wip: 3 }, 'unchanged', '', 0, catalogs)
  expect(next.fields).toEqual(source.fields)
  expect(next.settings).not.toHaveProperty('optionCatalogs')
})

it('appends new stages to the published catalog without modifying existing entries or losing earlier draft changes', () => {
  const optionSource = { kind: 'catalog', catalogId: '44efaf33-b883-48ca-8007-f7a791c6a9c5' }
  const original = ['open', { key: 'done', label: 'Done', id: 'terminal', color: 'green', labels: { ru: 'Готово' } }, 'cancelled']
  const catalogs = { [optionSource.catalogId]: { name: 'Statuses', options: original } }
  const draft = activatePipeline({ fields: { stage: { type: 'enum', settings: { optionSource } } } }, 'stage', labels, false, catalogs)
  const add = (source: Definition, key: string, label: string, flags = {}) =>
    saveStage(source, readGraph(source)!, { key, kind: 'normal' }, label, '', 1,
      { [optionSource.catalogId]: { ...catalogs[optionSource.catalogId], ...flags } })
  expect(add(draft, 'review', 'Review', { multiUse: true })).toBe(draft)
  expect(add(draft, 'review', 'Review', { readOnly: true })).toBe(draft)
  const next = add(add(draft, 'review', 'Review'), 'queue', 'Queue')
  expect(next.fields?.stage.settings).toEqual({ optionSource,
    options: [...original, { key: 'review', label: 'Review' }, { key: 'queue', label: 'Queue' }] })
  expect(stageOptions(next, 'stage', catalogs).map(item => item.key)).toEqual(['open', 'done', 'cancelled', 'review', 'queue'])
})

it('adds another graph after publishing the selector, reusing free options even on a shared catalog', () => {
  const first = activatePipeline({}, undefined, labels)
  const second = addPipeline(first, 'support', 'Support', 'Main', 'Pipeline')
  const optionSource = { kind: 'catalog', catalogId: 'cd154423-9338-40e6-b2b9-699b44bdd092' }
  const settings = { label: 'Pipeline', optionSource, defaultValue: 'main' }
  const source = { ...second, fields: { ...second.fields, pipeline: { type: 'enum', settings } } }
  const options = ['main', 'support', 'orders', { key: 'old', label: 'Old', active: false }]
  const list = { name: 'Pipelines', options }
  const shared = { [optionSource.catalogId]: { ...list, multiUse: true } }
  const reuse = addPipeline(source, 'orders', '', '', '', shared)
  expect(readGraph(reuse, 'orders')?.key).toBe('orders')
  expect(reuse.fields).toEqual(source.fields)
  expect(addPipeline(source, 'old', '', '', '', shared)).toBe(source)
  expect(addPipeline(source, 'quotes', 'Quotes', '', '', shared)).toBe(source)
  const next = addPipeline(source, 'quotes', 'Quotes', '', '', { [optionSource.catalogId]: list })
  expect(next.fields?.pipeline.settings).toEqual({ ...settings, options: [...options, { key: 'quotes', label: 'Quotes' }] })
})
