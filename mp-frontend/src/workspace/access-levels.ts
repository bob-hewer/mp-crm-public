import { setting, type Grant, type ObjectSummary, type Policy } from './builder-model'

export const roleActions = ['read', 'create', 'update', 'delete', 'relate', 'assign',
  'read_feed', 'comment', 'attach', 'protected_fields']
export type GrantPolicy = Pick<Policy, 'grants' | 'availableScopes' | 'ownerField'>

export function effectiveScope(policy: GrantPolicy, key: string) {
  return key === 'group' && !policy.availableScopes.includes('group') ? 'own' : key
}

export function canAssign(policy: GrantPolicy, item?: ObjectSummary) {
  return policy.availableScopes.includes('group') ||
    !!policy.ownerField && policy.ownerField !== 'createdBy' && setting(item, 'assigneeEnabled')?.value !== false
}

const order = ['none', 'own', 'group', 'all']
const binary = (action: string) => action === 'create' || action === 'protected_fields'

function widest(grants: Grant[]) {
  return grants.reduce((scope, grant) => order.indexOf(grant.scope) > order.indexOf(scope) ? grant.scope : scope, 'none')
}

// Display the effective limit without rewriting dormant group levels or
// losing exceptions on grants that an administrator hasn't touched.
export function operation(policy: GrantPolicy, role: string, action: string) {
  const grants = policy.grants.filter(grant => grant.roleId === role)
  const scope = (key: string) => effectiveScope(policy, widest(grants.filter(grant => grant.action === key)))
  const read = scope('read')
  const enabled = action === 'read' || read !== 'none'
  const options = binary(action) ? ['none', 'all'] : order.filter(level =>
    (level === 'none' || policy.availableScopes.includes(level)) &&
    (action === 'read' || order.indexOf(level) <= order.indexOf(read)))
  const current = scope(action)
  const value = !enabled ? 'none' : binary(action) && current !== 'none' ? 'all' :
    options.includes(current) ? current : read
  return { value, options, enabled, binary: binary(action) }
}

type Level = NonNullable<Grant['fieldAccess']>[string]

function access(grant: Grant, field: string): Level {
  return grant.fieldAccess?.[field] ?? (grant.fields && !grant.fields.includes(field) ? 'none' : 'all')
}

function union(levels: Level[]): Level {
  return levels.reduce((left, right) => order.indexOf(left) > order.indexOf(right) ? left : right, 'none')
}

// When two scopes are narrowed to the same level the persisted grant key
// must remain unique. Union only the grants covering that entire level.
// Pair each attribute with its own field before combining the grants.
function combine(grants: Grant[], scope: string, item?: ObjectSummary): Grant {
  if (grants.length === 1) return { ...grants[0], scope }
  const { action, roleId } = grants[0]
  const result: Grant = { action, roleId, scope }
  const fields = [...new Set(grants.flatMap(grant => Object.keys(grant.fieldAccess ?? {})))]
  if (grants.every(grant => grant.fields)) {
    result.fields = [...new Set(grants.flatMap(grant => grant.fields ?? []))]
  }
  if (fields.length) result.fieldAccess = Object.fromEntries(fields.map(field =>
    [field, union(grants.map(grant => access(grant, field)))]))
  const keys = [...new Set(grants.flatMap(grant => Object.keys(grant.attributeAccess ?? {})))]
  if (keys.length) result.attributeAccess = Object.fromEntries(keys.map(key => {
    const field = item?.fields?.find(field => field.attributes?.some(attr => attr.key === key))
    const levels = grants.map(grant => {
      const limit = grant.attributeAccess?.[key]
      // An omitted attribute of an undisclosed field cannot lift its denial.
      if (!field) return limit ?? 'none'
      const parent = access(grant, field.key)
      return limit && order.indexOf(limit) < order.indexOf(parent) ? limit : parent
    })
    return [key, union(levels)]
  }))
  return result
}

export function changeOperation(policy: GrantPolicy, original: Grant[], role: string, action: string, scope: string, item?: ObjectSummary) {
  const selected = (grant: Grant) => grant.roleId === role && grant.action === action
  const rest = policy.grants.filter(grant => !selected(grant))
  if (scope === 'none') return rest
  // Returning to the loaded level restores the original grants verbatim,
  // even if the operation was temporarily disabled in this draft.
  const baseline = original.filter(selected)
  const previous = policy.grants.filter(selected)
  const grants = baseline.length ? baseline : previous
  if (!grants.length) return [...rest, { roleId: role, action, scope }]
  const top = widest(grants)
  if (scope === effectiveScope(policy, top) || binary(action)) {
    return JSON.stringify(rest) === JSON.stringify(original.filter(grant => !selected(grant))) ? original : [...rest, ...grants]
  }
  const threshold = Math.min(order.indexOf(top), order.indexOf(scope))
  const narrower = grants.filter(grant => order.indexOf(grant.scope) < threshold)
  const merged = grants.filter(grant => order.indexOf(grant.scope) >= threshold)
  return [...rest, ...narrower, combine(merged, scope, item)]
}
