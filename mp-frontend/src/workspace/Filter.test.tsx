import { I18nProvider } from '@lingui/react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Filter, FilterTags } from './Filter'
import { combineFilter, filterPresets } from './filter-model'

function field(key: string, type: string, operators = ['eq', 'gte', 'oneOf', 'notOneOf', 'isNull']) {
  return { type, create: true, update: true, multiple: false,
    attributes: [{ key, role: 'value', kind: type === 'enum' ? 'text' : type, sortable: true, operators }] }
}
const schema = { object: 'Order', revision: 'v1', maxHops: 2, fields: {
  quantity: field('quantity', 'integer'),
  amount: field('amount', 'decimal'),
  stage: { ...field('stage', 'enum'), settings: { options: [{ key: 'done', label: 'Closed' }, { key: 'open', label: 'New' }] } },
  owner: { ...field('owner', 'relation'), relation: 'one', targets: ['Person'],
    attributes: [{ key: 'ownerId', role: 'id', kind: 'uuid', sortable: false, operators: ['has'] }] },
} }
function mount(value?: object) {
  const apply = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={value} onClose={vi.fn()} onApply={apply} />
  </I18nProvider>)
  return apply
}
const button = (name: string) => screen.getByRole('button', { name })
const edit = (value: string, i = 0) => fireEvent.change(screen.getAllByRole('textbox')[i], { target: { value } })
const choose = async (label: string, item: string, i = 0) => {
  await userEvent.click(screen.getAllByRole('combobox', { name: label })[i])
  await userEvent.click(await screen.findByRole('option', { name: item }))
}
const first = { field: 'quantity', op: 'gte', value: 0 }

it('reopens a single clause, rejects integer overflow and sends a typed scalar without editor keys', async () => {
  const apply = mount(first)
  const input = screen.getByRole('textbox')
  expect(input).toHaveValue('0')
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  expect(button('Apply')).toHaveClass('h-control-md')
  edit('9007199254740992')
  expect(button('Apply')).toBeDisabled()
  edit('-5')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ ...first, value: -5 })
})

it('preserves nested groups, exact decimals and unsupported view conditions when editing a sibling', async () => {
  const fx = { op: 'gte', expr: 'SUM({children.total})', value: { field: 'limit' } }
  const exact = { field: 'amount', op: 'gte', value: '8000000000000000.3200' }
  const value = { op: 'and', args: [first, { op: 'not', args: [{ op: 'or', args: [fx, exact] }] }] }
  const apply = mount(value)
  expect(screen.getAllByRole('textbox')[1]).toHaveValue(exact.value)
  expect(screen.getByText('Saved condition (read-only)')).toBeVisible()
  edit('2,', 1)
  expect(button('Apply')).toBeDisabled()
  edit('2,30', 1)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ op: 'and', args: [first,
    { op: 'not', args: [{ op: 'or', args: [fx, { ...exact, value: '2.30' }] }] }] })
  expect(exact.value).toBe('8000000000000000.3200')
})

it('builds a nested OR with a negated enum and a null check', async () => {
  const apply = mount(first)
  await userEvent.click(button('Add group'))
  await choose('Match', 'Any condition', 1)
  await choose('Field', 'stage', 1)
  await choose('Value', 'Closed')
  await userEvent.click(screen.getAllByRole('button', { name: 'Negate' })[3])
  await userEvent.click(screen.getAllByRole('button', { name: 'Add condition' })[1])
  await choose('Condition', 'Empty', 2)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ op: 'and', args: [first, { op: 'or', args: [
    { op: 'not', args: [{ field: 'stage', op: 'eq', value: 'done' }] }, { field: 'quantity', op: 'isNull' },
  ] }] })
})

it('uses the logical relation field and preserves the exact membership order', async () => {
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const value = { op: 'or', args: [{ field: 'owner', op: 'has', value: id }, { field: 'quantity', op: 'oneOf', value: [2, 1] }] }
  const apply = mount(value)
  expect(screen.getByDisplayValue(id)).toBeVisible()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
  await userEvent.click(button('Clear'))
  expect(apply.mock.calls.at(-1)).toEqual([])
})

it('keeps unknown roots unchanged until the user explicitly clears them', async () => {
  const value = { op: 'advanced', field: 'retired', params: ['a', 'b'] }
  const apply = mount(value)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
})

it('appends typed list members and rejects an unfinished one', async () => {
  const apply = mount({ field: 'quantity', op: 'notOneOf', value: [1] })
  await userEvent.click(button('Add value'))
  expect(button('Apply')).toBeDisabled()
  edit('-9007199254740991', 1)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ field: 'quantity', op: 'notOneOf', value: [1, -9007199254740991] })
})

it('counts nested negations when limiting filter depth', async () => {
  let value: object = first
  for (let i = 0; i < 9; i++) value = { op: 'or', args: [value] }
  mount(value)
  expect(button('Apply')).toBeEnabled()
  await userEvent.click(screen.getAllByRole('button', { name: 'Negate' })[0])
  expect(button('Apply')).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('10 levels')
})

const closed = { id: 'closed', version: 1, name: 'Archived orders', filter: { field: 'stage', op: 'eq', value: 'done' } }
const pending = { id: 'pending', version: 4, name: 'Pending orders', filter: { field: 'stage', op: 'eq', value: 'open' } }

it('adds or replaces an existing predicate inside the same editor without changing its saved source', async () => {
  const apply = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={first} presets={[closed, pending]} onClose={vi.fn()} onApply={apply} />
  </I18nProvider>)
  await choose('Quick filter', 'Archived orders')
  await userEvent.click(button('Add filter'))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(first, [closed])
  expect(combineFilter(first, [closed])).toEqual({ op: 'and', args: [first, closed.filter] })
  await choose('Quick filter', 'Pending orders')
  await userEvent.click(button('Replace conditions'))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith(undefined, [pending])
  expect(combineFilter(undefined, [pending])).toEqual(pending.filter)
})

it('never merges unsupported conditions or strips them while editing recognized groups', async () => {
  const fx = { field: 'quantity', op: 'advanced', expression: '{quantity} * 2' }
  const value = { op: 'and', args: [first, fx] }
  const presets = filterPresets(schema, [closed, { ...pending, filter: value }])
  expect(presets).toEqual([closed])
  const apply = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={value} presets={presets} onClose={vi.fn()} onApply={apply} />
  </I18nProvider>)
  expect(screen.queryByRole('combobox', { name: 'Quick filter' })).toBeNull()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
})

it('removes a whole OR without distributing its conditions or touching search and other presets', async () => {
  const change = vi.fn()
  const value = { op: 'and', args: [first, { op: 'or', args: [closed.filter, pending.filter] }] }
  render(<I18nProvider i18n={createI18n(['en'])}>
    <FilterTags schema={schema} dark={false} value={value} favorites={[pending]} active={[closed]} search="North"
      change={change} edit={vi.fn()} />
  </I18nProvider>)
  await userEvent.click(screen.getByRole('button', { name: /Remove · Any condition/ }))
  expect(change).toHaveBeenLastCalledWith({ filter: first })
  await userEvent.click(button('Remove · Archived orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [] })
  await userEvent.click(button('Pending orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [closed, pending] })
  await userEvent.click(button('Clear search'))
  expect(change).toHaveBeenLastCalledWith({ search: undefined })
})
