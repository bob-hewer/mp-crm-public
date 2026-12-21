import { expect, it } from 'vitest'
import { catalogIconNames } from '../ui/CatalogIcon'
import { catalogColors } from '../ui/catalog-colors'
import { addNode, availableReferences, buttonSchema, canConnect, changeGraph, draftSchema, moveSteps, stepLocations, graphProblem, newDraft, removeNode, saveDefinition } from './workflow-model'

it('accepts the shared button catalog and legacy actions and rejects contradictory glyph settings', () => {
  expect(catalogColors.filter(color => !buttonSchema.safeParse({ color }).success)).toEqual([])
  expect(catalogIconNames.filter(icon => !buttonSchema.safeParse({ icon }).success)).toEqual([])
  expect(buttonSchema.safeParse({ icon: 'play', color: 'slate' }).success).toBe(true)
  expect(buttonSchema.safeParse({ hideIcon: true }).success).toBe(true)
  expect(buttonSchema.safeParse({ hideIcon: true, iconOnly: true }).success).toBe(false)
  expect(buttonSchema.safeParse({ hideIcon: true, icon: 'bolt' }).success).toBe(false)
})

it('inserts a branch before the end, edits one path and reconnects its successor on removal', () => {
  const draft = newDraft('Album', false, 'Review', true).definition
  expect(draft).toMatchObject({ start: '', draftTrigger: 'action', nodes: {} })
  expect(draft.placements).toBeUndefined()
  const terminal = addNode(draft, '', 'next', 'end', 'end')
  const branch = addNode(terminal, 'end', 'next', 'review', 'approval')
  expect(branch.start).toBe('review')
  expect(branch.nodes.review).toMatchObject({ assignee: { ref: 'context.actor' }, next: 'end', else: 'end' })
  const wait = addNode(branch, 'review', 'else', 'later', 'wait')
  expect(wait.nodes.review.next).toBe('end')
  expect(wait.nodes.review.else).toBe('later')
  expect(wait.nodes.later).toMatchObject({ next: 'end', seconds: 60 })
  expect(graphProblem(wait)).toBeUndefined()
  expect(removeNode(wait, 'later')).toEqual(branch)
  expect(draft.start).toBe('')
})

it('identifies bad edges and cycles before publication without preventing incomplete drafts', () => {
  const draft = addNode(newDraft('Album').definition, 'end', 'next', 'later', 'wait')
  draft.nodes.later.next = 'later'
  expect(graphProblem(draft)).toMatchObject({ kind: 'cycle', node: 'later' })
  draft.nodes.later.next = 'unknown'
  expect(graphProblem(draft)).toEqual({ kind: 'missingNext', node: 'later', branch: 'next' })
  expect(saveDefinition(draft).nodes.later.next).toBe('unknown')
})

it('offers parsed response values only after a direct request', () => {
  const draft = newDraft('Album').definition
  draft.start = 'fetch'
  draft.nodes = {
    fetch: { kind: 'http', next: 'send', http: { method: 'GET', origin: 'https://api.example.org', url: { literal: '/items' } } },
    send: { kind: 'http', next: 'done' }, done: { kind: 'end' },
  }
  const refs = availableReferences(draft, 'done')
  expect(refs).toEqual(expect.arrayContaining(['fetch.status', 'fetch.body', 'fetch.contentType']))
  expect(refs).not.toContain('send.status')
})

it('suggests only outputs shared by every path into a step', () => {
  const terminal = addNode(newDraft('Album').definition, '', 'next', 'end', 'end')
  const graph = addNode(terminal, 'end', 'next', 'load', 'read')
  graph.scope = 'record'
  expect(addNode(graph, 'load', 'next', 'edit', 'update').nodes.edit.commands).toEqual([
    { op: 'update', object: 'Album', id: { ref: 'context.id' }, version: { ref: 'context.version' } },
  ])
  graph.nodes.load.fields = ['amount']
  graph.parameters = { user: { kind: 'uuid' } }
  const branch = addNode(graph, 'load', 'next', 'check', 'condition')
  const next = addNode(branch, 'check', 'else', 'write', 'command')
  expect(availableReferences(next, 'end')).toEqual([
    'context.actor', 'context.id', 'context.version', 'input.user', 'load.id', 'load.version', 'load.amount',
  ])
  expect(availableReferences(next, 'load')).toEqual(['context.actor', 'context.id', 'context.version', 'input.user'])
})

it('round trips every supported binding without dropping missing optional keys or literal null', () => {
  const definition = {
    label: 'Review', object: 'Album', start: 'update', scope: 'record', trigger: { events: ['create'] },
    nodes: { update: { kind: 'command', commands: [{
      op: 'update', object: 'Album', id: { ref: 'context.id' }, version: { literal: 1 },
      values: { name: { literal: null }, amount: { expression: '{input.qty} + 1' }, lines: { literal: [{ literal: 4 }] } },
    }] } },
  }
  const result = draftSchema.parse({ revision: 1, published: 0, definition })
  expect(saveDefinition(result.definition)).toEqual(definition)
  const unfinished = { ...result.definition, nodes: { stop: { kind: 'condition' as const, test: { json: 'bad' } } } }
  const wire = saveDefinition(unfinished, 'schedule')
  expect(wire.nodes.stop.test).toEqual({ draft: { kind: 'json', source: 'bad' } })
  expect(draftSchema.parse({ revision: 1, published: 0, definition: wire }).definition)
    .toMatchObject({ ...unfinished, draftTrigger: 'schedule' })
})

it('keeps task presets and a loop body on the parent graph without persisting return paths', () => {
  const end = addNode(newDraft('Album').definition, '', 'next', 'end', 'end')
  const read = addNode(end, 'end', 'next', 'tasks', 'readTask')
  const loop = addNode(read, 'tasks', 'next', 'batch', 'foreach')
  const graph = changeGraph(loop, loop.nodes.batch.body!, graph => addNode(graph, '', 'next', 'edit', 'updateTask'))
  const placed = moveSteps(graph, new Map([['edit', { x: 120, y: -32 }]]))
  const wire = saveDefinition(placed)
  expect(wire.nodes.tasks).toMatchObject({ kind: 'read', object: 'Task', query: { limit: 50 } })
  expect(wire.nodes.batch).toMatchObject({ items: { ref: 'tasks.items' }, next: 'end', body: {
    start: 'edit', nodes: { edit: { kind: 'command', position: { x: 120, y: -32 }, commands: [{ op: 'update', object: 'Task' }] } },
  } })
  expect(wire.nodes.batch.body?.nodes.edit.next).toBeUndefined()
  expect(graphProblem(placed)).toBeUndefined()
  expect(graphProblem(loop)?.kind).toBe('emptyLoop')
  const locations = stepLocations(placed)
  expect(locations.get('edit')?.inherited).toEqual(expect.arrayContaining([
    'loop.item.id', 'loop.item.version', 'loop.index', 'tasks.items', 'tasks.ids', 'tasks.total',
  ]))
  expect(canConnect(placed, locations, 'edit', 'next', 'end')).toBe(false)
  expect(canConnect(placed, locations, 'batch', 'next', 'tasks')).toBe(false)
  expect(availableReferences(placed, 'end')).not.toContain('edit.id')
  expect(draftSchema.parse({ revision: 1, published: 0, definition: wire }).definition).toEqual(placed)
})

it('keeps the query row fields in a branch loop when its parent is serialized before the query', () => {
  const write = { kind: 'command', commands: [{ object: 'Task', op: 'update',
    id: { ref: 'loop.item.id' }, version: { ref: 'loop.item.version' }, values: { name: { ref: 'loop.item.name' } },
  }] }
  const each = { kind: 'foreach', items: { ref: 'readTask.items' }, limit: 50, body: { start: 'write', nodes: { write } } }
  const { definition } = draftSchema.parse({ revision: 1, published: 0, definition: {
    ...newDraft('Task').definition, start: 'readTask', nodes: {
      parallel: { kind: 'parallel', branches: [
        { start: 'each', nodes: { each } },
        { start: 'wait', nodes: { wait: { kind: 'wait', seconds: 10 } } },
      ] },
      readTask: { kind: 'read', object: 'Task', query: { limit: 50 }, fields: ['name'], next: 'parallel' },
    },
  } })
  expect(stepLocations(definition).get('write')?.inherited).toEqual(expect.arrayContaining([
    'loop.item.id', 'loop.item.version', 'loop.item.name',
  ]))
})

it('preserves task columns, call context and nested literal values including nulls', () => {
  const definition = { ...newDraft('Task').definition, start: 'ask', nodes: {
    ask: { kind: 'form', delivery: 'inline', form: { rows: { kind: 'json[]', columns: {
      owner: { kind: 'uuid', target: 'User' }, value: { kind: 'text', options: ['A', 'B'] },
    } } }, next: 'each' },
    each: { kind: 'foreach', items: { ref: 'ask.rows' }, limit: 10, body: { start: 'write', nodes: {
      write: { kind: 'command', label: 'Store', commands: [{ op: 'create', object: 'Task', values: {
        ownerId: { ref: 'loop.item.owner' }, rows: { literal: [1, null] },
      } }] },
    } }, next: 'child' },
    child: { kind: 'call', mode: 'context', process: 'review', next: 'exit' },
    exit: { kind: 'end', result: { ref: 'child.result' } },
  } }
  const parsed = draftSchema.parse({ revision: 1, published: 0, definition }).definition
  expect(saveDefinition(parsed)).toEqual(definition)
  expect(stepLocations(parsed).get('write')?.inherited).toContain('loop.item.owner')
  expect(availableReferences(parsed, 'exit')).toContain('child.result')
})
