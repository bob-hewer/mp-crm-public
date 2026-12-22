import { expect, it } from 'vitest'
import { smartPresets, views, type Saved } from './saved-views'

function field(key: string, relation?: string) {
  const operators = relation ? ['has', 'isNull'] : ['eq', 'oneOf', 'isNull']
  return { type: relation ? 'relation' : 'text', create: true, update: true,
    relation, targets: relation ? ['User'] : undefined, multiple: relation === 'many',
    attributes: [{ key, role: 'value', kind: relation ? 'uuid' : 'text', sortable: false, operators }] }
}
const schema = { object: 'Order', revision: 'v1', maxHops: 2, fields: {
  title: field('title'), name: field('name'), owner: field('owner', 'one'),
  members: field('members', 'many'), parent: field('parent', 'parent'),
} }
const rule = { field: 'title', op: 'eq', value: 'ready' }
const saved = (filter: Saved['filter']): Saved => ({
  id: crypto.randomUUID(), name: 'Ready', version: 3, scope: 'personal', editable: true, smartFilter: true, filter,
})

it('offers only smart filters and preserves their saved predicate and mode', () => {
  const current = { ...saved({ field: 'owner', op: 'has', value: { context: 'actor' } }), replaceFilter: true }
  const { id, version, name, filter, replaceFilter } = current
  const tab = { ...saved(rule), smartFilter: undefined }
  expect(smartPresets(schema, [tab, current, saved(undefined)], false)).toEqual([{ id, version, name, filter, replaceFilter }])
})

it('keeps rollup literals, groups, local operands and one fixed link without loading related schemas', () => {
  const nested = saved({ op: 'or', args: [
    { field: 'title', op: 'oneOf', value: ['ready', 'sent'] },
    { op: 'not', args: [{ field: 'name', op: 'isNull' }] },
    { field: 'owner', op: 'isNull' }, { field: 'owner', op: 'has', value: crypto.randomUUID() },
    { op: 'and', args: [{ ...rule, value: { field: 'name' } }, { ...rule, field: 'owner.name' }] },
  ] })
  expect(smartPresets(schema, [nested], true).map(item => item.filter)).toEqual([nested.filter])
  expect(smartPresets({ ...schema, maxHops: 0 }, [nested], true)).toEqual([])
})

it('rejects the whole rollup preset for a dynamic or unsupported operand at any depth', () => {
  const invalid: NonNullable<Saved['filter']>[] = [
    { expr: '{title}', op: 'eq', value: 'ready' }, { ...rule, value: { expr: '{name}' } },
    { ...rule, value: { context: 'actor' } }, { ...rule, value: { source: 'name' } },
    { ...rule, value: { field: 'name', dynamic: true } }, { ...rule, dynamic: true },
    { field: 'owner', op: 'has', value: { context: 'actor' } }, { field: 'members', op: 'has', value: crypto.randomUUID() },
    { field: 'members', op: 'isNull' }, { field: 'parent:User', op: 'isNull' },
    ...['missing', 'members.name', 'parent:User.name', 'owner.team.name'].map(field => ({ ...rule, value: { field } })),
  ]
  for (const condition of invalid) {
    expect(smartPresets(schema, [saved({ op: 'and', args: [rule, condition] })], true)).toEqual([])
  }
})

it('keeps a stale presentation read-only without dropping its predicate or neighbouring views', () => {
  const valid = saved(rule)
  const stale = { ...saved(rule), smartFilter: false, taskBoard: 'task:boards:all' }
  const result = views.parse({ items: [valid, { ...stale, display: { mode: 'board', visibleFields: [] } }],
    canCreateShared: false, canCreatePersonal: true, preferences: { version: 0, favorites: [] } })
  expect(result.items).toEqual([valid, { ...stale, editable: false }])
})
