import {
  addNode, branching, changeGraph, innerGraph, isInner, removeNode, stepBlock, stepLocations, triggerId,
  type Branch, type Definition, type Location,
} from './workflow-model'

// Dragging a split with two different continuations would throw away a route.
// Both an empty loop and the last edge of a body are drawn as return arrows,
// but neither should write a reference to its owner into the inner graph.
export function canSplice(locations: Map<string, Location>, id: string, source: string, branch: Branch) {
  const entry = locations.get(id)
  const moving = entry?.step
  if (!moving || moving.kind === 'end' || branching(moving.kind) && moving.next !== moving.else) return false
  if (source === triggerId) return !!entry.owner || entry.graph.start !== id
  let origin = locations.get(source)
  if (!origin || source === id) return false
  if (isInner(branch)) {
    const graph = innerGraph(origin.step, branch)
    if (!graph || graph.start === id) return false
  } else if (origin.step[branch] === id || (branch === 'else' && !branching(origin.step.kind))) return false
  while (origin?.owner) {
    if (origin.owner === id) return false
    origin = locations.get(origin.owner)
  }
  return true
}

export function spliceStep(definition: Definition, locations: Map<string, Location>, id: string, source: string, branch: Branch) {
  const moving = locations.get(id)
  if (!moving || !canSplice(locations, id, source, branch)) return
  const detached = changeGraph(definition, moving.graph, local => removeNode(local, id))
  const origin = stepLocations(detached).get(source)
  const target = source === triggerId ? detached : isInner(branch) ? innerGraph(origin?.step, branch) : origin?.graph
  if (!target) return
  return changeGraph(detached, target, local => {
    // Reuse palette insertion semantics for entries, terminal steps and joins.
    const result = addNode(local, isInner(branch) ? '' : source, branch === 'else' ? 'else' : 'next', id, stepBlock(moving.step))
    const next = result.nodes[id].next
    result.nodes[id] = { ...moving.step, next, ...(branching(moving.step.kind) && { else: next }) }
    return result
  })
}
