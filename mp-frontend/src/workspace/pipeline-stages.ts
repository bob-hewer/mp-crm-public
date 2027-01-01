export const stageRoles = ['start', 'success', 'failure'] as const
export type StageRoles = Partial<Record<typeof stageRoles[number], string>>

export const initialRoles = { start: 'new', success: 'won', failure: 'lost' }

export function assignStageRole(roles: StageRoles, role: keyof StageRoles, key?: string): StageRoles {
  const other = key && stageRoles.find(item => item !== role && roles[item] === key)
  return { ...roles, ...other && { [other]: roles[role] }, [role]: key }
}

export function initialStages(labels: Record<typeof stageRoles[number] | 'normal', string>) {
  return [
    { key: initialRoles.start, label: labels.start, color: '#3b82f6' },
    { key: 'work', label: labels.normal, color: '#8b5cf6' },
    { key: initialRoles.success, label: labels.success, color: '#16a34a' },
    { key: initialRoles.failure, label: labels.failure, color: '#e11d48' },
  ]
}

// Roles bind to stable option keys. Order only arranges columns and suggests
// a route through the ordinary stages until the author sets a custom route.
export function stagePlan(keys: string[], roles: StageRoles, moves = new Map<string, string[]>(), reopen = false) {
  const { start, success, failure } = roles
  if (!start || !success || keys.length > 200 || !keys.includes(start) || !keys.includes(success) || start === success ||
    failure && (!keys.includes(failure) || failure === start || failure === success)) return
  const stages = keys.map(key => ({ key, kind: stageRoles.find(role => roles[role] === key) ?? 'normal' } as const))
  const active = [start, ...stages.filter(stage => stage.kind === 'normal').map(stage => stage.key)]
  const destinations = new Map(active.map((from, i) =>
    [from, moves.get(from) ?? [active[i + 1] ?? success, ...failure ? [failure] : []]]))
  const transitions = [...destinations].flatMap(([from, targets]) => targets.map(to => ({ from, to })))
  if (reopen) {
    transitions.push({ from: success, to: start })
    if (failure) transitions.push({ from: failure, to: start })
  }
  return { stages, transitions, destinations, start }
}
