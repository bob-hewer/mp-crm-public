import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Filter, FilterTags } from './Filter'
import { PreferencesContext, resolvePreferences } from './preferences'
import { attributes, combineFilter, encode, filterPresets, fits, parseFilterTime, restore } from './filter-model'

function field(key: string, type: string, operators = ['eq', 'gte', 'oneOf', 'notOneOf', 'isNull']) {
  return { type, create: true, update: true, multiple: false,
    attributes: [{ key, role: 'value', kind: type === 'enum' ? 'text' : type, sortable: true, operators }] }
}
const schema = { object: 'Order', revision: 'v1', maxHops: 2, fields: {
  quantity: field('quantity', 'integer'),
  counts: field('counts', 'integer[]', ['contains', 'notContains']),
  scheduled: field('scheduled', 'datetime'),
  published: field('published', 'boolean', ['eq', 'isNull']),
  amount: field('amount', 'decimal'),
  stage: { ...field('stage', 'enum'), settings: { options: [{ key: 'done', label: 'Closed' }, { key: 'open', label: 'New' }] } },
  owner: { ...field('owner', 'relation'), relation: 'one', targets: ['Person'],
    attributes: [{ key: 'ownerId', role: 'id', kind: 'uuid', sortable: false, operators: ['has'] }] },
} }
function mount(value?: object) {
  const apply = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={value} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  return apply
}
const button = (name: string) => screen.getByRole('button', { name })
const edit = (value: string, i = 0) => fireEvent.change(screen.getAllByRole('textbox')[i], { target: { value } })
const choose = async (label: string, item: string, i = 0) => {
  await userEvent.click(screen.getAllByRole('combobox', { name: label })[i])
  await userEvent.click(await screen.findByRole('option', { name: item }))
}
const first = { field: 'quantity', op: 'gte', value: 0 }

it('round trips local references and independent formulas without rewriting incompatible saved operands', () => {
  const fields = attributes(schema)
  for (const condition of [
    { ...first, value: { field: 'quantity' } },
    { ...first, value: { expr: 'ROUND({amount},2)' } },
    { expr: '{quantity} * {amount}', op: 'gte', value: '8000000000000000.3200' },
    { expr: '{quantity} * 2', op: 'gte', value: { expr: 'ROUND({amount},2)' } },
  ]) {
    const restored = restore(condition, fields)
    expect(restored.kind).toBe('rule')
    expect(encode(restored)).toEqual(condition)
  }
  for (const condition of [
    { ...first, value: { field: 'amount' } }, { ...first, value: { source: 'quantity' } },
    { ...first, value: { expr: '2', field: 'quantity' } }, { ...first, op: 'oneOf', value: { expr: '2' } },
  ]) {
    const restored = restore(condition, fields)
    expect(restored.kind).toBe('saved')
    expect(encode(restored)).toEqual(condition)
  }
})

it('substitutes a compatible field and restores the literal when the reference is cleared', async () => {
  const apply = mount(first)
  edit('13')
  await userEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1])
  expect(screen.queryByRole('menuitem', { name: 'amount' })).toBeNull()
  await userEvent.click(await screen.findByRole('menuitem', { name: 'quantity' }))
  const value = await screen.findByRole('combobox', { name: 'Value' })
  expect(value).toHaveValue('quantity')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ ...first, value: { field: 'quantity' } })
  await userEvent.clear(value)
  expect(await screen.findByRole('textbox')).toHaveValue('13')
})

it('can substitute a whole collection without losing the list of literals', async () => {
  const value = { field: 'quantity', op: 'oneOf', value: [1, 2] }
  const apply = mount(value)
  expect(screen.queryByRole('button', { name: 'Expression mode' })).toBeNull()
  await userEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1])
  await userEvent.click(await screen.findByRole('menuitem', { name: 'counts' }))
  expect(screen.queryByRole('button', { name: 'Add value' })).toBeNull()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ ...value, value: { field: 'counts' } })
  await userEvent.clear(screen.getByRole('combobox', { name: 'Value' }))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith(value)
})

it('uses the localized calendar without reducing the precision of a saved timestamp', async () => {
  const value = { field: 'scheduled', op: 'gte', value: '2026-07-14T11:01:10.456123Z' }
  const apply = mount(value)
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Value' }).value).toMatch(/^07\/\d\d\/2026, \d\d:\d\d$/)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
  expect(parseFilterTime('2026-07-14 08:35', 'Europe/Moscow')).toEqual('2026-07-14T05:35:00Z')
  expect(parseFilterTime('2026-03-08 02:35', 'America/New_York')).toEqual('2026-03-08 02:35')
})

it('reopens a single clause, rejects integer overflow and sends a typed scalar without editor keys', async () => {
  const apply = mount(first)
  const input = screen.getByRole('textbox')
  expect(input).toHaveValue('0')
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  expect(button('Apply')).toHaveClass('h-control-md')
  expect(button('Cancel')).toHaveClass('h-control-md')
  expect(button('Cancel').style.getPropertyValue('--color-action-normal-ink')).toBe('var(--color-neutral-ink)')
  expect(button('Cancel').style.getPropertyValue('--opacity-action-hover-fill')).toBe('75%')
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
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={first} presets={[closed, pending]} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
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

it('keeps dynamic operands in quick filters and preserves the zone across edits', async () => {
  const model = { ...schema, fields: {
    ...schema.fields, day: field('day', 'date'), owner: { ...schema.fields.owner, targets: ['User'] },
  } }
  const actor = { field: 'owner', op: 'has', value: { context: 'actor' } }
  const now = { field: 'scheduled', op: 'gte', value: { context: 'now' } }
  const today = { field: 'day', op: 'eq', value: { context: 'today', timeZone: 'Europe/Moscow' } }
  const filter = { op: 'and', args: [actor, { op: 'not', args: [now] }, today] }
  const preset = { ...closed, filter }
  expect(filterPresets(model, [preset])).toEqual([preset])
  for (const invalid of [{ ...actor, value: { context: 'now' } }, { ...now, value: today.value },
    { ...today, value: { context: 'today', timeZone: 'Local' } }, { ...today, value: { ...today.value, extra: true } }]) {
    expect(filterPresets(model, [{ ...closed, filter: invalid }])).toEqual([])
  }
  const apply = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={model} dark={false} csrfToken="test" value={filter} presets={[pending]} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  expect(screen.getByDisplayValue('Current user')).toBeVisible()
  expect(screen.getByDisplayValue(/Today.*Europe\/Moscow/)).toBeVisible()
  await choose('Quick filter', 'Pending orders')
  await userEvent.click(button('Add filter'))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(filter, [pending])
})

it('chooses the actor, calendar date and instant as live values without resolving them in the browser', async () => {
  const model = { ...schema, fields: {
    ...schema.fields, day: field('day', 'date'), owner: { ...schema.fields.owner, targets: ['User'] },
  } }
  const apply = vi.fn()
  const original = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const value = { op: 'and', args: [
    { field: 'owner', op: 'has', value: original },
    { field: 'day', op: 'eq', value: '2026-03-04' },
    { field: 'scheduled', op: 'gte', value: '2026-03-04T11:00:00Z' },
  ] }
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <PreferencesContext value={{ ...resolvePreferences(), timeZone: 'Europe/Moscow' }}>
      <Filter schema={model} dark={false} csrfToken="test" value={value} onClose={vi.fn()} onApply={apply} />
    </PreferencesContext>
  </I18nProvider></QueryClientProvider>)
  for (const [index, title] of ['Current user', 'Today · UTC', 'Current time'].entries()) {
    await userEvent.click(screen.getAllByRole('button', { name: 'Insert field or dynamic value' })[index])
    await userEvent.click(await screen.findByRole('menuitem', { name: title }))
    expect(await screen.findByDisplayValue(title)).toBeVisible()
  }
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ op: 'and', args: [
    { field: 'owner', op: 'has', value: { context: 'actor' } },
    { field: 'day', op: 'eq', value: { context: 'today' } },
    { field: 'scheduled', op: 'gte', value: { context: 'now' } },
  ] })
  await userEvent.clear(screen.getByDisplayValue('Current user'))
  expect(await screen.findByDisplayValue(original)).toBeVisible()
})

it('offers UTC calendar periods for date equality while preserving saved time zones on every round trip', async () => {
  const saved = { field: 'scheduled', op: 'eq', value: { context: 'currentYear', timeZone: 'Europe/Moscow' } }
  const preset = { ...closed, filter: saved }
  expect(filterPresets(schema, [preset])).toEqual([preset])
  const apply = mount(saved)
  expect(screen.getByDisplayValue('Current year · Europe/Moscow')).toBeVisible()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith(saved)
  await userEvent.click(button('Insert field or dynamic value'))
  await userEvent.click(await screen.findByRole('option', { name: 'Previous quarter · UTC' }))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ ...saved, value: { context: 'previousQuarter' } })
  expect(restore({ ...saved, op: 'gte' }, attributes(schema)).kind).toBe('saved')
  expect(restore({ ...saved, field: 'quantity' }, attributes(schema)).kind).toBe('saved')
  expect(fits({ op: 'and', args: Array(21).fill(saved) })).toBe(true)
  expect(fits({ op: 'and', args: Array(22).fill(saved) })).toBe(false)
})

it('only offers the actor for a relation targeting User, including an explicit polymorphic target', () => {
  const value = { field: 'owner', op: 'has', value: { context: 'actor' } }
  expect(restore(value, attributes(schema)).kind).toBe('saved')
  const model = { ...schema, fields: {
    ...schema.fields, owner: { ...schema.fields.owner, relation: 'parent', targets: ['Person', 'User'] },
  } }
  const accepted = { ...value, field: 'owner:User' }
  const rejected = { ...value, field: 'owner:Person' }
  expect(encode(restore(accepted, attributes(model)))).toEqual(accepted)
  expect(filterPresets(model, [{ ...closed, filter: accepted }, { ...pending, filter: rejected }])).toEqual([{ ...closed, filter: accepted }])
})

it('keeps a saved related comparison editable alongside another condition and available as a quick filter', async () => {
  const linked = { field: 'quantity', op: 'eq', value: { field: 'owner.limit' } }
  const guard = { op: 'not', args: [{ field: 'owner.limit', op: 'isNull' }] }
  const guarded = { op: 'and', args: [guard, linked] }
  const preset = { ...closed, filter: guarded }
  expect(filterPresets(schema, [preset])).toEqual([preset])
  for (const path of ['missing.limit', 'stage.limit', 'owner:Person.limit', 'owner.parent.limit', 'owner.']) {
    expect(restore({ ...linked, value: { field: path } }, attributes(schema)).kind).toBe('saved')
  }
  expect(restore(linked, attributes({ ...schema, maxHops: 0 })).kind).toBe('saved')
  const apply = mount({ op: 'and', args: [first, guarded] })
  expect(screen.getAllByDisplayValue('owner → limit')).toHaveLength(2)
  edit('4')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ op: 'and', args: [{ ...first, value: 4 }, guarded] })
  await userEvent.clear(screen.getAllByDisplayValue('owner → limit')[1])
  expect(button('Apply')).toBeDisabled()
})

it('never merges unsupported conditions or strips them while editing recognized groups', async () => {
  const fx = { field: 'quantity', op: 'advanced', expression: '{quantity} * 2' }
  const value = { op: 'and', args: [first, fx] }
  const presets = filterPresets(schema, [closed, { ...pending, filter: value }])
  expect(presets).toEqual([closed])
  const apply = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={value} presets={presets} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  expect(screen.queryByRole('combobox', { name: 'Quick filter' })).toBeNull()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
})

it('removes a whole OR without distributing its conditions or touching search and other presets', async () => {
  const change = vi.fn()
  const value = { op: 'and', args: [first, { op: 'or', args: [closed.filter, pending.filter] }] }
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <FilterTags schema={schema} dark={false} value={value} favorites={[pending]} active={[closed]} search="North"
      change={change} edit={vi.fn()} />
  </I18nProvider></QueryClientProvider>)
  await userEvent.click(screen.getByRole('button', { name: /Remove · Any condition/ }))
  expect(change).toHaveBeenLastCalledWith({ filter: first })
  await userEvent.click(button('Remove · Archived orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [] })
  await userEvent.click(button('Pending orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [closed, pending] })
  await userEvent.click(button('Clear search'))
  expect(change).toHaveBeenLastCalledWith({ search: undefined })
})
