import { expect, it } from 'vitest'
import { addNode, availableReferences, draftSchema, graphProblem, newDraft, removeNode, saveDefinition } from './workflow-model'

it('inserts a branch before the end, edits one path and reconnects its successor on removal', () => {
  const draft = newDraft('Album').definition
  expect(draft).toMatchObject({ start: '', placements: ['button'], nodes: {} })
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
  expect(graphProblem(draft)).toBe('cycle')
  draft.nodes.later.next = 'unknown'
  expect(graphProblem(draft)).toBe('edges')
  expect(saveDefinition(draft).nodes.later.next).toBe('unknown')
})

it('suggests only outputs shared by every path into a step', () => {
  const terminal = addNode(newDraft('Album').definition, '', 'next', 'end', 'end')
  const graph = addNode(terminal, 'end', 'next', 'load', 'read')
  graph.scope = 'record'
  graph.nodes.load.fields = ['amount']
  graph.parameters = { user: { kind: 'uuid' } }
  const branch = addNode(graph, 'load', 'next', 'check', 'condition')
  const next = addNode(branch, 'check', 'else', 'write', 'command')
  expect(availableReferences(next, 'end')).toEqual([
    'context.actor', 'context.id', 'input.user', 'load.id', 'load.version', 'load.amount',
  ])
  expect(availableReferences(next, 'load')).toEqual(['context.actor', 'context.id', 'input.user'])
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
  expect(() => saveDefinition({ ...result.definition, nodes: { stop: { kind: 'condition', test: { json: 'bad' } } } })).toThrow()
})
