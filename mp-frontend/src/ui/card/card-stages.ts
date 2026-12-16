export type StageAction = { to: string; kind: 'move' | 'cancel' | 'complete' | 'reopen' }
export type StageGraph = {
  stages: string[]; success?: string; failure?: string; completeLabel?: string; cancelLabel?: string
}

// Only the configured order determines the prefix. A permitted backward
// move activates an existing arrow. The log can load independently.
export function arrows(current: string, graph: StageGraph | undefined, transitions: StageAction[]) {
  const stages = graph?.stages.filter(key => key !== graph.success && key !== graph.failure) ?? []
  const index = stages.indexOf(current)
  const prefix = stages.slice(0, Math.max(0, index))
  const moves = new Set(transitions.filter(edge => edge.kind === 'move').map(edge => edge.to))
  const next = stages.slice(index + 1).filter(key => moves.has(key))
  // A restricted schema can omit the graph while still allowing individual actions.
  for (const key of stages) moves.delete(key)
  return [...prefix, current, ...next, ...moves]
}

export function stageWindow(stages: string[], current: string, width: number) {
  // Keep the current step and the next branch together on a compact card.
  const count = Math.max(width >= 260 ? 2 : 1, Math.floor((width - 88) / 132))
  const start = Math.max(0, Math.min(stages.indexOf(current) - Math.floor((count - 1) / 2), stages.length - count))
  return stages.slice(start, start + count)
}

export function elapsed(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => value.toString().padStart(2, '0')).join(':')
}
