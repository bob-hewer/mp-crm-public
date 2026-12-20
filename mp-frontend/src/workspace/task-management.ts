import type { AccessDraft, GrantPolicy } from './access-levels'
import type { Grant } from './builder-model'

const groups = [
  ['TaskList'], ['TaskFolder'], ['TaskBoard'], ['TaskStage'], ['TaskType'],
  ['PlanningResource', 'ResourceSection', 'ResourceWorkingHours'], ['Booking', 'Occupancy'],
]

const actions = ['create', 'update', 'delete', 'relate']
const management = (g: Grant) => actions.includes(g.action) || g.action === 'assign'

export function taskManagement(roleId: string, policies: Record<string, GrantPolicy>, drafts: Record<string, AccessDraft>,
  label: (object: string) => string, change?: (object: string, draft: AccessDraft) => void) {
  return groups.flatMap(([key, ...others]) => {
    const objects = [key, ...others].filter(name => policies[name])
    if (!objects.length) return []
    // A legacy role may manage only some fields or a subset of resources.
    // Turning management off and back on must restore that exact policy.
    // A legacy read-only reservation policy still exposes occupancy.
    // It must be possible to turn that access off without expanding it.
    const active = (grant: Grant) => management(grant) || key === 'Booking' && grant.action === 'read'
    const original = objects.some(name => policies[name].grants.some(active))
    const enabled = objects.some(name => (drafts[name]?.grants ?? policies[name].grants).some(active))
    return [{ key, name: label(key), enabled, change: change && ((allow: boolean) => {
      for (const name of objects) {
        const baseline = policies[name].grants
        const grants = key === 'Booking' && !allow ? [] : baseline.filter(g => !management(g))
        if (allow && !original) {
          if (!grants.some(g => g.action === 'read')) grants.push({ roleId, action: 'read', scope: 'all' })
          for (const action of actions) grants.push({ roleId, action, scope: 'all' })
        }
        change(name, { baseline, grants: allow === original ? baseline : grants })
      }
    }) }]
  })
}

// Adding booking to a blank role also needs the picker and category names.
// Keep any existing read scopes and field restrictions, including drafts.
export function bookingDependencies(roleId: string, policies: Record<string, GrantPolicy>, changes: Record<string, Grant[]>) {
  if (!changes.Booking?.some(management)) return
  for (const object of ['PlanningResource', 'ResourceSection']) {
    const grants = changes[object] ?? policies[object]?.grants
    if (grants && !grants.some(g => g.action === 'read')) {
      changes[object] = [...grants, { roleId, action: 'read', scope: 'all' }]
    }
  }
}
