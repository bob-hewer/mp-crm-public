import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Filter, FilterTags } from './Filter'
import { PreferencesContext, resolvePreferences } from './preferences'
import { attributes, combineFilter, encode, filterPresets, fits, parseFilterTime, restore } from './filter-model'

afterEach(() => vi.unstubAllGlobals())

function records(object: string, id: string) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/web/records/' + object + '/schema') return Response.json({
      revision: 'v1', maxHops: 2, object, titleField: 'name', fields: { name: field('name', 'text') },
    })
    if (url === '/api/web/records/' + object + '/query') return Response.json({ items: [{ id, version: 1, values: { name: 'Robin' } }] })
    throw new Error('Unexpected request ' + url)
  })
}

function field(key: string, type: string, operators = ['eq', 'ne', 'gte', 'oneOf', 'notOneOf', 'isNull']) {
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
    attributes: [{ key: 'ownerId', role: 'id', kind: 'uuid', sortable: false, operators: ['has', 'isNull'] }] },
} }
function mount(value?: object) {
  const apply = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={value} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  return apply
}
const button = (name: string) => screen.getByRole('button', { name })
const edit = (value: string, i = 0) => fireEvent.change(screen.getAllByRole('combobox', { name: 'Value' })[i], { target: { value } })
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
  expect(screen.queryByRole('option', { name: 'amount' })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'quantity' }))
  const value = await screen.findByRole('combobox', { name: 'Value' })
  expect(value).toHaveValue('quantity')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ ...first, value: { field: 'quantity' } })
  await userEvent.clear(value)
  expect(await screen.findByRole('combobox', { name: 'Value' })).toHaveValue('13')
})

it('can substitute a whole collection without losing the list of literals', async () => {
  const value = { field: 'quantity', op: 'oneOf', value: [1, 2] }
  const apply = mount(value)
  expect(screen.getAllByRole('button', { name: 'Expression mode' })).toHaveLength(2)
  await userEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1])
  await userEvent.click(await screen.findByRole('option', { name: 'counts' }))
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
  expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Value' }).value).toMatch(/^07\/\d\d\/2026, \d\d:\d\d$/)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
  expect(parseFilterTime('2026-07-14 08:35', 'Europe/Moscow')).toEqual('2026-07-14T05:35:00Z')
  expect(parseFilterTime('2026-03-08 02:35', 'America/New_York')).toEqual('2026-03-08 02:35')
})

it('reopens a single clause, rejects integer overflow and sends a typed scalar without editor keys', async () => {
  const apply = mount(first)
  const input = screen.getByRole('combobox', { name: 'Value' })
  expect(input).toHaveValue('0')
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  expect(button('Apply')).toHaveClass('h-control-md')
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  expect(button('Close')).toBeVisible()
  expect(button('Clear')).toHaveClass('h-control-md')
  expect(button('Clear').style.getPropertyValue('--color-action-normal-ink')).toBe('var(--color-neutral-ink)')
  expect(button('Clear').style.getPropertyValue('--opacity-action-hover-fill')).toBe('75%')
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
  expect(screen.getAllByRole('combobox', { name: 'Value' })[1]).toHaveValue(exact.value)
  expect(screen.getByText('Saved condition (read-only)')).toBeVisible()
  edit('2,', 1)
  expect(button('Apply')).toBeDisabled()
  edit('2,30', 1)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ op: 'and', args: [first,
    { op: 'and', args: [{ op: 'not', args: [fx] }, { op: 'not', args: [{ ...exact, value: '2.30' }] }] }] })
  expect(exact.value).toBe('8000000000000000.3200')
})

it('keeps one permanent root when adding and removing a child group', async () => {
  const apply = mount()
  expect(screen.queryByRole('button', { name: 'Remove group' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  await choose('Match', 'OR')
  edit('4')
  await userEvent.click(button('Condition'))
  edit('5', 1)
  await userEvent.click(button('Group'))
  edit('6', 2)
  const equals = (value: number) => ({ field: 'quantity', op: 'eq', value })
  const args = [equals(4), equals(5)]
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ op: 'or', args: [...args, { op: 'and', args: [equals(6)] }] })
  await userEvent.click(button('Remove group'))
  expect(screen.getAllByRole('combobox', { name: 'Match' })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: 'Remove group' })).toBeNull()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ op: 'or', args })
})

it('builds a nested OR with a negative enum operator and a null check', async () => {
  const apply = mount(first)
  await userEvent.click(button('Group'))
  await choose('Match', 'AND', 1)
  await choose('Match', 'OR', 1)
  await choose('Field', 'stage', 1)
  await choose('Value', 'Closed', 1)
  expect(screen.queryByRole('button', { name: 'Negate' })).toBeNull()
  await choose('Condition', 'Does not equal', 1)
  await userEvent.click(screen.getAllByRole('button', { name: 'Condition' })[1])
  await choose('Condition', 'Empty', 2)
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ op: 'and', args: [first, { op: 'or', args: [
    { field: 'stage', op: 'ne', value: 'done' }, { field: 'quantity', op: 'isNull' },
  ] }] })
})

it('uses the logical relation field and preserves the exact membership order', async () => {
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  records('Person', id)
  const value = { op: 'or', args: [{ field: 'owner', op: 'has', value: id }, { field: 'quantity', op: 'oneOf', value: [2, 1] }] }
  const apply = mount(value)
  expect(await screen.findByDisplayValue('Robin')).toBeVisible()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
  await userEvent.click(screen.getByText('Clear'))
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

it('counts the transport wrapper of a negative operator when limiting filter depth', async () => {
  let value: object = first
  for (let i = 0; i < 9; i++) value = { op: 'or', args: [value] }
  mount(value)
  expect(button('Apply')).toBeEnabled()
  await choose('Condition', 'Not empty')
  expect(button('Apply')).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('10 levels')
})

const closed = { id: 'closed', version: 1, name: 'Archived orders', filter: { field: 'stage', op: 'eq', value: 'done' } }
const pending = { id: 'pending', version: 4, name: 'Pending orders', filter: { field: 'stage', op: 'eq', value: 'open' } }

it('loads a preset directly into a compact editor and edits a local copy', async () => {
  const apply = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} dark={false} csrfToken="test" value={first} presets={[closed, pending]} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  expect(screen.queryByRole('region', { name: 'Smart filters' })).toBeNull()
  await choose('Smart filters', 'Archived orders')
  expect(screen.getByRole('combobox', { name: 'Value' })).toHaveValue('Closed')
  await choose('Value', 'New')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith(pending.filter)
  expect(closed.filter.value).toBe('done')
  await choose('Smart filters', 'Pending orders')
  await choose('Smart filters', 'Archived orders')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith(closed.filter)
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
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(filter)
  await choose('Smart filters', 'Pending orders')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith(pending.filter)
})

it('chooses the actor, calendar date and instant as live values without resolving them in the browser', async () => {
  const model = { ...schema, fields: {
    ...schema.fields, day: field('day', 'date'), owner: { ...schema.fields.owner, targets: ['User'] },
  } }
  const apply = vi.fn()
  const original = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  records('User', original)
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
    await userEvent.click(await screen.findByRole('option', { name: title }))
    expect(await screen.findByDisplayValue(title)).toBeVisible()
  }
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ op: 'and', args: [
    { field: 'owner', op: 'has', value: { context: 'actor' } },
    { field: 'day', op: 'eq', value: { context: 'today' } },
    { field: 'scheduled', op: 'gte', value: { context: 'now' } },
  ] })
  await userEvent.clear(screen.getByDisplayValue('Current user'))
  expect(await screen.findByDisplayValue('Robin')).toBeVisible()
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

it('restores a three-hop rollup condition and loads only the selected schema once', async () => {
  const requests = vi.fn(async () => Response.json({ ...schema, object: 'Person', maxHops: 3 }))
  vi.stubGlobal('fetch', requests)
  const condition = { ...first, field: 'owner.owner.owner.quantity' }
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={{ ...schema, maxHops: 3 }} deterministic dark={false} csrfToken="test" value={condition}
      onClose={vi.fn()} onApply={vi.fn()} />
  </I18nProvider></QueryClientProvider>)
  expect(await screen.findByRole('combobox', { name: 'Field' })).toHaveValue(condition.field)
  expect(requests).toHaveBeenCalledTimes(1)
})

it('keeps a saved related comparison editable alongside another condition and available as a quick filter', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url !== '/api/web/records/Person/schema') throw new Error('Unexpected request ' + url)
    return Response.json({ revision: 'v1', maxHops: 2, object: 'Person', fields: { limit: field('limit', 'integer') } })
  })
  const linked = { field: 'quantity', op: 'eq', value: { field: 'owner.limit' } }
  const guard = { op: 'not', args: [{ field: 'owner.limit', op: 'isNull' }] }
  const guarded = { op: 'and', args: [guard, linked] }
  const preset = { ...closed, filter: guarded }
  expect(filterPresets(schema, [preset])).toEqual([preset])
  for (const path of ['missing.limit', 'stage.limit', 'owner:Person.limit', 'owner.parent.limit', 'owner.']) {
    expect(restore({ ...linked, value: { field: path } }, attributes(schema)).kind).toBe('saved')
  }
  expect(restore(linked, attributes({ ...schema, maxHops: 0 })).kind).toBe('saved')
  expect(attributes({ ...schema, maxHops: 0 }).has('owner')).toBe(false)
  const apply = mount({ op: 'and', args: [first, guarded] })
  const selected = (await screen.findAllByRole('combobox', { name: 'Value' }))[1]
  expect(selected).toHaveValue('owner.limit')
  expect(screen.getAllByRole('combobox', { name: 'Field' })[1]).toHaveValue('owner.limit')
  edit('4')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith({ op: 'and', args: [{ ...first, value: 4 }, guarded] })
  await userEvent.clear(selected)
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
  await userEvent.click(screen.getByRole('button', { name: /Remove · OR/ }))
  expect(change).toHaveBeenLastCalledWith({ filter: first })
  await userEvent.click(button('Archived orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [] })
  await userEvent.click(button('Pending orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [closed, pending] })
  await userEvent.click(button('Clear search'))
  expect(change).toHaveBeenLastCalledWith({ search: undefined })
})

it('restores negative choices without a generic NOT and keeps native collection membership', () => {
  const model = { ...schema, fields: {
    ...schema.fields, title: field('title', 'text', ['contains', 'startsWith', 'endsWith', 'isNull']),
  } }
  const fields = attributes(model)
  for (const [positive, negative] of [['contains', 'notContains'], ['startsWith', 'notStartsWith'],
    ['endsWith', 'notEndsWith'], ['isNull', 'isNotNull'], ['has', 'notHas']]) {
    const condition = positive === 'has' ? { field: 'owner', op: positive, value: '439d64f1-2432-4453-a3ba-911d5c9ca0cc' } :
      { field: 'title', op: positive, ...positive !== 'isNull' && { value: 'test' } }
    const original = { op: 'not', args: [condition] }
    const restored = restore(original, fields)
    expect(restored).toMatchObject({ kind: 'rule', op: negative })
    expect(encode(restored)).toEqual(original)
  }
  const membership = { field: 'counts', op: 'notContains', value: { field: 'quantity' } }
  expect(encode(restore(membership, fields))).toEqual(membership)
})

it('distinguishes scalar and multiple type discriminators from text and JSON wire kinds', () => {
  const types = (key: string, multiple: boolean) => ({
    ...field(key, 'relation'), multiple, relation: multiple ? 'parents' : 'parent',
    attributes: [{ key, role: 'type', kind: multiple ? 'json' : 'text', sortable: false,
      operators: multiple ? ['contains', 'notContains'] : ['eq', 'oneOf', 'isNull'], filterTargets: ['Order', 'Person'] }],
  })
  const fields = attributes({ ...schema, fields: { ...schema.fields,
    ownerType: types('ownerType', false), parentTypes: types('parentTypes', true) } })
  expect(fields.get('parentTypes')).toMatchObject({ collection: true, kind: 'objectType' })
  for (const condition of [
    { field: 'ownerType', op: 'oneOf', value: { field: 'parentTypes' } },
    { field: 'parentTypes', op: 'notContains', value: { field: 'ownerType' } },
  ]) expect(restore(condition, fields).kind).toBe('rule')
  for (const value of ['Forbidden', { field: 'stage' }, { field: 'parentTypes' }]) {
    expect(restore({ field: 'ownerType', op: 'eq', value }, fields).kind).toBe('saved')
  }
})

it('offers only typed owner values on the right and drops a reference when its cardinality changes', async () => {
  const apply = vi.fn()
  const owner = { ...schema, object: 'Company', fields: {
    limit: field('limit', 'integer'), costs: field('costs', 'decimal'), limits: field('limits', 'integer', ['contains', 'notContains']),
  } }
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={schema} sourceSchema={owner} dark={false} csrfToken="test" value={first} onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  await userEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1])
  expect(screen.queryByRole('option', { name: /costs|limits/ })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'Current card → limit' }))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ ...first, value: { source: 'limit' } })
  await choose('Condition', 'One of')
  expect(screen.queryByDisplayValue('Current card → limit')).toBeNull()
  await userEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1])
  expect(screen.queryByRole('option', { name: 'Current card → limit' })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'Current card → limits' }))
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ field: 'quantity', op: 'oneOf', value: { source: 'limits' } })
})

it('combines favorites with AND even for legacy replacement presets and keeps the view filter', async () => {
  const change = vi.fn()
  const base = { field: 'quantity', op: 'gte', value: 100 }
  const replace = { ...pending, replaceFilter: true }
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <FilterTags schema={schema} dark={false} value={first} favorites={[closed, replace]} active={[closed]} baseFilter={base}
      change={change} edit={vi.fn()} />
  </I18nProvider></QueryClientProvider>)
  await userEvent.click(button('Archived orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [] })
  await userEvent.click(button('Pending orders'))
  expect(change).toHaveBeenLastCalledWith({ quick: [closed, replace] })
  expect(combineFilter(first, [closed, replace], base)).toEqual({ op: 'and', args: [base,
    { op: 'and', args: [first, closed.filter, pending.filter] }] })
  expect(combineFilter(undefined, [], base)).toEqual(base)
})

it('compares a logical link with a set of records and checks emptiness without exposing its storage ID', async () => {
  const fields = attributes(schema)
  expect(fields.has('ownerId')).toBe(false)
  const ids = ['439d64f1-2432-4453-a3ba-911d5c9ca0cc', '95e42062-6aa6-4f4b-88be-bb32837def94']
  const alternatives = { op: 'or', args: ids.map(value => ({ field: 'owner', op: 'has', value })) }
  const negative = { op: 'not', args: [alternatives] }
  const editable = restore(negative, fields)
  expect(editable).toMatchObject({ kind: 'rule', op: 'notOneOf', values: ids })
  expect(encode(editable)).toEqual(negative)
  const apply = mount({ field: 'owner', op: 'isNull' })
  expect(screen.queryByRole('combobox', { name: 'Value' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Expression mode' })).toBeNull()
  await choose('Condition', 'Not empty')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenLastCalledWith({ op: 'not', args: [{ field: 'owner', op: 'isNull' }] })
})

it('excludes checklist roles from substitutions while keeping scalar collections', () => {
  const checklist = { type: 'checklist', multiple: true, create: true, update: true,
    attributes: [field('todoText', 'text', ['contains', 'notContains']).attributes[0],
      field('todoChecked', 'boolean', ['contains', 'notContains']).attributes[0]] }
  const fields = attributes({ ...schema, fields: { todo: checklist, counts: schema.fields.counts } })
  expect([...fields.keys()]).toEqual(['counts'])
})

it('only resolves a context tag offered by the current filter and validates typed list tags', () => {
  const fields = attributes({ ...schema, fields: { ...schema.fields, owner: { ...schema.fields.owner, targets: ['User'] } } })
  const tag = { fx: true, text: '{$context.actor}' }
  const draft = { kind: 'rule' as const, id: 'one', op: 'has', attr: fields.get('owner')!, values: [''] }
  expect(encode({ ...draft, tagInputs: [tag] })).toBeUndefined()
  expect(encode({ ...draft, tagInputs: [{ ...tag, context: { context: 'actor' } }] }))
    .toEqual({ field: 'owner', op: 'has', value: { context: 'actor' } })
  const quantity = { ...draft, op: 'oneOf', attr: fields.get('quantity')! }
  expect(encode({ ...quantity, tagInputs: [{ fx: true, text: '{counts}', field: fields.get('counts') }] }))
    .toEqual({ field: 'quantity', op: 'oneOf', value: { field: 'counts' } })
  expect(encode({ ...quantity, tagInputs: [{ fx: true, text: '{$value.42}' }] }))
    .toEqual({ field: 'quantity', op: 'oneOf', value: [42] })
})

it('keeps an inaccessible related task condition opaque without displaying its stored identity', async () => {
  const apply = vi.fn()
  const id = 'b41bf64c-0f43-4164-a065-5c305b100257'
  const value = { field: 'subtasks', op: 'exists', args: [{ field: 'board', op: 'has', value: id }] }
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={{ ...schema, object: 'Task' }} dark={false} csrfToken="test" value={value} taskColumn={{}}
      onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  expect(screen.queryByText(new RegExp(id))).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Check task' })).toBeNull()
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(value)
})

it('keeps a negated subtask group together while editing its fields in a task column condition', async () => {
  const apply = vi.fn()
  const tasks = { ...schema, object: 'Task', fields: {
    ...schema.fields, subtasks: { ...field('subtasksIds', 'json', ['has']), relation: 'many', multiple: true, targets: ['Task'] },
  } }
  const filter = (value: number) => ({ op: 'not', args: [{ op: 'exists', field: 'subtasks', args: [
    { op: 'and', args: [{ ...first, value }, { field: 'published', op: 'eq', value: true }] },
  ] }] })
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider i18n={createI18n(['en'])}>
    <Filter schema={tasks} dark={false} csrfToken="test" value={filter(1)} taskColumn={{}}
      onClose={vi.fn()} onApply={apply} />
  </I18nProvider></QueryClientProvider>)
  expect(screen.getByRole('combobox', { name: 'Check task' })).toHaveTextContent('No matching subtask')
  edit('7')
  await userEvent.click(button('Apply'))
  expect(apply).toHaveBeenCalledWith(filter(7))
})
