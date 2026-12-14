import { expect, it } from 'vitest'
import { describeLayout, display, parseLayout, recordSchema, stageWindow } from './schema'

const field = { type: 'short_text', create: true, update: true, multiple: false }
const schema = {
  revision: 'r', object: 'Order', maxHops: 2, titleField: 'title',
  fields: {
    price: { ...field, type: 'currency', attributes: [
      { key: 'amount', role: 'value', kind: 'decimal', sortable: true },
      { key: 'unit', role: 'currency', kind: 'text', sortable: false },
    ] },
    title: { ...field, attributes: [{ key: 'title', role: 'value', kind: 'text', sortable: true }] },
  },
}

it('decodes all returned roles and keeps the original decimal precision', () => {
  const { fields } = recordSchema.parse(schema)
  expect(display(fields.price, { amount: '123456789123456789.70', unit: 'RUB' })).toBe('123456789123456789.70 RUB')
  expect(display(fields.price, {})).toBe('')
})

it('round trips a renderer document, rejecting missing, duplicate and undeclared fields', () => {
  const source = recordSchema.parse(schema)
  const layout = describeLayout(source)
  expect(layout[0].groups[0].rows).toEqual([['title'], ['price']])
  expect(parseLayout(layout, ['price', 'title'], source)).toEqual(layout)
  expect(parseLayout(layout, ['title'], source)).toBeUndefined()
  layout[0].groups[0].rows = [['title'], ['title']]
  expect(parseLayout(layout, ['title'], source)).toBeUndefined()
  layout[0].groups[0].rows = [['lost']]
  expect(parseLayout(layout, ['lost'], source)).toBeUndefined()
})

it('centres active arrows without losing reachable stages at the edges', () => {
  const steps = ['a', 'b', 'c', 'd', 'e']
  expect(stageWindow(steps, 'a', 500)).toEqual(['a', 'b', 'c'])
  expect(stageWindow(steps, 'd', 500)).toEqual(['c', 'd', 'e'])
  expect(stageWindow(steps, 'c', 170)).toEqual(['c'])
})

it('uses actual visits and only available branches, separating terminal actions', async () => {
  const { arrows, elapsed } = await import('./pipeline')
  expect(arrows('work', [{ stage: 'work' }, { stage: 'new' }, { stage: 'review' }], [
    { to: 'new', kind: 'move' }, { to: 'a', kind: 'move' }, { to: 'b', kind: 'move' },
    { to: 'won', kind: 'complete' }, { to: 'lost', kind: 'cancel' },
  ])).toEqual(['review', 'new', 'work', 'a', 'b'])
  expect(elapsed(90010)).toBe('25:00:10')
})

it('displays members under the logical key when attributes have distinct names', () => {
  const members = { ...field, multiple: true, type: 'multi_contact',
    attributes: [{ key: 'contactValue', role: 'value', kind: 'text', sortable: false }] }
  expect(display(members, { contacts: [{ value: 'A' }, { value: 'B' }] }, 'contacts')).toBe('A, B')
})
