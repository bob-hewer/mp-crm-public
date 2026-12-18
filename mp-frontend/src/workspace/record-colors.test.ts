import { expect, it } from 'vitest'
import { colorPlan, colorSettings, type ColorView } from './record-colors'
import type { Schema } from './schema'

const tone = { palette: 'teal', shade: '500' } as const
const first = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const second = 'ce9100b6-47f4-4d37-b6ee-000000000002'
const common = { multiple: false, create: true, update: true }
function field(key: string, type: string, kind = type) {
  return { ...common, type, attributes: [{ key, role: 'value', kind, sortable: true,
    operators: ['eq', 'ne', 'gt', 'lt', 'oneOf', 'isNull', ...kind === 'text' ? ['endsWith'] : []] }] }
}
const schema: Schema = { object: 'Deal', revision: 'r', maxHops: 2, fields: {
  phase: { ...field('phase', 'enum', 'text'), settings: { options: [{ key: 'todo', color: '#FFD700' }] } },
  amount: field('amount', 'decimal'), done: field('done', 'boolean'), when: field('when', 'datetime'),
  hidden: { ...field('hidden', 'integer'), settings: { presentation: { list: false } } },
} }
const views: ColorView[] = [
  { id: first, name: 'Pending', scope: 'shared', filter: { op: 'and', args: [
    { op: 'not', args: [{ field: 'done', op: 'eq', value: true }] },
    { field: 'amount', op: 'gt', value: '9999999999999999.123456780' },
  ] } },
  { id: second, name: 'Second', scope: 'personal', filter: { field: 'phase', op: 'oneOf', value: ['todo', 'work'] } },
]
const settings = { mode: 'rules', rules: [{ view: first, tone },
  { view: second, tone: { ...tone, palette: 'rose' } }] } as const
const row = { id: first, version: 1, values: { phase: 'todo', done: false, amount: '9999999999999999.123456781' } }

it('colors by the first matching readable saved filter without rounding or copying literals into preferences', () => {
  const parsed = colorSettings.parse(settings)
  expect(JSON.stringify(parsed)).not.toContain('999999999')
  const plan = colorPlan(schema, views, parsed)
  expect(plan.fields).toEqual(['done', 'amount', 'phase'])
  expect(plan.color(row)).toBe('var(--color-teal-500)')
  expect(plan.color({ ...row, values: { ...row.values, amount: '9999999999999999.12345678' } })).toBe('var(--color-rose-500)')
  expect(plan.color({ ...row, ruleStates: { done: { visible: false } } })).toBeUndefined()
  expect(plan.color({ ...row, values: { phase: 'todo', amount: row.values.amount } })).toBeUndefined()
})

it('rejects hidden or unsupported conditions without silently switching to a lower-priority color', () => {
  for (const filter of [{ fx: '1 = 1' }, { field: 'hidden', op: 'eq', value: 1 },
    { field: 'when', op: 'eq', value: { context: 'now' } }, { field: 'owner.name', op: 'isNull' }]) {
    const plan = colorPlan(schema, [{ ...views[0], filter }, views[1]], colorSettings.parse(settings))
    expect(plan.invalid).toBe(true)
    expect(plan.fields).toHaveLength(0)
    expect(plan.color(row)).toBeUndefined()
  }
  expect(colorPlan(schema, [views[1]], colorSettings.parse(settings)).invalid).toBe(true)
})

it('uses option colors only on visible enum values and compares instants at microsecond precision', () => {
  const byOption = colorPlan(schema, [], { mode: 'field', field: 'phase' })
  expect(byOption.color(row)).toBe('#FFD700')
  expect(byOption.color({ ...row, ruleStates: { phase: { visible: false } } })).toBeUndefined()
  const plan = colorPlan(schema, [{ ...views[0], filter: { field: 'when', op: 'lt', value: '2026-04-14T12:00:00.000002+03:00' } }],
    { mode: 'rules', rules: [{ view: first, tone }] })
  expect(plan.color({ ...row, values: { when: '2026-04-14T09:00:00.000001Z' } })).toBe('var(--color-teal-500)')
})

it('checks literal suffixes in smart filter colors and respects missing values', () => {
  const filter = { field: 'phase', op: 'endsWith', value: 'DO' }
  const plan = colorPlan(schema, [{ ...views[0], filter }], { mode: 'rules', rules: [{ view: first, tone }] })
  expect(plan.color(row)).toBe('var(--color-teal-500)')
  expect(plan.color({ ...row, values: { phase: 'doing' } })).toBeUndefined()
  expect(plan.color({ ...row, values: { phase: null } })).toBeUndefined()
})
