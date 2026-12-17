import { expect, it } from 'vitest'
import { graphProblem, newDraft, stepLocations, triggerId, type Definition } from './workflow-model'
import { canSplice, spliceStep } from './workflow-splice'

function route(): Definition {
  return { ...newDraft('Album').definition, start: 'before', nodes: {
    before: { kind: 'wait', seconds: 17, label: 'Delay', next: 'choose' },
    choose: { kind: 'condition', next: 'split', else: 'end' },
    split: { kind: 'parallel', next: 'end', branches: [
      { start: 'left', nodes: { left: { kind: 'wait', seconds: 3 } } },
      { start: 'loop', nodes: { loop: { kind: 'foreach', body: { start: 'inner', nodes: {
        inner: { kind: 'wait', seconds: 8 },
      } } } } },
    ] },
    end: { kind: 'end' },
  } }
}

it('rewires the chosen condition arm and the trigger without touching the other arm', () => {
  const draft = route()
  const changed = spliceStep(draft, stepLocations(draft), 'before', 'choose', 'else')!
  expect(changed.start).toBe('choose')
  expect(changed.nodes.choose).toMatchObject({ next: 'split', else: 'before' })
  expect(changed.nodes.before).toMatchObject({ next: 'end', label: 'Delay', seconds: 17 })
  expect(graphProblem(changed)).toBeUndefined()
  expect(spliceStep(changed, stepLocations(changed), 'before', triggerId, 'next')).toEqual(route())
  expect(draft).toEqual(route())
})

it('splices an existing step into a parallel entry and then onto a nested loop return', () => {
  const draft = route()
  const next = spliceStep(draft, stepLocations(draft), 'before', 'split', 'branch0')!
  expect(next.nodes.split.branches?.[0]).toMatchObject({ start: 'before', nodes: { before: { next: 'left' } } })
  const changed = spliceStep(next, stepLocations(next), 'before', 'inner', 'next')!
  expect(changed.nodes.split.branches?.[0]).toEqual(draft.nodes.split.branches?.[0])
  const body = stepLocations(changed).get('loop')?.step.body
  expect(body?.nodes.inner.next).toBe('before')
  expect(body?.nodes.before.next).toBeUndefined()
  expect(graphProblem(changed)).toBeUndefined()
})

it('keeps independent branch paths intact and refuses insertion into a descendant or onto the same edge', () => {
  const draft = route()
  const locations = stepLocations(draft)
  expect(canSplice(locations, 'before', triggerId, 'next')).toBe(false)
  expect(canSplice(locations, 'split', 'inner', 'next')).toBe(false)
  expect(canSplice(locations, 'loop', 'loop', 'body')).toBe(false)
  expect(canSplice(locations, 'choose', 'inner', 'next')).toBe(false)
  expect(canSplice(locations, 'end', 'left', 'next')).toBe(false)
})
