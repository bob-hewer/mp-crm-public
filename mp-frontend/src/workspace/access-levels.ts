import { accessLevel, setting, type FieldSummary, type Grant, type ObjectSummary, type Policy } from './builder-model'

export const roleActions = ['read', 'create', 'update', 'delete', 'relate', 'assign',
  'read_feed', 'comment', 'attach', 'protected_fields']
// The baseline includes field edits even while an operation is narrowed or
// disabled. Only grants are published, never the temporary baseline.
export type AccessDraft = { grants: Grant[]; baseline: Grant[] }
export type GrantPolicy = Pick<Policy, 'grants' | 'availableScopes' | 'ownerField'>

export function effectiveScope(policy: GrantPolicy, key: Level): Level {
  return key === 'group' && !policy.availableScopes.includes('group') ? 'own' : key
}

export function assigneeField(policy: GrantPolicy) {
  return policy.ownerField === 'createdBy' ? undefined : policy.ownerField
}

export function canAssign(policy: GrantPolicy, item?: ObjectSummary) {
  return policy.availableScopes.includes('group') ||
    !!assigneeField(policy) && setting(item, 'assigneeEnabled')?.value !== false
}

const order = accessLevel.options
const binary = (action: string) => action === 'create' || action === 'protected_fields'

function widest(grants: Grant[], scope: (grant: Grant) => Level = grant => grant.scope) {
  return grants.reduce<Level>((level, grant) => {
    const next = scope(grant)
    return order.indexOf(next) > order.indexOf(level) ? next : level
  }, 'none')
}

// Display the effective limit without rewriting dormant group levels or
// losing exceptions on grants that an administrator hasn't touched.
export function operation(policy: GrantPolicy, role: string, action: string) {
  const grants = policy.grants.filter(grant => grant.roleId === role)
  const scope = (key: string) => effectiveScope(policy, widest(grants.filter(grant => grant.action === key)))
  const read = scope('read')
  const enabled = action === 'read' || read !== 'none'
  const options: Level[] = binary(action) ? ['none', 'all'] : order.filter(level =>
    (level === 'none' || policy.availableScopes.includes(level)) &&
    (action === 'read' || order.indexOf(level) <= order.indexOf(read)))
  const current = scope(action)
  const value = !enabled ? 'none' : binary(action) && current !== 'none' ? 'all' :
    options.includes(current) ? current : read
  return { value, options, enabled, binary: binary(action), inherited: undefined }
}

type Level = NonNullable<Grant['fieldAccess']>[string]

function access(grant: Grant, field: string): Level {
  return grant.fieldAccess?.[field] ?? (grant.fields && !grant.fields.includes(field) ? 'none' : 'all')
}

function union(levels: Level[]): Level {
  return levels.reduce((left, right) => order.indexOf(left) > order.indexOf(right) ? left : right, 'none')
}

function limit(a: Level, b: Level) {
  return order.indexOf(a) < order.indexOf(b) ? a : b
}

function fieldScope(policy: GrantPolicy, role: string, action: string, key: string) {
  const grants = policy.grants.filter(grant => grant.roleId === role && grant.action === action)
  return effectiveScope(policy, widest(grants, grant => limit(grant.scope, access(grant, key))))
}

export function fieldOperation(policy: GrantPolicy, role: string, action: string, field: FieldSummary) {
  if (!field.grantActions?.includes(action)) return
  const parent = operation(policy, role, action)
  if (setting(field, 'protected')?.value && operation(policy, role, 'protected_fields').value === 'none') {
    return { ...parent, value: 'none', enabled: false }
  }
  const read = fieldScope(policy, role, 'read', field.key)
  const inherited = action === 'read' ? parent.value : limit(parent.value, read)
  const current = fieldScope(policy, role, action, field.key)
  const matchesParent = order.indexOf(current) >= order.indexOf(inherited)
  const value = inherited === 'none' ? 'none' : matchesParent ? 'inherit' : current
  const narrower = parent.options.filter(key => order.indexOf(key) < order.indexOf(inherited)).reverse()
  return { value, inherited, binary: parent.binary, enabled: inherited !== 'none', options: ['inherit', ...narrower] }
}

export function changeField(draft: AccessDraft, role: string, action: string, field: FieldSummary, scope: Level | 'inherit'): AccessDraft {
  const selected = (grant: Grant) => grant.roleId === role && grant.action === action
  const baseline = draft.baseline.some(selected) ? draft.baseline : [...draft.baseline, ...draft.grants.filter(selected)]
  const key = field.key
  function apply(grants: Grant[]) {
    const current = grants.filter(selected)
    const top = widest(current)
    return grants.map(grant => {
      if (!selected(grant)) return grant
      const allowed = access(grant, key)
      // Restore the field on the widest grant. Opening an unrelated, narrower
      // grant as well could lift an attribute restriction on that grant's rows.
      if (grant.scope !== top && (scope === 'inherit' || order.indexOf(allowed) <= order.indexOf(scope))) return grant
      const next = { ...grant }
      const fieldAccess = { ...grant.fieldAccess }
      if (scope === 'inherit') {
        delete fieldAccess[key]
        if (grant.fields && !grant.fields.includes(key)) next.fields = [...grant.fields, key]
      } else if (scope === 'own' || scope === 'group' || scope === 'none') fieldAccess[key] = scope
      if (Object.keys(fieldAccess).length) next.fieldAccess = fieldAccess
      else delete next.fieldAccess
      if (allowed === 'none' && scope !== 'none') {
        // Old policies can keep an entire field on a separate, narrower
        // grant. Carry its attribute exceptions to the reopened grant.
        for (const { key: attr } of field.attributes ?? []) {
          if (next.attributeAccess?.[attr] || !current.some(g => g.attributeAccess?.[attr])) continue
          const ceiling = widest(current, g => limit(g.scope, limit(access(g, key), g.attributeAccess?.[attr] ?? 'all')))
          if (ceiling === 'none' || ceiling === 'own' || ceiling === 'group') {
            next.attributeAccess = { ...next.attributeAccess, [attr]: ceiling }
          }
        }
      }
      return next
    })
  }
  return { grants: apply(draft.grants), baseline: apply(baseline) }
}

// When two scopes are narrowed to the same level the persisted grant key
// must remain unique. Union only the grants covering that entire level.
// Pair each attribute with its own field before combining the grants.
function combine(grants: Grant[], scope: Grant['scope'], item?: ObjectSummary): Grant {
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

export function changeOperation(policy: GrantPolicy, baseline: Grant[], role: string, action: string, scope: Level, item?: ObjectSummary) {
  const selected = (grant: Grant) => grant.roleId === role && grant.action === action
  const rest = policy.grants.filter(grant => !selected(grant))
  if (scope === 'none') return rest
  const stored = baseline.filter(selected)
  const grants = stored.length ? stored : policy.grants.filter(selected)
  if (!grants.length) return [...rest, { roleId: role, action, scope }]
  const top = widest(grants)
  if (scope === effectiveScope(policy, top) || binary(action)) {
    return JSON.stringify(rest) === JSON.stringify(baseline.filter(grant => !selected(grant))) ? baseline : [...rest, ...grants]
  }
  const threshold = Math.min(order.indexOf(top), order.indexOf(scope))
  const narrower = grants.filter(grant => order.indexOf(grant.scope) < threshold)
  const merged = grants.filter(grant => order.indexOf(grant.scope) >= threshold)
  return [...rest, ...narrower, combine(merged, scope, item)]
}
