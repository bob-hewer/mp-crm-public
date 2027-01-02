import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Builder } from './Builder'
import { BuilderReview } from './BuilderConflict'
import { canCascade, kindFor, relationDocuments, suggestedKey } from './builder-relations'
import { preparationAvailable } from './BuilderPlan'
import { changeDecision, parsePackage } from './builder-transfer'
import { aggregateChoices, calculationPaths } from './builder-calculation'
import { catalog, layoutFields, recordSchema, translateCatalog, translateSchema, type Layout } from './schema'
import { groupFunctions } from './expression-catalog'
import {
  catalogLabels, compileFields, fieldProblem, ImpreciseSource, newField, policy, sourceFor, taskScopeProblem, withTaskFieldScope,
} from './builder-model'

it('includes compatible formula functions in the expression menu', () => {
  const functions = [
    { name: 'ABS', result: 'decimal', resultByKind: undefined,
      arguments: [{ name: 'value', kinds: ['integer', 'decimal'], required: true, variadic: false }],
      executors: ['sql', 'go'] },
  ]
  const menu = groupFunctions(functions, 'Formula', key => key, 'decimal')
  if (menu.kind !== 'group') throw new Error('expected formula menu')
  expect(menu.items).toEqual([expect.objectContaining({
    kind: 'group', key: 'formulaMath',
  })])
  const math = menu.items[0]
  if (math.kind !== 'group') throw new Error('expected formula category')
  expect(math.items).toEqual([expect.objectContaining({ key: 'ABS', kind: 'function' })])
})

it('rejects unknown access levels before displaying a role or object policy', () => {
  const id = 'aa5372ce-facc-4257-a5c2-4702b0ad002e'
  const grant = { roleId: id, action: 'read', scope: 'group', fieldAccess: { notes: 'own' } }
  const loaded = { revision: '1'.repeat(64), defaultRoleId: id, availableScopes: ['all', 'own'], grants: [grant] }
  expect(policy.parse(loaded)).toEqual(loaded)
  expect(policy.safeParse({ ...loaded, grants: [{ ...grant, scope: 'unexpected' }] }).success).toBe(false)
  expect(policy.safeParse({ ...loaded, availableScopes: ['unexpected'] }).success).toBe(false)
})

// JSDOM cannot measure Monaco. Chromium exercises the real editor, caret and insertion menu.
vi.mock('../ui/MonacoEditor', () => ({
  default: ({ inputId, label, value, onChange }: ComponentProps<typeof import('../ui/MonacoEditor').default>) =>
    <textarea id={inputId} aria-label={label} value={value} onChange={event => onChange(event.currentTarget.value)} />,
}))

afterEach(() => vi.unstubAllGlobals())

const revision = 'a'.repeat(64)
const candidate = 'b'.repeat(64)
const entry = { key: 'Order', open: true, addFields: true, addRelations: true,
  fields: [{ key: 'name', open: true }], properties: [{ path: '/settings/label', editable: true, value: 'Orders' }] }
const metadata = { revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }], objects: [] }
const path = '/api/web/admin/metadata'
const tagsPath = '/api/web/tags'
const emptyTags = { version: 0, items: [] }

it('keeps task field bindings independent and removes empty maps on reset or archive', () => {
  const current = { taskFieldScopes: { brief: 'inbox', client: 'crm:Deal' } }
  const reset = withTaskFieldScope(current, 'client', 'all')
  expect(reset).toEqual({ taskFieldScopes: { brief: 'inbox' } })
  expect(withTaskFieldScope(reset, 'brief')).toEqual({})
  expect(current.taskFieldScopes).toEqual({ brief: 'inbox', client: 'crm:Deal' })
  expect(taskScopeProblem('list:', {})).toBe('scopeTarget')
  expect(taskScopeProblem('board:', {})).toBe('scopeTarget')
  expect(taskScopeProblem('inbox', { rules: { required: [{ field: 'urgent', op: 'eq', value: true }] } })).toBe('scopeRequired')
  expect(taskScopeProblem('crm:Deal', { required: true })).toBe('scopeRequired')
  expect(taskScopeProblem('all', { required: true })).toBeUndefined()
})

function mount(handler: (url: string, init: RequestInit) => Response | Promise<Response>, object?: string,
  rights: { admin?: boolean; canManage?: boolean } = {}, locale = 'en') {
  const calls = vi.fn(async (url: string, init: RequestInit) => handler(url, init))
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  const published = vi.fn(() => object === 'localization' ? client.invalidateQueries() : undefined)
  render(<I18nProvider i18n={createI18n([locale])}><QueryClientProvider client={client}>
    <Builder {...rights} csrfToken="session" dark={false} object={object} onPublished={published} />
  </QueryClientProvider></I18nProvider>)
  return { calls, published, client }
}

async function autosaved(calls: ReturnType<typeof mount>['calls'], writes = 1) {
  expect(screen.queryByRole('button', { name: /^(Save|Сохранить)$/ })).toBeNull()
  await waitFor(() => expect(calls.mock.calls.filter(([url, init]) =>
    url === path && init.method === 'POST')).toHaveLength(writes), { timeout: 2500 })
}

// Multiple completed edits can publish separately on a fast connection.
// Wait for the acknowledgement of the latest form, then check its document.
async function latestObject(calls: ReturnType<typeof mount>['calls']) {
  expect(screen.queryByRole('button', { name: /^(Save|Сохранить)$/ })).toBeNull()
  await screen.findByText(/^(Changes saved|Изменения сохранены)$/)
  const writes = calls.mock.calls.filter(([url, init]) => url === path && init.method === 'POST')
  expect(writes.length).toBeGreaterThan(1)
  const bodies = writes.map(([, init]) => JSON.parse(String(init.body)))
  expect(bodies[0].revision).toBe(revision)
  for (const body of bodies.slice(1)) expect(body.revision).toBe(candidate)
  return bodies.at(-1).objects.Order
}

async function input(name: string, value: string) {
  const control = await screen.findByRole('textbox', { name })
  expect(control.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  fireEvent.change(control, { target: { value } })
}

async function click(name: string) {
  const button = await screen.findByRole('button', { name })
  expect(button).toHaveClass('h-control-md')
  fireEvent.click(button)
}

async function clickMessage(name: string) {
  const dialog = within(await screen.findByRole('alertdialog'))
  const button = dialog.getByRole('button', { name })
  expect(button).toHaveClass('h-9')
  fireEvent.click(button)
}

async function openFields() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Fields' }))
}

const sources = { type: 'parent_many', relation: 'parents', create: true, update: true,
  targets: ['Contact', 'Customer'], multiple: true, attributes: [], settings: { label: 'Sources' } }
const sourceSchema = { object: 'Order', revision, maxHops: 2, fields: { sources } }
const ordinary: Layout = [{ title: 'Overview', sections: [{ title: 'Line items', columns: 1 }],
  groups: [{ title: 'Links', width: 'full', labelWidth: 160, style: 'tile', widget: 'fields',
    rows: [['sources']], settings: { sources: { title: 'All links', relationView: 'rows' } } }] }]
const dedicated: Layout = [{ ...ordinary[0], sections: [...ordinary[0].sections!, { title: 'Sources table', columns: 1 }],
  groups: [...ordinary[0].groups, { widget: 'relations', title: '', hideTitle: true, width: 'full', section: 1, style: 'linear',
    labelWidth: 160, rows: [['sources']], settings: { sources: { relationView: 'table', allowAdd: false } } }] }]

async function openSources(admin = true) {
  const field = { key: 'sources', open: true, properties: [
    { path: '/type', editable: false, value: sources.type },
    { path: '/settings/label', editable: true, value: 'Sources' },
    { path: '/relation', editable: true, value: { targets: sources.targets } },
  ] }
  const versions = { compact: 3 }
  const { calls, published } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, objects: [{ ...entry, fields: [field] }] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: {
        fields: { sources: { type: sources.type, settings: sources.settings } }, relations: { sources: { targets: sources.targets } },
      } }, records: [],
    })
    if (url.endsWith('/schema')) return Response.json(sourceSchema)
    if (init.method === 'PUT') return Response.json({ ...JSON.parse(String(init.body)), version: 5 })
    return Response.json({ schema: sourceSchema, layout: { revision, fields: ['sources'],
      version: versions.compact, content: dedicated } })
  }, 'Order', { admin })
  fireEvent.click(await screen.findByRole('tab', { name: 'Relations' }))
  fireEvent.click(await screen.findByRole('row', { name: /Sources/ }))
  await screen.findByRole('dialog')
  return { calls, published, versions }
}

it('mirrors the shared card and removes only the dedicated table, keeping the ordinary field and custom section', async () => {
  const { calls, published } = await openSources()
  const compact = await screen.findByRole('switch', { name: 'Related table in a separate section' })
  expect(compact).toBeChecked()
  expect(screen.queryByRole('switch', { name: 'Full card' })).toBeNull()
  expect(calls.mock.calls.some(([url]) => url.endsWith('/layouts/detail'))).toBe(false)
  fireEvent.click(compact)
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(0)
  await click('Apply changes')
  fireEvent.click(await screen.findByRole('row', { name: /Sources/ }))
  expect(await screen.findByRole('switch', { name: 'Related table in a separate section' })).not.toBeChecked()
  await click('Cancel')
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes).toHaveLength(1)
  expect(writes[0][0]).toBe('/api/web/records/Order/layouts/compact')
  expect(JSON.parse(String(writes[0][1].body))).toEqual({ revision, version: 3, fields: ['sources'], content: ordinary })
  expect(calls.mock.calls.some(([url, init]) => url.startsWith(path) && init.method === 'POST')).toBe(false)
})

it('rejects a changed layout version before replacing a relation section', async () => {
  const { calls, published, versions } = await openSources()
  fireEvent.click(await screen.findByRole('switch', { name: 'Related table in a separate section' }))
  await click('Apply changes')
  versions.compact++
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(await screen.findByRole('alert')).toHaveTextContent('The data has changed')
  expect(published).not.toHaveBeenCalled()
  expect(calls.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
})

it('does not request card layouts for a delegated metadata editor', async () => {
  const { calls } = await openSources(false)
  expect(screen.queryByText('Related table in a separate section')).toBeNull()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path])
})

it('publishes the new relation first and retries just the shared card with the new catalog revision', async () => {
  const writes: string[] = []
  const user = userEvent.setup()
  const { calls, published } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, relationTargets: ['Line'],
      fieldTypes: [{ key: 'relation_many', instanceOpen: true }] })
    if (url === path) return Response.json({ revision: candidate })
    if (url.endsWith('/schema')) return Response.json({ ...sourceSchema, revision: candidate, fields: {
      lines: { ...sources, type: 'relation_many', relation: 'many', settings: { label: 'Lines' }, targets: ['Line'] },
    } })
    if (init.method === 'GET') return new Response(null, { status: 404 })
    writes.push(url.split('/').at(-1)!)
    if (writes.length === 1) return new Response(null, { status: 503 })
    return Response.json({ ...JSON.parse(String(init.body)), version: 5 })
  })
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  await input('Field key', 'lines')
  await input('Field name', 'Lines')
  await user.click(screen.getByRole('combobox', { name: 'Related object' }))
  await user.click(await screen.findByRole('option', { name: 'Line' }))
  fireEvent.click(screen.getByRole('switch', { name: 'Related table in a separate section' }))
  await click('Apply changes')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Object settings published')
  expect(published).not.toHaveBeenCalled()
  await click('Retry')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  expect(writes).toEqual(['compact', 'compact'])
  const posts = calls.mock.calls.filter(([url, init]) => url === path && init.method === 'POST')
  expect(posts).toHaveLength(1)
  const submitted = JSON.parse(String(posts[0][1].body)).objects.Order
  expect(submitted.relations).toEqual({ lines: { targets: ['Line'] } })
  expect(submitted.fields.lines).toEqual({ type: 'relation_many', settings: { label: 'Lines' } })
  for (const [, init] of calls.mock.calls.filter(([, init]) => init.method === 'PUT')) {
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ version: 0, revision: candidate, fields: ['lines'] })
    expect(body.fields).toEqual(layoutFields(body.content))
    expect(body.content[0].groups.at(-1)).toMatchObject({ widget: 'relations', hideTitle: true,
      rows: [['lines']], settings: { lines: { relationView: 'table' } } })
  }
})

const linkTypes = ['relation', 'relation_many', 'parent', 'parent_many'].map(key => ({ key, instanceOpen: true }))

async function selectRelation(name: string, value: string) {
  await userEvent.click(screen.getByRole('combobox', { name }))
  await userEvent.click(await screen.findByRole('option', { name: value }))
}

it('prefills cascade only for a new polymorphic child with a single parent', async () => {
  mount(() => Response.json({ ...metadata, fieldTypes: linkTypes }))
  await input('Object key', 'Item')
  await input('Singular name', 'Item')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  const cascade = () => screen.getByRole('switch', { name: 'Cascade delete' })
  await selectRelation('Relation type', 'Related record of several object types')
  expect(cascade()).toBeChecked()
  await selectRelation('Relation type', 'Related records of several object types')
  expect(cascade()).not.toBeChecked()
  await selectRelation('Relation type', 'Related record of several object types')
  fireEvent.click(cascade())
  expect(cascade()).not.toBeChecked()
})

it('disables creation of the new child from the parent without disabling creation of parents', async () => {
  const fieldTypes = linkTypes.map(t => ({ ...t, properties: [{ path: '/settings/allowCreateRelation', editable: true }] }))
  const { calls } = mount((url, init) => {
    if (url.endsWith('/export')) return Response.json({ format: 'mpcrm.configuration', version: 1, objects: { Order: {} }, records: [] })
    return Response.json(init.method === 'GET' ? { ...metadata, fieldTypes, relationTargets: ['Order'], objects: [entry] } :
      { revision: candidate })
  }, 'new', { admin: true })
  await input('Object key', 'Item')
  await input('Singular name', 'Item')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  await selectRelation('Related object', 'Orders')
  await selectRelation('Relation type', 'Related record of several object types')
  const create = await within(screen.getByRole('region', { name: 'Current object' })).findByRole('switch', { name: 'Allow creation' })
  expect(create).toBeChecked()
  fireEvent.click(create)
  await click('Apply changes')
  await click('Save')
  const request = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  const objects = JSON.parse(String(request?.[1].body)).objects
  expect(objects.Item.relations.order).toEqual({ targets: ['Order'], cascadeDelete: true })
  expect(objects.Item.fields.order.settings.allowCreateRelation).toBeUndefined()
  expect(objects.Order.relations.items).toEqual({ targets: ['Item'], inverseOf: 'order' })
  expect(objects.Order.fields.items.settings.allowCreateRelation).toBe(false)
})

it('disambiguates relation keys, handles acronyms and respects endpoint restrictions', () => {
  const descriptor = { key: 'relation', instanceOpen: true, composition: {
    attributes: [{ kind: 'uuid', storage: 'reference', suffix: 'Id' }],
  } }
  expect(suggestedKey('CRMAccount', 'relation', new Set(['crmAccountId', 'crmAccount2']), [descriptor])).toBe('crmAccount3')
  expect(suggestedKey('Group', 'relation', new Set(['group']), [descriptor])).toBe('group')
  expect(suggestedKey('URL', 'relation_many', new Set(), [])).toBe('urls')
  expect(suggestedKey('A'.repeat(90), 'relation', new Set(['a'.repeat(63)]), [])).toBe('a'.repeat(62) + '2')
  expect(kindFor('relation_many', 'relation')).toBe('oneToMany')
  expect(kindFor('relation', 'relation_many')).toBe('manyToOne')
  expect(kindFor('parent_many')).toBe('parent_many')
  for (const key of ['User', 'Role', 'Group']) expect(canCascade(key)).toBe(false)
  const properties = [{ path: '/relation', editable: true }]
  expect(canCascade('Order', { key: 'createdBy', open: true, properties })).toBe(false)
  expect(canCascade('Order', { key: 'items', open: true, properties: [
    ...properties, { path: '/settings/systemManaged', editable: false, value: true },
  ] })).toBe(false)
})

it('preserves implicit contact suggestions and explicit indexes on a new one-to-one relation', () => {
  const owner = { fields: { phone: { type: 'phone' }, email: { type: 'email' }, permit: { type: 'relation' } } }
  const peer = { object: 'Permit', source: {}, manual: {},
    value: { ...newField(), type: 'relation', key: 'order', target: 'Order', inverse: 'permit', label: 'Order' } }
  const links = new Map([['permit', { kind: 'oneToOne' as const, manual: {}, peer }]])
  const data = { ...metadata, maxHops: 2, optionCatalogs: {} }
  expect(relationDocuments('Order', owner, links, data, 'en').Order.settings?.indexes).toEqual({ fields: [
    { field: 'email', dedup: true }, { field: 'phone', dedup: true }, { field: 'permit', unique: true },
  ] })
  const indexes = { fields: [{ field: 'email', unique: true }], groups: [{ fields: ['email', 'phone'], unique: true }] }
  const doc = relationDocuments('Order', { ...owner, settings: { indexes } }, links, data, 'en')
  expect(doc.Order.settings?.indexes).toEqual({ ...indexes, fields: [...indexes.fields, { field: 'permit', unique: true }] })
  expect(doc.Permit.relations).toEqual({ order: { targets: ['Order'], inverseOf: 'permit' } })
})

it('keeps self relation fields distinct and publishes one document under the new object key', async () => {
  const { calls } = mount((_, init) => Response.json(init.method === 'GET' ? { ...metadata, fieldTypes: linkTypes } : { revision: candidate }))
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  await selectRelation('Related object', 'Order')
  await selectRelation('Relation type', 'One to one')
  const keys = screen.getAllByRole('textbox', { name: 'Field key' })
  expect(keys[0]).toHaveValue('order')
  expect(keys[1]).toHaveValue('order2')
  fireEvent.change(keys[1], { target: { value: 'order' } })
  expect(keys[0]).toHaveValue('order2')
  fireEvent.change(keys[0], { target: { value: 'order' } })
  await click('Apply changes')
  for (const name of ['Current object', 'Target object']) {
    expect(within(screen.getByRole('region', { name })).getByRole('alert')).toHaveTextContent('This key is already in use')
  }
  fireEvent.change(keys[0], { target: { value: 'primaryOrder' } })
  const names = screen.getAllByRole('textbox', { name: 'Field name' })
  fireEvent.change(names[0], { target: { value: 'Primary order' } })
  fireEvent.change(names[1], { target: { value: 'Replacement' } })
  expect(within(screen.getByRole('region', { name: 'Current object' })).getByRole('heading')).toHaveTextContent('Primary order')
  expect(within(screen.getByRole('region', { name: 'Target object' })).getByRole('heading')).toHaveTextContent('Replacement')
  await click('Apply changes')
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
  await input('Object key', 'Invoice')
  await click('Save')
  const body = JSON.parse(String(calls.mock.calls.at(-1)![1].body))
  expect(Object.keys(body.objects)).toEqual(['Invoice'])
  expect(body.objects.Invoice.relations).toEqual({
    primaryOrder: { targets: ['Invoice'] }, order: { targets: ['Invoice'], inverseOf: 'primaryOrder' },
  })
  expect(body.objects.Invoice.settings.indexes).toEqual({ fields: [{ field: 'primaryOrder', unique: true }] })
})

it('retains the right side when adding an inverse to a published self relation', async () => {
  const link = { targets: ['Order'] }
  const published = { key: 'parent', open: true, properties: [
    { path: '/type', editable: false, value: 'relation' },
    { path: '/settings/label', editable: true, value: 'Parent' }, { path: '/relation', editable: true, value: link },
  ] }
  const source = { fields: { parent: { type: 'relation', settings: { label: 'Parent' } } }, relations: { parent: link } }
  const { calls } = mount((url, init) => {
    if (url.endsWith('/export')) return Response.json({ format: 'mpcrm.configuration', version: 1, objects: { Order: source }, records: [] })
    return Response.json(init.method === 'GET' ? { ...metadata, fieldTypes: linkTypes, relationTargets: ['Order'],
      objects: [{ ...entry, fields: [published] }] } : { revision: candidate })
  }, 'Order')
  fireEvent.click(await screen.findByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  await selectRelation('Related object', 'Orders')
  await selectRelation('Relation type', 'One to many')
  await selectRelation('Inverse field', 'Parent · parent')
  const right = within(screen.getByRole('region', { name: 'Target object' }))
  fireEvent.click(right.getByRole('switch', { name: 'Cascade delete' }))
  fireEvent.change(right.getByRole('textbox', { name: 'Field name' }), { target: { value: 'Original' } })
  await click('Apply changes')
  await autosaved(calls)
  const doc = JSON.parse(String(calls.mock.calls.at(-1)![1].body)).objects.Order
  expect(doc.fields.parent.settings.label).toBe('Original')
  expect(doc.relations).toEqual({ parent: { ...link, cascadeDelete: true }, orders: { ...link, inverseOf: 'parent' } })
})

it('publishes the two ends of multiple relations to one target without replacing its other fields', async () => {
  const line = { ...entry, key: 'Line', properties: [{ path: '/settings/label', editable: true, value: 'Line' }] }
  const source = { fields: { code: { type: 'integer' } } }
  const { calls } = mount((url, init) => {
    if (url.endsWith('/export')) return Response.json({ format: 'mpcrm.configuration', version: 1, objects: { Line: source }, records: [] })
    return Response.json(init.method === 'GET' ? { ...metadata, objects: [line], fieldTypes: linkTypes,
      relationTargets: ['Line'] } : { revision: candidate })
  }, 'new')
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  for (const kind of ['One to many', 'Many to many']) {
    await click('Add relation')
    await selectRelation('Relation type', kind)
    await selectRelation('Related object', 'Line')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply changes' })).toBeEnabled())
    await click('Apply changes')
  }
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
  await input('Object key', 'Line')
  await input('Object key', 'LineOrder')
  await click('Save')
  const docs = JSON.parse(String(calls.mock.calls.at(-1)![1].body)).objects
  expect(docs.LineOrder.relations).toEqual({ lines: { targets: ['Line'], inverseOf: 'order' }, lines2: { targets: ['Line'] } })
  expect(docs.Line.relations).toEqual({ order: { targets: ['LineOrder'] }, orders: { targets: ['LineOrder'], inverseOf: 'lines2' } })
  expect(docs.Line.fields.code).toEqual(source.fields.code)
  expect(docs.Line.fields.order.type).toBe('relation')
})

it('allows a delegate to create a one-sided relation without trying to export the target', async () => {
  const { calls } = mount((_, init) => Response.json(init.method === 'GET' ?
    { ...metadata, fieldTypes: linkTypes, objects: [entry], relationTargets: ['Order'] } :
    { revision: candidate }), 'new', { admin: false })
  await input('Object key', 'Line')
  await input('Singular name', 'Line')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  await selectRelation('Related object', 'Orders')
  expect(screen.queryByRole('combobox', { name: 'Inverse field' })).toBeNull()
  expect(screen.getAllByRole('textbox', { name: 'Field key' })).toHaveLength(1)
  await click('Apply changes')
  await click('Save')
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path, path])
  const docs = JSON.parse(String(calls.mock.calls[1][1].body)).objects
  expect(Object.keys(docs)).toEqual(['Line'])
  expect(docs.Line.relations).toEqual({ order: { targets: ['Order'] } })
})

it('retries a failed target read and publishes a new relation table only on the opposite object', async () => {
  let attempts = 0
  const { calls, published } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, objects: [entry],
      relationTargets: ['Order'], fieldTypes: linkTypes })
    if (url.endsWith('/export')) {
      if (++attempts === 1) return new Response(null, { status: 503 })
      return Response.json({ format: 'mpcrm.configuration', version: 1, objects: { Order: {} }, records: [] })
    }
    if (url === path) return Response.json({ revision: candidate })
    if (url.endsWith('/schema')) return Response.json({ ...sourceSchema, revision: candidate, fields: {
      lines: { ...sources, type: 'relation_many', relation: 'many', settings: { label: 'Lines' }, targets: ['Line'] },
    } })
    if (init.method === 'GET') return new Response(null, { status: 404 })
    return Response.json({ ...JSON.parse(String(init.body)), version: 1 })
  }, 'new')
  await input('Object key', 'Line')
  await input('Singular name', 'Line')
  await input('Plural name', 'Lines')
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  await click('Add relation')
  await selectRelation('Related object', 'Orders')
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled()
  await click('Refresh')
  fireEvent.click(await screen.findByRole('switch', { name: 'Related table in a separate section' }))
  await click('Apply changes')
  await click('Save')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Line'))
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes.map(([url]) => url)).toEqual(['/api/web/records/Order/layouts/compact'])
  expect(JSON.parse(String(writes[0][1].body))).toMatchObject({ fields: ['lines'], revision: candidate })
})

it('resolves a shared catalog default in the live field without copying the options into the schema', async () => {
  const user = userEvent.setup()
  const catalogId = 'c110da77-7154-4aad-a734-a565cac303af'
  const factoryId = 'fa8016ad-fbf6-49af-b45f-d322188d18d6'
  const options = [{ key: 'std', label: 'Standard' }, { key: 'fast', label: 'Express' }]
  const { calls } = mount((_, init) => init.method === 'GET' ? Response.json({
    ...metadata,
    optionCatalogs: {
      [catalogId]: { name: 'Delivery methods', options },
      [factoryId]: { name: 'Standard delivery', readOnly: true, options: ['pickup'] },
      'b0d12e38-14f0-4099-8840-a2076b364182': { name: 'Shared stages', pipelineBound: true, options: ['new'] },
    },
    fieldTypes: [{ key: 'enum', instanceOpen: true,
      properties: [{ path: '/settings/defaultValue', editable: true }, { path: '/settings/allowCustomOptions', editable: true }],
      composition: { attributes: [{ suffix: '', storage: 'column', role: 'value', kind: 'text' }] },
    }],
  }) : Response.json({ revision: candidate }), 'new')
  await input('Object key', 'Shipment')
  await input('Singular name', 'Shipments')
  await openFields()
  await click('Add field')
  await input('Field name', 'Delivery')
  await input('Field key', 'delivery')
  const allowCustom = () => screen.getByRole('switch', { name: 'Allow users to add options' })
  await user.click(allowCustom())
  expect(allowCustom()).toBeChecked()
  await user.click(screen.getByRole('combobox', { name: 'Choice source' }))
  await user.click(await screen.findByRole('option', { name: 'Standard delivery' }))
  expect(allowCustom()).toBeDisabled()
  expect(allowCustom()).not.toBeChecked()
  await user.click(screen.getByRole('combobox', { name: 'Choice source' }))
  await user.click(await screen.findByRole('option', { name: 'Shared stages' }))
  expect(allowCustom()).toBeDisabled()
  expect(screen.getAllByRole('textbox', { name: 'Option key' }).at(-1)).not.toHaveAttribute('readonly')
  await user.click(screen.getByRole('combobox', { name: 'Choice source' }))
  await user.click(await screen.findByRole('option', { name: 'Delivery methods' }))
  expect(allowCustom()).toBeEnabled()
  await user.click(screen.getByRole('combobox', { name: 'Default value' }))
  await user.click(await screen.findByRole('option', { name: 'Standard' }))
  await click('Try field')
  const control = await screen.findByRole('combobox', { name: 'Delivery' })
  expect(control).toHaveTextContent('Standard')
  await user.click(control)
  await user.click(await screen.findByRole('option', { name: 'Express' }))
  expect(control).toHaveTextContent('Express')
  await click('Apply changes')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  expect(calls).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Shipment.fields.delivery.settings).toEqual({
    label: 'Delivery', optionSource: { kind: 'catalog', catalogId }, defaultValue: 'std',
  })
})

it('creates a checklist with an ordered default and keeps preview checkmarks local', async () => {
  const user = userEvent.setup()
  const { calls } = mount((_, init) => init.method === 'GET' ? Response.json({
    ...metadata, fieldTypes: [...metadata.fieldTypes, { key: 'checklist', instanceOpen: true,
      properties: ['defaultValue', 'minItems', 'maxItems'].map(name => ({ path: '/settings/' + name, editable: true })),
      composition: { collection: true, component: 'checklist', attributes: [
        { role: 'text', suffix: 'Text', kind: 'text', storage: 'column' },
        { role: 'checked', suffix: 'Checked', kind: 'boolean', storage: 'column' },
      ] },
    }],
  }) : Response.json({ revision: candidate }), 'new')
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  await openFields()
  await click('Add field')
  await input('Field name', 'Preparation')
  await input('Field key', 'preparation')
  await user.click(screen.getByRole('combobox', { name: 'Field type' }))
  await user.click(await screen.findByRole('option', { name: /Checklist/ }))
  await input('Maximum items', '4')
  await user.type(screen.getByRole('textbox', { name: 'Default value' }), 'Pack{Enter}Ship{Enter}')
  await user.click(screen.getByRole('checkbox', { name: 'Pack' }))
  await click('Try field')
  const preview = within(screen.getByRole('region', { name: 'Try field' }))
  expect(preview.getByRole('checkbox', { name: 'Pack' })).toBeChecked()
  const ship = preview.getByRole('checkbox', { name: 'Ship' })
  expect(ship).not.toBeChecked()
  await user.click(ship)
  expect(ship).toBeChecked()
  await click('Apply changes')
  await user.click(await screen.findByRole('button', { name: 'Save' }))
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order.fields.preparation).toEqual({
    type: 'checklist', settings: { label: 'Preparation', maxItems: 4, defaultValue: [
      { text: 'Pack', checked: true }, { text: 'Ship', checked: false },
    ] },
  })
})

it('creates an object and its fields in one authenticated save', async () => {
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata,
      fieldTypes: [...metadata.fieldTypes, { key: 'relation_many', instanceOpen: true }] })
    return Response.json({ revision: candidate })
  })
  await input('Object key', 'Order')
  await input('Singular name', 'Orders')
  expect(screen.queryByRole('combobox', { name: 'Title field' })).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Title field key' })).toHaveValue('name')
  expect(screen.getByRole('textbox', { name: 'Title field name' })).toHaveValue('Name')
  expect(screen.getByRole('tabpanel', { name: 'Settings' })).toBeVisible()
  fireEvent.click(screen.getByRole('tab', { name: 'Relations' }))
  expect(await screen.findByRole('button', { name: 'Add relation' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Add field' })).toBeNull()
  await openFields()
  await click('Add field')
  await input('Field name', 'Reference')
  await input('Field key', 'reference')
  await click('Apply changes')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  expect(calls).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const [, submit] = calls.mock.calls
  expect(submit[0]).toBe(path)
  expect(submit[1].headers).toMatchObject({ 'X-CSRF-Token': 'session' })
  expect(JSON.parse(String(submit[1].body))).toEqual({ revision, objects: { Order: {
    settings: { label: 'Orders', calendarEnabled: false, titleField: 'name' },
    fields: {
      name: { type: 'short_text', settings: { label: 'Name', required: true } },
      reference: { type: 'short_text', settings: { label: 'Reference' } },
    },
  } } })
})

it('creates one translated title and requests the standard calendar when tasks are enabled', async () => {
  const { calls } = mount((url, init) => init.method === 'GET' ? Response.json({ ...metadata,
    fieldTypes: ['short_text', 'datetime', 'duration', 'boolean'].map(key => ({ key, instanceOpen: true })) }) :
    Response.json({ revision: candidate }), undefined, {}, 'ru')
  await input('Ключ объекта', 'Order')
  await input('Название в единственном числе', 'Заказ')
  const type = screen.getByRole('combobox', { name: 'Тип объекта' })
  expect(type).toHaveTextContent('Базовый')
  await userEvent.click(type)
  expect(screen.queryByRole('option', { name: 'Системный' })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'Каталог' }))
  expect(screen.getByRole('textbox', { name: 'Название поля заголовка' })).toHaveValue('Название')
  await input('Ключ поля заголовка', 'createdAt')
  await userEvent.click(await screen.findByRole('button', { name: 'Сохранить' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Этот ключ уже занят.')
  expect(calls).toHaveBeenCalledTimes(1)
  await input('Ключ поля заголовка', 'orderNumber')
  await input('Название поля заголовка', 'Номер заказа')
  fireEvent.click(screen.getByRole('switch', { name: 'Задачи' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Сохранить' }))
  const doc = JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order
  expect(doc.settings.titleField).toBe('orderNumber')
  expect(doc.settings.implicitName).toBe(false)
  expect(doc.fields).not.toHaveProperty('name')
  expect(doc.fields.orderNumber).toEqual({ type: 'short_text', settings: { label: 'Order number', required: true } })
  expect(doc.settings.translations.ru.fields).toEqual({ orderNumber: 'Номер заказа' })
  expect(doc.settings).toMatchObject({ objectType: 'catalog', calendarEnabled: true, tasksEnabled: true })
  expect(doc.settings).not.toHaveProperty('scheduleStartField')
  expect(Object.keys(doc.fields)).toEqual(['orderNumber'])
})

it('coalesces settings and sends an edit made during publication against the acknowledged revision', async () => {
  let acknowledge!: (response: Response) => void
  const first = new Promise<Response>(resolve => { acknowledge = resolve })
  const edits: { revision: string; objects: { Order: { settings: { label: string } } } }[] = []
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [entry] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: { label: 'Orders' } } }, records: [],
    })
    edits.push(JSON.parse(String(init.body)))
    return edits.length === 1 ? first : Response.json({ revision: 'c'.repeat(64) })
  })
  vi.stubGlobal('fetch', calls)
  const published = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Builder csrfToken="session" dark={false} object="Order" onPublished={published} />
  </QueryClientProvider></I18nProvider>)
  await input('Singular name', 'Sale')
  await waitFor(() => expect(edits).toHaveLength(1), { timeout: 450 })
  await input('Singular name', 'Sales')
  await input('Singular name', 'Purchases')
  acknowledge(Response.json({ revision: candidate }))
  await autosaved(calls, 2)
  expect(edits.map(edit => [edit.revision, edit.objects.Order.settings.label])).toEqual([
    [revision, 'Sale'], [candidate, 'Purchases'],
  ])
  await waitFor(() => expect(published).toHaveBeenCalledTimes(1))
})

it('does not repeat a previous success when cancelling a new field', async () => {
  const { calls } = manage()
  await input('Object description', 'Revised')
  await screen.findByText('Changes saved')
  await openFields()
  await click('Add field')
  await click('Cancel')
  expect(screen.queryByText('Changes saved')).toBeNull()
  await autosaved(calls)
})

it('preserves authored settings and rejects stale publication without silently retrying', async () => {
  const original = {
    settings: { label: 'Orders', indexes: { fields: [{ field: 'code', unique: true }] } },
    fields: { code: { type: 'short_text', settings: { maxLength: 22 } }, owner: { type: 'relation' } },
    relations: { owner: { targets: ['User'] } },
  }
  const { calls, published } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, objects: [entry] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: original }, records: [],
    })
    return Response.json({ error: 'metadata_revision_conflict' }, { status: 409 })
  }, 'Order')
  await input('Singular name', 'Orders 2')
  await autosaved(calls)
  await screen.findByRole('alert')
  expect(published).not.toHaveBeenCalled()
  expect(calls.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    [path, 'GET'], ['/api/web/admin/configuration/export', 'POST'], [path, 'POST'], [path, 'GET'],
  ])
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({ objects: ['Order'], sourceOnly: true })
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order).toEqual({
    ...original, settings: { ...original.settings, label: 'Orders 2' },
  })
})

it('compiles conditional requirements, relation targets and a complete pipeline with explicit terminal stages', () => {
  const fields = [
    { ...newField(), type: 'boolean', key: 'approved', label: 'Approved' },
    { ...newField(), key: 'code', label: 'Code', when: 'approved' },
    { ...newField(), type: 'relation', key: 'customer', label: 'Customer', target: 'Customer' },
    { ...newField(), type: 'enum', key: 'stage', label: 'Stage', pipeline: true,
      stageRoles: { start: 'new', success: 'won', failure: 'lost' },
      options: [{ key: 'new', label: 'New' }, { key: 'work', label: 'Work' }, { key: 'won', label: 'Won' }, { key: 'lost', label: 'Lost' }] },
  ]
  const doc = compileFields({}, 'Orders', fields)
  expect(doc.fields.code.settings?.rules).toEqual({ required: [{ field: 'approved', op: 'eq', value: true }] })
  expect(doc.relations?.customer).toEqual({ targets: ['Customer'] })
  expect(doc.settings.pipeline).toMatchObject({
    field: 'stage', stages: [
      { key: 'new', kind: 'start' }, { key: 'work', kind: 'normal' },
      { key: 'won', kind: 'success' }, { key: 'lost', kind: 'failure' },
    ],
    transitions: expect.arrayContaining([{ from: 'new', to: 'work' }, { from: 'work', to: 'won' }, { from: 'work', to: 'lost' }]),
  })
})

it('allows a new required field to depend on a published checkbox', async () => {
  const fields = { approved: { type: 'boolean', settings: { label: 'Approved' } } }
  const { calls } = mount(url => {
    if (url === path) return Response.json({ ...metadata, objects: [entry] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { fields } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  await click('Add field')
  await input('Field name', 'Reference')
  await input('Field key', 'reference')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('combobox', { name: 'Required' }))
  await user.click(await screen.findByRole('option', { name: /Approved/ }))
  await click('Apply changes')
  await autosaved(calls)
  const submit = calls.mock.calls[2]
  expect(JSON.parse(String(submit[1].body)).objects.Order.fields.reference.settings.rules).toEqual({
    required: [{ field: 'approved', op: 'eq', value: true }],
  })
})

it('shows General read-only and publishes edits to multiple roles together, preserving exceptions', async () => {
  const reader = 'c6bcaf84-2014-4393-b9ae-b7c5ca82c4c8'
  const roleId = 'c52340d6-9558-457b-bd10-3a4abd2ee00a'
  const original = {
    revision, defaultRoleId: 'aa5372ce-facc-4257-a5c2-4702b0ad002e', protectedRoleIds: ['aa5372ce-facc-4257-a5c2-4702b0ad002e'], availableScopes: ['all', 'own'], ownerField: 'assignee',
    grants: [
      { roleId, action: 'read', scope: 'all', fields: ['name'] },
      { roleId: 'aa5372ce-facc-4257-a5c2-4702b0ad002e', action: 'delete', scope: 'all' },
      { roleId, action: 'delete', scope: 'own' },
    ],
  }
  const { calls, published } = mount((url, init) => {
    if (url === path) return Response.json({ ...metadata, objects: [entry] })
    if (url.endsWith('/configuration/export')) return Response.json({ error: 'forbidden' }, { status: 403 })
    if (url.endsWith('/Role/query')) return Response.json({ items: [
      { id: roleId, version: 1, values: { name: 'Editors' } },
      { id: reader, version: 1, values: { name: 'Readers' } },
      { id: original.defaultRoleId, version: 1, values: { name: 'General' } },
    ] })
    if (init.method === 'GET') return Response.json(original)
    return new Response(null, { status: 204 })
  }, 'Order')
  fireEvent.click(await screen.findByRole('tab', { name: 'Access' }))
  const table = within(await screen.findByRole('table', { name: 'Role permissions' }))
  const general = await table.findByRole('row', { name: /General/ })
  expect(within(general).queryByRole('combobox')).toBeNull()
  expect(table.queryByRole('combobox', { name: 'Role' })).toBeNull()
  const user = userEvent.setup()
  await user.click(table.getByRole('combobox', { name: 'Delete · Editors' }))
  await user.click(await screen.findByRole('option', { name: 'No' }))
  expect(within(table.getByRole('row', { name: /Readers/ })).getAllByRole('combobox')).toHaveLength(1)
  await user.click(table.getByRole('combobox', { name: 'Read · Readers' }))
  await user.click(await screen.findByRole('option', { name: 'Own' }))
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(0)
  await click('Save')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes).toHaveLength(1)
  expect(writes[0][0]).toBe('/api/web/admin/acl/Order')
  expect(JSON.parse(String(writes[0][1].body))).toEqual({
    ...original, grants: [...original.grants.slice(0, 2), { roleId: reader, action: 'read', scope: 'own' }],
  })
})

it('seeds an empty stage field and lets the author replace required roles and remove cancellation', async () => {
  const { calls } = mount((_, init) => init.method === 'GET' ? Response.json({
    ...metadata, fieldTypes: [{ key: 'enum', instanceOpen: true }],
  }) : Response.json({ revision: candidate }), 'new')
  await input('Object key', 'Shipment')
  await input('Singular name', 'Shipment')
  await openFields()
  await click('Add field')
  await input('Field name', 'Stage')
  await input('Field key', 'phase')
  fireEvent.click(screen.getByRole('switch', { name: 'Use as pipeline stages' }))
  expect(screen.getByRole('combobox', { name: 'Success' })).toHaveTextContent('Completed')
  await click('Remove option · lost')
  expect(screen.getByRole('combobox', { name: 'Failure' })).toHaveTextContent('None')
  await click('Remove option · new')
  await click('Apply changes')
  expect(screen.getByText('Assign one start stage and one success stage.')).toBeVisible()
  await userEvent.click(screen.getByRole('combobox', { name: 'Start' }))
  await userEvent.click(await screen.findByRole('option', { name: 'In progress' }))
  await click('Apply changes')
  await click('Save')
  await waitFor(() => expect(calls.mock.calls.some(([, init]) => init.method === 'POST')).toBe(true))
  const write = calls.mock.calls.find(([, init]) => init.method === 'POST')!
  expect(JSON.parse(String(write[1].body)).objects.Shipment.settings.pipeline).toMatchObject({
    field: 'phase', stages: [{ key: 'work', kind: 'start' }, { key: 'won', kind: 'success' }],
    transitions: [{ from: 'work', to: 'won' }],
  })
})

it('uses assigned stages independently of option order and requires only start and success', () => {
  const phase = {
    ...newField(), type: 'enum', key: 'phase', label: 'Stage', pipeline: true, reopen: true,
    options: [{ key: 'end', label: 'Done' }, { key: 'old', label: 'Old', active: false }, { key: 'begin', label: 'Open' }],
    stageRoles: { start: 'begin', success: 'end' },
  }
  expect(fieldProblem(phase, [phase], new Set(), new Map())).toBeUndefined()
  expect(compileFields({}, 'Deals', [phase]).settings.pipeline).toEqual({
    field: 'phase', stages: [{ key: 'end', kind: 'success' }, { key: 'begin', kind: 'start' }],
    transitions: [{ from: 'begin', to: 'end' }, { from: 'end', to: 'begin' }],
  })
  for (const stageRoles of [{ start: 'begin' }, { success: 'end' }, { start: 'old', success: 'end' }]) {
    expect(fieldProblem({ ...phase, stageRoles }, [], new Set(), new Map())).toBe('shortPipeline')
  }
})

it('makes reopening explicit and keeps the configured image mode and attachment type', () => {
  const phase = {
    ...newField(), type: 'enum', key: 'phase', label: 'Stage', pipeline: true,
    stageRoles: { start: 'new', success: 'won', failure: 'lost' },
    options: [{ key: 'new', label: 'New' }, { key: 'won', label: 'Won' }, { key: 'lost', label: 'Lost' }],
  }
  const transitions = [{ from: 'new', to: 'won' }, { from: 'new', to: 'lost' }]
  expect(compileFields({}, 'Deals', [phase]).settings.pipeline).toMatchObject({ transitions })
  const object = compileFields({}, 'Deals', [
    { ...phase, reopen: true },
    { ...newField(), type: 'image', key: 'photo', label: 'Photo', mode: 'avatar' },
    { ...newField(), type: 'attachments', key: 'files', label: 'Files' },
  ])
  expect(object.settings.pipeline).toMatchObject({
    transitions: [...transitions, { from: 'won', to: 'new' }, { from: 'lost', to: 'new' }],
  })
  expect(object.fields.photo).toEqual({ type: 'image', settings: { label: 'Photo', mode: 'avatar' } })
  expect(object.fields.files).toEqual({ type: 'attachments', settings: { label: 'Files' } })
})

const fileLimits = ['minItems', 'maxItems'].map(name => ({
  path: '/settings/' + name, editable: true, declaration: { kind: 'integer', minimum: 0, maximum: 1000 },
}))

it('sets one file through maxItems and remembers the multiple-file limit in a new field', async () => {
  const user = userEvent.setup()
  const { calls } = mount((_, init) => init.method === 'GET' ? Response.json({
    ...metadata, fieldTypes: [{ key: 'attachments', instanceOpen: true, properties: fileLimits }],
  }) : Response.json({ revision: candidate }), 'new')
  await input('Object key', 'Order')
  await input('Singular name', 'Orders')
  await openFields()
  await click('Add field')
  await input('Field name', 'Invoice')
  await input('Field key', 'invoice')
  const mode = await screen.findByRole('combobox', { name: 'File selection' })
  expect(mode).toHaveTextContent('Multiple files')
  const maximum = screen.getByRole('textbox', { name: 'Maximum items' })
  await user.type(maximum, '12')
  await user.click(mode)
  await user.click(await screen.findByRole('option', { name: 'One file' }))
  expect(maximum).toHaveValue('1')
  await user.click(mode)
  await user.click(await screen.findByRole('option', { name: 'Multiple files' }))
  expect(maximum).toHaveValue('12')
  await input('Minimum items', '2')
  expect(mode).toBeDisabled()
  await input('Minimum items', '1')
  await user.click(mode)
  await user.click(await screen.findByRole('option', { name: 'One file' }))
  await click('Apply changes')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order.fields.invoice).toEqual({
    type: 'attachments', settings: { label: 'Invoice', minItems: 1, maxItems: 1 },
  })
})

it('uses the editable limits of each published file field and preserves unrelated settings', async () => {
  const user = userEvent.setup()
  const fields = {
    invoice: { type: 'attachments', settings: { label: 'Invoice', maxItems: 1, required: true } },
    scans: { type: 'attachments', settings: { label: 'Scans', maxItems: 7 } },
    locked: { type: 'attachments', settings: { label: 'Locked', maxItems: 4 } },
  }
  const item = { ...entry, instance: true, fields: Object.entries(fields).map(([key, field]) => ({
    key, open: true, properties: [
      { path: '/type', editable: false, value: field.type },
      { path: '/settings/label', editable: true, value: field.settings.label },
      fileLimits[0], { ...fileLimits[1], value: field.settings.maxItems, editable: key !== 'locked' },
    ],
  })) }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { fields } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Locked/ }))
  expect(await screen.findByRole('textbox', { name: 'Field name' })).toHaveValue('Locked')
  expect(screen.queryByRole('combobox', { name: 'File selection' })).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'Maximum items' })).toBeNull()
  await click('Apply changes')
  fireEvent.click(await screen.findByRole('row', { name: /Invoice/ }))
  const mode = await screen.findByRole('combobox', { name: 'File selection' })
  expect(mode).toHaveTextContent('One file')
  await user.click(mode)
  await user.click(await screen.findByRole('option', { name: 'Multiple files' }))
  await click('Apply changes')
  fireEvent.click(await screen.findByRole('row', { name: /Scans/ }))
  const scans = await screen.findByRole('combobox', { name: 'File selection' })
  expect(scans).toHaveTextContent('Multiple files')
  await input('Maximum items', '15')
  await user.click(scans)
  await user.click(await screen.findByRole('option', { name: 'One file' }))
  await input('Minimum items', '2')
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled()
  await input('Minimum items', '')
  await click('Apply changes')
  expect((await latestObject(calls)).fields).toEqual({
    invoice: { type: 'attachments', settings: { label: 'Invoice', required: true } },
    scans: { type: 'attachments', settings: { label: 'Scans', maxItems: 1 } },
    locked: fields.locked,
  })
})

it('publishes parallel alternatives and return edges without connecting the siblings', () => {
  const phase = {
    ...newField(), type: 'enum', key: 'phase', label: 'Stage', pipeline: true, reopen: true,
    stageRoles: { start: 'new', success: 'won', failure: 'lost' },
    options: [{ key: 'new', label: 'New' }, { key: 'check', label: 'Check' }, { key: 'review', label: 'Review' }, { key: 'won', label: 'Won' }, { key: 'lost', label: 'Lost' }],
    moves: new Map([['new', ['check', 'review', 'lost']], ['check', ['new', 'won']]]),
  }
  expect(fieldProblem(phase, [phase], new Set(), new Map())).toBeUndefined()
  expect(compileFields({}, 'Deals', [phase]).settings.pipeline).toMatchObject({
    transitions: [
      { from: 'new', to: 'check' }, { from: 'new', to: 'review' }, { from: 'new', to: 'lost' },
      { from: 'check', to: 'new' }, { from: 'check', to: 'won' },
      { from: 'review', to: 'won' }, { from: 'review', to: 'lost' },
      { from: 'won', to: 'new' }, { from: 'lost', to: 'new' },
    ],
  })
  phase.moves.set('new', ['check', 'lost'])
  expect(fieldProblem(phase, [phase], new Set(), new Map())).toBe('unreachable')
  phase.moves.set('new', ['missing'])
  expect(fieldProblem(phase, [phase], new Set(), new Map())).toBe('invalidMoves')
})

const archiveFlag = { path: '/settings/archived', editable: true }
const deleteFlag = { path: '/settings/deleted', editable: true }
const deletedObject = { key: 'Order', instance: true, open: false, addFields: false, addRelations: false,
  properties: [{ ...deleteFlag, editable: false, value: true }] }
const codeField = { key: 'code', open: true, properties: [
  { path: '/type', editable: false, value: 'short_text' },
  { path: '/settings/label', editable: true, value: 'Code' },
  { path: '/settings/required', editable: true }, archiveFlag,
] }
const custom = { ...entry, instance: true, properties: [
  ...entry.properties, archiveFlag, { path: '/settings/description', editable: true },
  { path: '/settings/titleField', editable: true, value: 'name', declaration: { choices: ['name', 'code'] } },
], fields: [...entry.fields, codeField] }
const authored = { settings: { label: 'Orders', description: 'Current' },
  fields: { code: { type: 'short_text', settings: { label: 'Code', maxLength: 42, hidden: true } } } }

function manage() {
  return mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: authored }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
}

it('searches active and archived objects separately and opens factory details without an export', async () => {
  const factory = { ...entry, key: 'User', instance: false, properties: [] }
  const archived = { ...custom, key: 'Old', properties: [{ ...archiveFlag, value: true }] }
  const { calls } = mount(() => Response.json({ ...metadata, objects: [custom, factory, archived] }))
  await screen.findByRole('row', { name: /Orders/ })
  const pages = screen.getByRole('navigation', { name: 'Record pages' })
  expect(pages).toHaveTextContent('Total records 2')
  expect(screen.queryByRole('row', { name: /Old/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Search' }), { target: { value: 'USE' } })
  expect(pages).toHaveTextContent('Total records 1')
  expect(screen.queryByRole('row', { name: /Orders/ })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Archived' }))
  await screen.findByRole('row', { name: /Old/ })
  expect(screen.queryByRole('row', { name: /Orders/ })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Active' }))
  expect(screen.getByRole('textbox', { name: 'Search' })).toHaveValue('USE')
  expect(screen.queryByRole('row', { name: /Orders/ })).toBeNull()
  fireEvent.click(screen.getByRole('row', { name: /User/ }))
  await screen.findByRole('tab', { name: 'Access' })
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('edits an imported formula without changing the original field type or its expression encoding', async () => {
  const formula = { enabled: true, expression: { version: 2, source: '{name} + "!"' } }
  const item = { ...custom, fields: [entry.fields[0], { ...codeField, properties: [...codeField.properties,
    { path: '/settings/formula', editable: true, value: formula }] }] }
  const definition = { ...authored, fields: { code: { type: 'short_text', settings: { label: 'Code', formula } } } }
  const { calls } = mount((url, init) => {
    if (url.endsWith('/expressions/functions')) return Response.json({ functions: [] })
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: definition }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  const enabled = await screen.findByRole('switch', { name: 'Calculate automatically' })
  expect(enabled).toBeChecked()
  expect(screen.queryByRole('switch', { name: 'Required' })).toBeNull()
  expect(await screen.findByRole('textbox', { name: 'Formula' })).toHaveValue(formula.expression.source)
  fireEvent.click(enabled)
  expect(screen.queryByRole('textbox', { name: 'Formula' })).toBeNull()
  fireEvent.click(enabled)
  await input('Formula', '{name} + "?"')
  await click('Apply changes')
  await autosaved(calls)
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.fields.code).toEqual({ type: 'short_text',
    settings: { label: 'Code', formula: { enabled: true, expression: { version: 2, source: '{name} + "?"' } } } })
})

it('enables a money formula in one edit, using the previous default currency and clearing conflicting values', async () => {
  const settings = { label: 'Price', required: true, defaultValue: { value: '10', currency: 'EUR' }, defaultCurrency: 'USD' }
  const properties = ['required', 'defaultValue', 'defaultCurrency', 'currency', 'formula'].map(key => ({
    path: '/settings/' + key, editable: true, value: settings[key as keyof typeof settings],
  }))
  const item = { ...custom, fields: [{ key: 'price', open: true, properties: [
    { path: '/type', editable: false, value: 'currency' }, { path: '/settings/label', editable: true, value: 'Price' }, ...properties,
  ] }] }
  const definition = { ...authored, fields: { price: { type: 'currency', settings } } }
  const { calls } = mount((url, init) => {
    if (url.endsWith('/expressions/functions')) return Response.json({ functions: [] })
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: definition }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Price/ }))
  expect(await screen.findByRole('switch', { name: 'Required' })).toBeChecked()
  fireEvent.click(await screen.findByRole('switch', { name: 'Calculate automatically' }))
  expect(screen.queryByRole('switch', { name: 'Required' })).toBeNull()
  await input('Formula', '12')
  await click('Apply changes')
  await autosaved(calls)
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body))).toMatchObject({ objects: { Order: { fields: { price: {
    type: 'currency', settings: { ...settings, required: false, defaultValue: null, currency: 'EUR',
      formula: { enabled: true, expression: '12' } },
  } } } } })
})

it('requires a currency choice for a new money formula when no currency is preferred', async () => {
  const fieldTypes = [{ key: 'currency', instanceOpen: true, properties: [
    { path: '/settings/formula', editable: true }, { path: '/settings/currency', editable: true },
    { path: '/settings/required', editable: true },
  ] }]
  const { calls } = mount((url, init) => {
    if (url.endsWith('/expressions/functions')) return Response.json({ functions: [] })
    if (init.method === 'GET') return Response.json({ ...metadata, fieldTypes, objects: [custom] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: authored }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  await click('Add field')
  await input('Field name', 'Price')
  await input('Field key', 'price')
  fireEvent.click(screen.getByRole('switch', { name: 'Required' }))
  fireEvent.click(screen.getByRole('switch', { name: 'Calculate automatically' }))
  await input('Formula', '12')
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled()
  await userEvent.click(screen.getByRole('combobox', { name: 'Fixed currency' }))
  await userEvent.click(await screen.findByRole('option', { name: /EUR/ }))
  await click('Apply changes')
  await autosaved(calls)
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.fields.price).toEqual({ type: 'currency',
    settings: { label: 'Price', currency: 'EUR', formula: { enabled: true, expression: '12' } } })
})

it('keeps a protected required flag intact when a formula would need to clear it', async () => {
  const field = { ...codeField, properties: [...codeField.properties.filter(property => property.path !== '/settings/required'),
    { path: '/settings/required', editable: false, value: true }, { path: '/settings/formula', editable: true }] }
  const item = { ...custom, fields: [field] }
  const definition = { ...authored, fields: { code: { type: 'short_text', settings: { label: 'Code', required: true } } } }
  mount((url, init) => {
    if (url.endsWith('/expressions/functions')) return Response.json({ functions: [] })
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    return Response.json({ format: 'mpcrm.configuration', version: 1, objects: { Order: definition }, records: [] })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  expect(await screen.findByRole('switch', { name: 'Calculate automatically' })).toBeDisabled()
})

it('uses the active installation captions in the manager and edits only the current field translation', async () => {
  const translations = {
    en: { fields: { code: 'Order reference' } },
    ru: { label: 'Заказ', pluralLabel: 'Заказы', fields: { code: 'Код заказа', scheduleStart: 'Начало работ' } },
  }
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/pluralLabel', editable: true, value: 'Orders' },
    { path: '/settings/translations', editable: true, value: translations },
  ], fields: [codeField, ...['name', 'tags', 'status', 'scheduleStart'].map(key => ({ key, open: true,
    properties: [{ path: '/settings/label', editable: true, value: key[0].toUpperCase() + key.slice(1) }] }))] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { ...authored,
        settings: { ...authored.settings, pluralLabel: 'Orders', implicitName: false, translations } } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, undefined, {}, 'ru')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Поиск' }))
  await user.type(screen.getByRole('textbox', { name: 'Поиск' }), 'заказы')
  await user.click(await screen.findByRole('row', { name: /Заказы/ }))
  expect(await screen.findByRole('textbox', { name: 'Название в единственном числе' })).toHaveValue('Заказ')
  expect(screen.getByRole('textbox', { name: 'Название во множественном числе' })).toHaveValue('Заказы')
  await input('Название в единственном числе', 'Заказ клиента')
  const plural = screen.getByRole('textbox', { name: 'Название во множественном числе' })
  await user.clear(plural)
  expect(plural).toHaveValue('')
  await user.type(plural, 'Заказы клиентов')
  await user.click(screen.getByRole('combobox', { name: 'Поле заголовка' }))
  await user.click(screen.getByRole('option', { name: 'Код заказа · code' }))
  await user.click(screen.getByRole('tab', { name: 'Поля' }))
  for (const label of ['Теги', 'Статус', 'Название', 'Начало работ']) {
    expect(screen.getByRole('cell', { name: label })).toBeVisible()
  }
  fireEvent.click(screen.getByRole('row', { name: /Код заказа/ }))
  expect(screen.getByRole('textbox', { name: 'Название поля' })).toHaveValue('Код заказа')
  await input('Название поля', 'Номер')
  await click('Применить изменения')
  expect(screen.getByRole('cell', { name: 'Номер' })).toBeVisible()
  const result = await latestObject(calls)
  expect(result.fields.code).toEqual(authored.fields.code)
  expect(result.settings).toEqual({ ...authored.settings, pluralLabel: 'Orders', titleField: 'code', implicitName: false,
    translations: { ...translations, ru: { label: 'Заказ клиента', pluralLabel: 'Заказы клиентов',
      fields: { ...translations.ru.fields, code: 'Номер' } } } })
})

it('keeps an English override attached to its locale when its editor is temporarily empty', async () => {
  const translations = { en: { pluralLabel: 'Purchases' }, ru: { pluralLabel: 'Заказы' } }
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/pluralLabel', editable: true, value: 'Orders' },
    { path: '/settings/translations', editable: true, value: translations },
  ] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { ...authored,
        settings: { ...authored.settings, pluralLabel: 'Orders', translations } } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  const user = userEvent.setup()
  const plural = await screen.findByRole('textbox', { name: 'Plural name' })
  expect(plural).toHaveValue('Purchases')
  await user.clear(plural)
  await user.type(plural, 'Sales')
  const result = await latestObject(calls)
  expect(result.settings).toEqual({ ...authored.settings, pluralLabel: 'Orders',
    translations: { ...translations, en: { pluralLabel: 'Sales' } } })
})

it('keeps projected captions localized in read-only settings without revealing the implicit name switch', async () => {
  const item = { ...custom, properties: [
    ...custom.properties.filter(prop => prop.path !== '/settings/titleField'),
    { path: '/settings/titleField', editable: false, value: 'code' },
    { path: '/settings/implicitName', editable: false, value: false },
    { path: '/settings/pluralLabel', editable: false, value: 'Orders' },
    { path: '/settings/translations', editable: false, value: {
      ru: { label: 'Заказ', pluralLabel: 'Заказы', fields: { code: 'Номер' } },
    } },
  ] }
  const { calls } = mount(() => Response.json({ ...metadata, objects: [item] }), 'Order', { admin: false }, 'ru')
  expect(await screen.findByText('Заказы')).toBeVisible()
  expect(screen.getByText('Номер · code')).toBeVisible()
  expect(screen.queryByText('implicitName')).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('omits a field archived in this draft from the available titles', async () => {
  manage()
  await openFields()
  await userEvent.click(await screen.findByRole('button', { name: 'Field actions · Code' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Archive field' }))
  const user = userEvent.setup()
  await user.click(screen.getByRole('tab', { name: 'Settings' }))
  await user.click(screen.getByRole('combobox', { name: 'Title field' }))
  expect(await screen.findByRole('option', { name: 'Name · name' })).toBeVisible()
  expect(screen.queryByRole('option', { name: /Code/ })).toBeNull()
})

it('changes an existing field and title while keeping unrelated settings and hidden properties intact', async () => {
  const { calls } = manage()
  await input('Object description', 'Revised')
  expect(screen.queryByRole('button', { name: /Object actions ·/ })).toBeNull()
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox', { name: 'Title field' }))
  await user.click(screen.getByRole('option', { name: /Code/ }))
  await openFields()
  fireEvent.click(screen.getByRole('row', { name: /Code/ }))
  await input('Field name', 'Order code')
  expect(screen.queryByRole('switch', { name: 'Hidden' })).toBeNull()
  await click('Apply changes')
  expect(await latestObject(calls)).toEqual({
    settings: { label: 'Orders', description: 'Revised', titleField: 'code' },
    fields: { code: { type: 'short_text', settings: { label: 'Order code', maxLength: 42, hidden: true } } },
  })
})

it('publishes eight independent card modes on the new target object', async () => {
  const { calls } = mount((_, init) => init.method === 'GET' ? Response.json(metadata) : Response.json({ revision: candidate }))
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  const matrix = within(await screen.findByRole('table', { name: 'Card opening' }))
  expect(matrix.getAllByRole('combobox')).toHaveLength(8)
  const user = userEvent.setup()
  for (const [label, initial, next] of [
    ['Open record · Directly', 'Side panel', 'Modal dialog'],
    ['Open record · From a relation', 'Modal dialog', 'Side panel'],
    ['Open record · From calendar', 'Modal dialog', 'Side panel'],
    ['Open record · From Kanban', 'Modal dialog', 'Side panel'],
    ['Create record · Directly', 'Modal dialog', 'Side panel'],
    ['Create record · From a relation', 'Modal dialog', 'Side panel'],
    ['Create record · From calendar', 'Modal dialog', 'Side panel'],
    ['Create record · From Kanban', 'Modal dialog', 'Side panel'],
  ]) {
    const mode = matrix.getByRole('combobox', { name: label })
    expect(mode).toHaveTextContent(initial)
    await user.click(mode)
    await user.click(await screen.findByRole('option', { name: next }))
    expect(mode).toHaveTextContent(next)
  }
  await user.click(screen.getByRole('button', { name: 'Save' }))
  const order = JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order
  expect(order.settings).toMatchObject({
    openCard: 'dialog', createCard: 'panel', openRelatedCard: 'panel', createRelatedCard: 'panel',
    openCalendarCard: 'panel', createCalendarCard: 'panel', openBoardCard: 'panel', createBoardCard: 'panel',
  })
})

it('adds the rich description and primary checklist from object settings while keeping object help independent', async () => {
  const { calls } = mount((_, init) => init.method === 'GET' ? Response.json({ ...metadata,
    fieldTypes: [...metadata.fieldTypes, { key: 'rich_text', instanceOpen: true }, { key: 'checklist', instanceOpen: true }] }) : Response.json({ revision: candidate }))
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  await input('Object description', 'Help for admins')
  const toggle = screen.getByRole('switch', { name: 'Description' })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  const checklist = screen.getByRole('switch', { name: 'Checklist' })
  expect(checklist).not.toBeChecked()
  fireEvent.click(checklist)
  expect(checklist).toBeChecked()
  fireEvent.click(checklist)
  expect(checklist).not.toBeChecked()
  expect(toggle).toBeChecked()
  fireEvent.click(checklist)
  await openFields()
  expect(screen.queryByRole('button', { name: /Description · description|Checklist · checklist/ })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  const order = JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order
  expect(order.settings.description).toBe('Help for admins')
  expect(order.settings.translations.ru.fields.description).toBe('Описание')
  expect(order.fields.description).toEqual({ type: 'rich_text', settings: {
    label: 'Description', presentation: { layoutEditor: false },
  } })
  expect(order.settings.translations.ru.fields.checklist).toBe('Чек-лист')
  expect(order.fields.checklist).toEqual({ type: 'checklist', settings: {
    label: 'Checklist', presentation: { layoutEditor: false },
  } })
})

it('reserves the description key in the field manager and still allows other rich documents', async () => {
  mount(() => Response.json({ ...metadata, fieldTypes: [{ key: 'rich_text', instanceOpen: true }] }))
  await openFields()
  await click('Add field')
  await input('Field name', 'Notes')
  await input('Field key', 'description')
  await click('Apply changes')
  expect(await screen.findByText(/Enable Description in object settings/)).toBeVisible()
  await input('Field key', 'notes')
  await click('Apply changes')
  expect(await screen.findByRole('button', { name: 'Notes · notes' })).toBeVisible()
})

it.each([
  { key: 'description', label: 'Description', type: 'rich_text', options: {} },
  { key: 'checklist', label: 'Checklist', type: 'checklist', options: { maxItems: 5, defaultValue: [{ text: 'Call', checked: false }] } },
].flatMap(field => [true, false].map(enabled => ({ ...field, enabled }))))(
  'sets $key visibility independently of the old full card (currently enabled: $enabled)', async ({ key, label, type, options, enabled }) => {
  const field = { type, settings: {
    ...options,
    label: 'Notes', protected: true, presentation: { create: enabled, compact: enabled, detail: !enabled, copyable: false },
  } }
  const item = { ...custom, addFields: false, fields: [...custom.fields, { key, open: true,
    properties: [{ path: '/type', editable: false, value: type }, archiveFlag, deleteFlag,
      { path: '/settings/presentation', editable: true, value: field.settings.presentation }] }] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: authored.settings, fields: { [key]: field } } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  const toggle = await screen.findByRole('switch', { name: label })
  expect(toggle).toHaveAttribute('aria-checked', String(enabled))
  fireEvent.click(toggle)
  await openFields()
  expect(screen.queryByRole('button', { name: 'Field actions · ' + label })).toBeNull()
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order).toEqual({
    settings: authored.settings,
    fields: { [key]: { ...field, settings: { ...field.settings,
      presentation: { create: !enabled, compact: !enabled, detail: !enabled, copyable: false } } } },
  })
})

it.each(['long_text', 'rich_text'])('leaves a conflicting or protected %s description untouched', async type => {
  const item = { ...custom, fields: [...custom.fields, { key: 'description', open: true,
    properties: [{ path: '/settings/presentation', editable: false }] }] }
  mount((url) => url === path ? Response.json({ ...metadata, objects: [item],
    fieldTypes: [...metadata.fieldTypes, { key: 'rich_text', instanceOpen: true }] }) : Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: authored.settings,
        fields: { description: { type } } } }, records: [],
    }), 'Order')
  const toggle = await screen.findByRole('switch', { name: 'Description' })
  expect(toggle).toHaveAttribute('aria-checked', String(type === 'rich_text'))
  expect(toggle).toBeDisabled()
})

it.each([
  ['short_text', {}, true, false],
  ['checklist', { archived: true }, true, false],
  ['checklist', { hidden: true }, true, false],
  ['checklist', { deleted: true }, true, false],
  ['checklist', {}, false, true],
] as const)('leaves a conflicting or protected checklist untouched (%s, %j, editable %s)', async (type, settings, editable, enabled) => {
  const item = { ...custom, fields: [...custom.fields, { key: 'checklist', open: true,
    properties: [{ path: '/settings/presentation', editable }] }] }
  mount(url => url === path ? Response.json({ ...metadata, objects: [item],
    fieldTypes: [...metadata.fieldTypes, { key: 'checklist', instanceOpen: true }] }) : Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: authored.settings,
        fields: { checklist: { type, settings } } } }, records: [],
    }), 'Order')
  const toggle = await screen.findByRole('switch', { name: 'Checklist' })
  expect(toggle).toHaveAttribute('aria-checked', String(enabled))
  expect(toggle).toBeDisabled()
})

it('shows the fixed Task description and checklist as enabled in the read-only overview', async () => {
  const task = { key: 'Task', open: false, addFields: false, addRelations: false,
    fields: [{ key: 'description', open: false }, { key: 'checklist', open: false }] }
  mount(() => Response.json({ ...metadata, objects: [task] }), 'Task')
  expect(await screen.findByText('Description')).toBeVisible()
  expect(screen.getByText('Checklist')).toBeVisible()
  expect(screen.getAllByText('Enabled')).toHaveLength(2)
  expect(screen.queryByRole('switch', { name: /Description|Checklist/ })).toBeNull()
})

it('binds the shared priority once, keeps a conflicting column intact and preserves the binding while off', async () => {
  const id = '32560892-a992-4ae3-96d2-5e7745fa0788'
  const fields = { priority: { type: 'short_text', settings: { label: 'Customer rating' } } }
  const item = { ...custom, properties: [...custom.properties, ...['priorityEnabled', 'priorityField', 'historyEnabled']
    .map(name => ({ path: '/settings/' + name, editable: true }))] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item],
      fieldTypes: [...metadata.fieldTypes, { key: 'enum', instanceOpen: true }],
      optionCatalogs: { [id]: { key: 'taskPriority', name: 'Priority', factoryObject: 'Task', factoryField: 'priority',
        options: [{ key: 'normal', label: 'Normal' }] } } })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: authored.settings, fields } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  const toggle = await screen.findByRole('switch', { name: 'Priority' })
  expect(toggle).not.toBeChecked()
  expect(screen.queryByRole('button', { name: /Object actions ·/ })).toBeNull()
  fireEvent.click(await screen.findByRole('switch', { name: 'History' }))
  fireEvent.click(toggle)
  fireEvent.click(toggle)
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  const doc = await latestObject(calls)
  const created = { type: 'enum', settings: { label: 'Priority', defaultValue: 'normal', optionSource: { kind: 'catalog', catalogId: id } } }
  expect(doc.settings).toMatchObject({ priorityEnabled: true, priorityField: 'priority2', historyEnabled: false })
  expect(doc.fields).toEqual({ ...fields, priority2: created })
  fireEvent.click(await screen.findByRole('switch', { name: 'Priority' }))
  expect(await latestObject(calls)).toEqual({
    ...doc, settings: { ...doc.settings, priorityEnabled: false },
  })
})

it.each([false, true])('confirms the manager row action and saves only the archive flag (currently archived: %s)', async restore => {
  const item = { ...custom, properties: [...entry.properties, { ...archiveFlag, value: restore }] }
  const document = restore ? { ...authored, settings: { ...authored.settings, archived: true } } : authored
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: document }, records: [],
    })
    return Response.json({ revision: candidate })
  })
  if (restore) fireEvent.click(await screen.findByRole('tab', { name: 'Archived' }))
  const action = restore ? 'Restore object' : 'Archive object'
  await userEvent.click(await screen.findByRole('button', { name: 'Object actions · Orders' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: action }))
  await screen.findByRole('dialog', { name: action + ' · Orders' })
  await waitFor(() => expect(screen.getByRole('button', { name: action })).toBeEnabled())
  expect(published).not.toHaveBeenCalled()
  expect(calls).toHaveBeenCalledTimes(2)
  await click(action)
  await waitFor(() => expect(published).toHaveBeenCalledWith(restore ? 'Order' : ''))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path, '/api/web/admin/configuration/export', path])
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toEqual({ revision, objects: { Order: {
    ...authored, settings: { ...authored.settings, archived: !restore },
  } } })
})

it.each([false, true])('confirms object deletion with the reviewed definition (archived: %s)', async archived => {
  const item = { ...custom, properties: [...entry.properties, { ...archiveFlag, value: archived }, deleteFlag] }
  const document = { ...authored, settings: { ...authored.settings, archived } }
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: document }, records: [],
    })
    if (url === path + '/preview') return Response.json({ revision, candidate, objects: [deletedObject] })
    return Response.json({ revision: candidate })
  })
  if (archived) fireEvent.click(await screen.findByRole('tab', { name: 'Archived' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Object actions · Orders' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete object' }))
  await screen.findByRole('dialog', { name: 'Delete object · Orders' })
  expect(screen.getByText(/technical key will remain reserved/)).toBeVisible()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Delete object' })).toBeEnabled())
  expect(published).not.toHaveBeenCalled()
  expect(calls).toHaveBeenCalledTimes(2)
  await click('Delete object')
  await waitFor(() => expect(published).toHaveBeenCalledWith(''))
  expect(calls.mock.calls[2][1].body).toBe(calls.mock.calls[3][1].body)
  expect(JSON.parse(String(calls.mock.calls[3][1].body))).toEqual({ revision, objects: { Order: {
    ...authored, settings: { ...authored.settings, deleted: true },
  } } })
})

it.each([
  { reason: 'two settings', expected: /Order.*required.*Check the setting type.*Order.*due.*Select a supported option/, response: () => Response.json({
    error: 'invalid_metadata_change', issues: [
      { object: 'Order', path: '/fields/name/settings/required', code: 'invalid_type' },
      { object: 'Order', field: 'due', code: 'invalid_choice' },
    ],
  }, { status: 400 }) },
  { reason: 'shared filter', expected: /Order.*amount.*Filter.*Order · Unpaid/, response: () => Response.json({
    error: 'invalid_metadata_change', issues: [{ object: 'Order', field: 'amount', code: 'archive_dependency',
      params: { kind: 'filter', location: 'Order · Unpaid' } }],
  }, { status: 400 }) },
  { reason: 'dependencies', expected: /Check relations with other objects/, response: () => Response.json({
    error: 'invalid_metadata_change', issues: [{ object: 'Order', path: '/settings/deleted', code: 'archive_dependency' }],
  }, { status: 400 }) },
  { reason: 'an ignored flag', expected: /The data has changed/, response: () => Response.json({ revision, candidate, objects: [custom] }) },
])('blocks object deletion on $reason without publishing', async ({ response, expected }) => {
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [{ ...custom, properties: [...entry.properties, deleteFlag] }] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: authored }, records: [],
    })
    return response()
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Object actions · Orders' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete object' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Delete object' })).toBeEnabled())
  await click('Delete object')
  expect(await screen.findByText(expected)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Delete object' })).toBeNull()
  expect(published).not.toHaveBeenCalled()
  expect(calls).toHaveBeenCalledTimes(3)
})

it('hides deleted objects from both tabs while retaining their technical keys', async () => {
  const { calls } = mount(() => Response.json({ ...metadata, objects: [deletedObject, { ...entry, key: 'User', instance: false, properties: [] }] }))
  await screen.findByRole('row', { name: /User/ })
  expect(screen.queryByRole('row', { name: /Order/ })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Archived' }))
  expect(screen.queryByRole('row', { name: /Order/ })).toBeNull()
  await click('New object')
  await input('Object key', 'Order')
  await input('Singular name', 'Orders')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  expect(screen.getByRole('textbox', { name: 'Object key' })).toBeInvalid()
  expect(await screen.findByText(/A deleted object reserves this key/, { selector: '[role="alert"]' })).toBeInTheDocument()
  expect(calls).toHaveBeenCalledTimes(1)
})

it.each([{ admin: false }, { canManage: false }, {}])('hides unavailable row archive and deletion commands for %j', async rights => {
  const item = { ...custom, properties: [...custom.properties, deleteFlag] }
  const objects = [
    { ...item, instance: false }, { ...item, key: 'Closed', open: false },
    { ...custom, key: 'Protected', properties: [{ ...archiveFlag, editable: false }, { ...deleteFlag, editable: false }] },
    ...Object.keys(rights).length ? [{ ...item, key: 'Other' }] : [],
  ]
  const { calls } = mount(() => Response.json({ ...metadata, objects }), undefined, rights)
  await screen.findByRole('row', { name: /Protected/ })
  expect(screen.queryByRole('button', { name: /Object actions ·/ })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('publishes the selected polymorphic targets and cascade settings without turning them into a fixed relation', () => {
  const parent = { ...newField(), type: 'parent_many', key: 'sources', label: 'Sources', cascade: true }
  expect(fieldProblem(parent, [parent], new Set(), new Map())).toBe('missingTarget')
  const complete = { ...parent, targets: ['Case', 'Order'] }
  const reverse = { ...newField(), type: 'relation_many', key: 'items', label: 'Items', target: 'Item', inverse: 'order' }
  expect(compileFields({}, 'Deals', [complete, reverse]).relations).toEqual({
    sources: { targets: ['Case', 'Order'], cascadeDelete: true }, items: { targets: ['Item'], inverseOf: 'order' },
  })
})

it('allows indexing only eligible fields, retaining the group ID and unrelated constraints', async () => {
  const listed = { fields: [{ field: 'name', dedup: true }], groups: [{ fields: ['name', 'code'], unique: true }] }
  const indexes = { ...listed, groups: [{ ...listed.groups[0], id: 45 }] }
  const choices = ['name', 'code']
  const description = { path: '/settings/indexes', editable: true, value: indexes,
    declaration: { shape: { properties: {
      fields: { items: { properties: { field: { choices } } } },
      groups: { items: { properties: { fields: { items: { choices } } } } },
    } } } }
  const item = { ...custom, properties: [...custom.properties, description] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [],
      objects: { Order: { ...authored, settings: { ...authored.settings, indexes: listed } } },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  fireEvent.click(await screen.findByRole('tab', { name: 'Indexes' }))
  const user = userEvent.setup()
  expect(await screen.findByRole('button', { name: /An index speeds up lookups/ })).toBeVisible()
  expect(screen.getByRole('button', { name: /All fields together must be unique/ })).toBeVisible()
  expect(screen.queryByText(/An index speeds up lookups/)).toBeNull()
  await user.click(await screen.findByRole('combobox', { name: 'Indexed field' }))
  expect(screen.queryByRole('option', { name: 'name' })).toBeNull()
  await user.click(screen.getByRole('option', { name: /Code/ }))
  await click('Add index')
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order.settings.indexes).toEqual({
    fields: [listed.fields[0], { field: 'code' }], groups: indexes.groups,
  })
})

it('keeps option keys, colors and inactive status when renaming an existing choice', async () => {
  const option = { key: 'old', label: 'Old name', color: '#ff00bb', active: false }
  const item = { ...custom, fields: [{ key: 'kind', open: true, properties: [
    { path: '/type', editable: false, value: 'enum' },
    { path: '/settings/options', editable: true, value: [option] },
  ] }] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [],
      objects: { Order: { fields: { kind: { type: 'enum', settings: { options: [option] } } } } },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /kind/ }))
  fireEvent.change(await screen.findByDisplayValue('Old name'), { target: { value: 'Retired' } })
  await click('Apply changes')
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order.fields.kind.settings.options)
    .toEqual([{ ...option, labels: { en: 'Retired' } }])
})

it('publishes the selected catalog and field together without changing the catalog binding', async () => {
  const id = 'c110da77-7154-4aad-a734-a565cac303af'
  const source = { kind: 'catalog', catalogId: id }
  const option = { key: 'InProgress', label: 'In progress', labels: { ru: 'В работе' }, active: true, color: 'lime' }
  const field = { type: 'multi_enum', settings: { label: 'Stages', optionSource: source } }
  const item = { ...custom, fields: [{ key: 'stages', open: true, properties: [
    { path: '/type', editable: false, value: field.type },
    { path: '/settings/label', editable: true, value: field.settings.label },
    { path: '/settings/optionSource', editable: true, value: source },
    { path: '/settings/options', editable: true },
    { path: '/settings/allowCustomOptions', editable: true },
  ] }] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item],
      optionCatalogs: { [id]: { name: 'Lead stages', options: [option, 'done'] } },
    })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [], objects: { Order: { fields: { stages: field } } },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Stages/ }))
  expect(await screen.findByRole('combobox', { name: 'Choice source' })).toBeDisabled()
  await input('Field name', 'Order stages')
  fireEvent.change(await screen.findByDisplayValue('In progress'), { target: { value: 'In review' } })
  fireEvent.click(screen.getByRole('switch', { name: 'Allow users to add options' }))
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path, '/api/web/admin/configuration/export'])
  await click('Apply changes')
  await autosaved(calls)
  expect(screen.queryByRole('switch', { name: 'Prepare in background' })).toBeNull()
  const submit = calls.mock.calls[2]
  expect(submit[0]).toBe(path)
  const body = JSON.parse(String(submit[1].body))
  expect(body.catalogOptions).toEqual({ [id]: [{ ...option, labels: { ru: 'В работе', en: 'In review' } }, 'done'] })
  expect(body.objects.Order.fields.stages).toEqual({ type: 'multi_enum', settings: {
    label: 'Order stages', optionSource: source, allowCustomOptions: true,
  } })
  expect(calls).toHaveBeenCalledTimes(3)
})

it('assigns a shared catalog without duplicating its options on the field', () => {
  const catalog = '943bc2b1-7060-4264-8e47-305ed4f492f4'
  const other = '8d4541b6-6b88-4a55-b4fa-3067dea576f4'
  const lists = catalogLabels({ [catalog]: { name: 'Kinds', options: [] }, [other]: { name: 'Kinds', options: [] } })
  expect([...lists.values()]).toEqual(['Kinds · ' + catalog, 'Kinds · ' + other])
  const field = { ...newField(), type: 'enum', key: 'kind', label: 'Kind', options: [{ key: 'ignored', label: 'ignored' }], catalog }
  expect(fieldProblem(field, [field], new Set(), new Map())).toBeUndefined()
  expect(compileFields({}, 'Deals', [field]).fields.kind.settings).toEqual({
    label: 'Kind', optionSource: { kind: 'catalog', catalogId: catalog },
  })
})

const first = '11111111-1111-4111-a111-111111111111'
const second = '22222222-2222-4222-a222-222222222222'
const existing = '33333333-3333-4333-a333-333333333333'

it('rejects duplicate source IDs and oversized groups and prevents redirections through discarded package peers', () => {
  const row = { object: 'Order', id: first, values: {} }
  const pack = (records: unknown[]) => JSON.stringify({ format: 'mpcrm.configuration', version: 1, objects: {}, records })
  expect(() => parsePackage(pack([row, { ...row, object: 'Invoice' }]))).toThrow()
  expect(() => parsePackage(pack(Array.from({ length: 201 }, (_, index) => ({
    ...row, id: first.slice(0, -3) + String(index).padStart(3, '0'),
  }))))).toThrow()
  expect(() => parsePackage(pack([]))).toThrow()
  const peer = { id: first, version: 0, fields: ['code'], unique: false }
  expect(changeDecision({ [second]: first }, { [second]: [peer] }, first, existing)).toEqual({ [first]: existing })
  expect(changeDecision({ [second]: first }, { [second]: [{ ...peer, version: 3 }] }, first, existing))
    .toEqual({ [first]: existing, [second]: first })
})

it('imports a legacy ZIP in the transfer screen and drops the reviewed digest on same-name replacement', async () => {
  let metadataAvailable = true
  const { calls } = mount((url, init) => {
    if (init.method === 'GET' && !metadataAvailable) return Response.json({ error: 'metadata_unavailable' }, { status: 503 })
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom] })
    const inventory = { selected: ['entity:Invoice'], unsupported: ['permissions'] }
    if (url.endsWith('/legacy/sections')) return Response.json(inventory)
    return Response.json({ ...inventory, revision, digest: candidate, objects: ['Invoice'], records: 0 })
  }, 'transfer')
  const file = (version: string) => new File(['PK\x03\x04', version], 'Previous CRM.ZIP', { type: 'application/octet-stream' })
  const first = file('first')
  const second = file('second')
  const upload = (archive: File) => userEvent.upload(screen.getByLabelText('Configuration file'), archive)
  await upload(first)
  async function preview() {
    expect(document.querySelectorAll('input[type=file]')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
    await click('Inspect archive')
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Definition · Invoice' }))
    await click('Preview import')
    await screen.findByRole('button', { name: 'Import selection' })
  }
  await preview()
  expect(calls).toHaveBeenCalledTimes(2)
  await upload(second)
  await preview()
  expect(calls).toHaveBeenCalledTimes(4)
  metadataAvailable = false
  await click('Import selection')
  await screen.findByText('Could not read the current catalog revision')
  expect(screen.getByText('Import completed')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  metadataAvailable = true
  await click('Check catalog revision again')
  await screen.findByText('Catalog revision matches the import receipt')
  const base = '/api/web/admin/imports/legacy/'
  const section = '?section=entity%3AInvoice'
  expect(calls.mock.calls.slice(0, 5).map(([url]) => url)).toEqual([
    base + 'sections', base + 'preview' + section, base + 'sections', base + 'preview' + section,
    base + 'apply' + section + '&digest=' + candidate,
  ])
  for (const [i, [, init]] of calls.mock.calls.slice(0, 5).entries()) {
    expect(init.body).toBe(i < 2 ? first : second)
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/zip', 'X-CSRF-Token': 'session' })
  }
  expect(calls.mock.calls.filter(([, init]) => init.method !== 'GET')).toHaveLength(5)
})

it('distinguishes unsupported files and JSON limits from the separate ZIP limit on the import tab', async () => {
  const { calls } = mount(() => Response.json({ ...metadata, objects: [custom] }))
  await click('Transfer configuration')
  async function upload(name: string, mib: number) {
    const file = new File(['file'], name)
    Object.defineProperty(file, 'size', { value: mib * 1024 * 1024 })
    await userEvent.upload(screen.getByLabelText('Configuration file'), file)
  }
  await upload('wrong.csv', 18)
  expect(await screen.findByRole('alert')).toHaveTextContent('JSON file or an MP_CRM v1 ZIP')
  await upload('large.json', 18)
  expect(await screen.findByRole('alert')).toHaveTextContent('16 MiB')
  await upload('archive.zip', 18)
  expect(await screen.findByRole('button', { name: 'Inspect archive' })).toBeEnabled()
  await upload('large.zip', 129)
  expect(await screen.findByRole('alert')).toHaveTextContent('128 MiB')
  expect(screen.getByRole('button', { name: 'Inspect archive' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Remove file large.zip' }))
  expect(screen.queryByRole('button', { name: 'Inspect archive' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('previews a schema-only JSON import, preserves numeric tokens and confirms the same package and digest', async () => {
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom] })
    const review = { revision, objects: ['Invoice'], catalogs: [first], records: 0, dependencies: { Invoice: ['Order'] }, conflicts: [], matches: {}, external: {} }
    if (url.endsWith('/configuration/preview')) return Response.json({ ...review, digest: candidate })
    return Response.json(review)
  }, 'transfer')
  const catalogs = { [first]: { name: 'Payment methods', options: ['cash'] } }
  const fields = { method: { type: 'enum', settings: { optionSource: { kind: 'catalog', catalogId: first } } } }
  const original = '{"format":"mpcrm.configuration","version":1,"objects":{"Invoice":{"settings":{"amount":123456789012345678.90},"fields":' +
    JSON.stringify(fields) + '}},"catalogs":' + JSON.stringify(catalogs) + ',"records":[]}'
  const file = new File([original], 'input.json', { type: 'application/json' })
  Object.defineProperty(file, 'text', { value: async () => original })
  fireEvent.change(await screen.findByLabelText('Configuration file'), { target: { files: [file] } })
  await click('Preview')
  await screen.findByRole('button', { name: 'Apply configuration' })
  expect(calls).toHaveBeenCalledTimes(2)
  expect(calls.mock.calls[1][0]).toBe('/api/web/admin/configuration/preview')
  expect(calls.mock.calls[1][1].body).toContain(original)
  expect(screen.getByText('Shared lists · Payment methods')).toBeVisible()
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(2)
  await click('Apply configuration')
  await waitFor(() => expect(published).toHaveBeenCalledWith(''))
  expect(calls.mock.calls[2][0]).toBe('/api/web/admin/configuration/apply')
  expect(calls.mock.calls[2][1].body).toContain(original)
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toEqual({
    ...JSON.parse(String(calls.mock.calls[1][1].body)), digest: candidate,
  })
})

it('reviews package peers, preserves integer tokens and rechecks the decisions before applying', async () => {
  const user = userEvent.setup()
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom] })
    const review = { revision, objects: [], records: 1, dependencies: {}, external: {},
      matches: { [second]: [{ id: first, version: 0, fields: ['code'], unique: true, groupId: 7 }] } }
    if (JSON.parse(String(init.body)).decisions[second] === first) return Response.json({ ...review, conflicts: [], digest: candidate })
    return Response.json({ ...review, records: 2, conflicts: [{ object: 'Order', code: 'duplicate', path: '/records/' + second }] })
  }, 'transfer')
  const source = '{"format":"mpcrm.configuration","version":1,"objects":{},"records":[' +
    '{"object":"Order","id":"' + first + '","values":{"name":"A","code":9223372036854775807}},' +
    '{"object":"Order","id":"' + second + '","values":{"name":"B","code":9223372036854775807}}]}'
  const file = new File([source], 'orders.json')
  Object.defineProperty(file, 'text', { value: async () => source })
  fireEvent.change(await screen.findByLabelText('Configuration file'), { target: { files: [file] } })
  await click('Preview')
  await user.click(await screen.findByRole('combobox', { name: /Decision.*Order.*B/ }))
  expect(screen.queryByRole('option', { name: 'Create a separate record' })).toBeNull()
  await user.click(await screen.findByRole('option', { name: /Package.*Order.*A/ }))
  expect(screen.queryByRole('button', { name: 'Apply configuration' })).toBeNull()
  await click('Preview')
  await click('Apply configuration')
  expect(calls).toHaveBeenCalledTimes(3)
  await user.click(await screen.findByRole('button', { name: 'Confirm import' }))
  await waitFor(() => expect(published).toHaveBeenCalledWith(''))
  const apply = calls.mock.calls[3]
  expect(apply[0]).toBe('/api/web/admin/configuration/apply')
  expect(apply[1].body).toContain(source)
  expect(JSON.parse(String(apply[1].body))).toEqual({ ...JSON.parse(String(calls.mock.calls[2][1].body)), digest: candidate })
  expect(JSON.parse(String(apply[1].body))).toMatchObject({
    objects: [], records: [first, second], choices: {}, decisions: { [second]: first }, replacements: {},
  })
})

it('rejects malformed business records locally before sending an import', async () => {
  const { calls } = mount(() => Response.json({ ...metadata, objects: [custom] }))
  await click('Transfer configuration')
  const original = JSON.stringify({ format: 'mpcrm.configuration', version: 1, objects: { Invoice: {} }, records: [{}] })
  const file = new File([original], 'data.json')
  Object.defineProperty(file, 'text', { value: async () => original })
  fireEvent.change(await screen.findByLabelText('Configuration file'), { target: { files: [file] } })
  await screen.findByRole('alert')
  expect(calls).toHaveBeenCalledTimes(1)
})

it('saves the pipeline and the object from a single draft, including edits made before changing tabs', async () => {
  const item = { ...custom, properties: [...custom.properties,
    ...['pipeline', 'kanbanEnabled', 'kanbanField'].map(key => ({ path: '/settings/' + key, editable: true }))] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata,
      fieldTypes: [{ key: 'enum', instanceOpen: true }], objects: [item],
    })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [], objects: { Order: authored },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await input('Object description', 'Updated')
  fireEvent.click(await screen.findByRole('tab', { name: 'Pipelines' }))
  await click('Add pipeline')
  await click('Add just the field')
  await openFields()
  expect(screen.getByRole('button', { name: /^Stage · stage$/ })).toBeEnabled()
  fireEvent.click(screen.getByRole('tab', { name: 'Pipelines' }))
  await click('Add pipeline')
  for (const [role, label] of [['Start', 'New'], ['Success', 'Completed'], ['Failure', 'Cancelled']]) {
    await userEvent.click(screen.getByRole('combobox', { name: role }))
    await userEvent.click(await screen.findByRole('option', { name: label }))
  }
  await click('Apply')
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
  expect(screen.queryByRole('switch', { name: 'Kanban' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Kanban field' })).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Object description' })).toHaveValue('Updated')
  const order = await latestObject(calls)
  expect(order.settings).not.toHaveProperty('kanbanField')
  expect(order.settings).not.toHaveProperty('kanbanEnabled')
  expect(order).toMatchObject({
    settings: { ...authored.settings, description: 'Updated', pipeline: { field: 'stage', key: 'main', label: 'Main pipeline' } },
    fields: { ...authored.fields, stage: { type: 'enum' } },
  })
})

it('restores an archived field and leaves other authored attributes intact', async () => {
  const field = custom.fields[1]
  const archived = { ...field, properties: [
    { path: '/type', editable: false, value: 'short_text' },
    { path: '/settings/label', editable: true, value: 'Code' }, { ...archiveFlag, value: true },
  ] }
  const item = { ...custom, fields: [archived] }
  const settings = { ...authored.fields.code.settings, archived: true }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [],
      objects: { Order: { fields: { code: { type: 'short_text', settings } } } },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('switch', { name: 'Show archived fields' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Field actions · Code' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Restore field' }))
  expect(screen.queryByRole('row', { name: /Code/ })).toBeNull()
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order.fields.code.settings)
    .toEqual({ ...settings, archived: false })
})

it('removes a field from the draft only after confirming the row action', async () => {
  const item = { ...custom, fields: [{ ...codeField, properties: [
    ...codeField.properties, { path: '/settings/deleted', editable: true },
  ] }] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: authored }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  await userEvent.click(await screen.findByRole('button', { name: 'Field actions · Code' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete field' }))
  await clickMessage('Cancel')
  expect(await screen.findByRole('row', { name: /Code/ })).toBeVisible()
  await userEvent.click(await screen.findByRole('button', { name: 'Field actions · Code' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete field' }))
  expect(calls).toHaveBeenCalledTimes(2)
  await clickMessage('Delete field')
  expect(screen.queryByRole('row', { name: /Code/ })).toBeNull()
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order.fields.code.settings)
    .toEqual({ ...authored.fields.code.settings, deleted: true })
})

it('edits permissions without changing ownership, General or unlisted fields', async () => {
  const roleId = 'c52340d6-9558-457b-bd10-3a4abd2ee00a'
  const other = 'aa5372ce-facc-4257-a5c2-4702b0ad002e'
  const general = { roleId, action: 'read', scope: 'all' }
  const read = { roleId: other, action: 'read', scope: 'all' }
  const grant = { roleId: other, action: 'update', scope: 'group', fields: ['name', 'code'],
    fieldAccess: { name: 'own' }, attributeAccess: { name: 'all' } }
  const original = { revision, defaultRoleId: roleId, protectedRoleIds: [roleId], availableScopes: ['all', 'own'], groupField: 'team', grants: [general, read, grant] }
  const item = { ...custom, fields: [
    { key: 'name', open: true, grantActions: ['read', 'update'], attributes: [{ key: 'name', role: 'value', open: true }] },
    { key: 'team', open: true, scopeTarget: 'Group' },
  ] }
  const { calls, published } = mount((url, init) => {
    if (url === path) return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({ error: 'forbidden' }, { status: 403 })
    if (url.endsWith('/Role/query')) return Response.json({ items: [{ id: other, version: 1, values: { name: 'Editors' } }] })
    if (init.method === 'GET') return Response.json(original)
    return new Response(null, { status: 204 })
  }, 'Order')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('tab', { name: 'Access' }))
  const editors = await screen.findByRole('button', { name: 'Editors' })
  expect(screen.queryByRole('combobox', { name: 'Group field' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Assign · Editors' })).toBeNull()
  await user.click(screen.getByRole('combobox', { name: 'Comments · Editors' }))
  expect(screen.queryByRole('option', { name: 'Group' })).toBeNull()
  await user.click(await screen.findByRole('option', { name: 'Own' }))
  await user.click(editors)
  await user.click(await screen.findByRole('combobox', { name: /Edit · Editors · / }))
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Same as object', 'No'])
  await user.click(await screen.findByRole('option', { name: 'No' }))
  await click('Save')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const written = calls.mock.calls.find(([, init]) => init.method === 'PUT')
  expect(JSON.parse(String(written?.[1].body))).toEqual({
    ...original, groupField: 'team', grants: [general, read, { ...grant, fieldAccess: { name: 'none' } },
      { roleId: other, action: 'comment', scope: 'own' }],
  })
})

it('cancels a filtered object matrix without sending a partial grant', async () => {
  const roleId = 'c52340d6-9558-457b-bd10-3a4abd2ee00a'
  const { calls } = mount(url => {
    if (url === path) return Response.json({ ...metadata, objects: [{ ...custom, instance: false }] })
    if (url.endsWith('/Role/query')) return Response.json({ items: [{ id: roleId, version: 1, values: { name: 'Editors' } }] })
    return Response.json({ revision, defaultRoleId: 'aa5372ce-facc-4257-a5c2-4702b0ad002e',
      availableScopes: ['all', 'own'], grants: [] })
  }, 'Order')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('tab', { name: 'Access' }))
  await user.click(await screen.findByRole('combobox', { name: 'Read · Editors' }))
  await user.click(screen.getByRole('option', { name: 'Own' }))
  const search = screen.getByRole('textbox', { name: 'Find by name' })
  await user.type(search, 'nobody')
  expect(screen.getByText('No matching roles.')).toBeVisible()
  await click('Cancel')
  await user.click(within(await screen.findByRole('alertdialog', { name: 'Save changes?' })).getByRole('button', { name: 'No' }))
  await user.clear(search)
  expect(await screen.findByRole('combobox', { name: 'Read · Editors' })).toHaveTextContent('No')
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(calls.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
})

it('keeps the field access draft on conflict and never grants more than object access', async () => {
  const general = 'aa5372ce-facc-4257-a5c2-4702b0ad002e'
  const editor = 'c52340d6-9558-457b-bd10-3a4abd2ee00a'
  const grants = [
    { roleId: general, action: 'read', scope: 'all' },
    { roleId: editor, action: 'read', scope: 'own', attributeAccess: { code: 'own' } },
    { roleId: editor, action: 'create', scope: 'all' },
  ]
  const item = { ...custom, fields: [{ ...codeField, grantActions: ['read', 'create', 'update'] }] }
  const original = { revision, defaultRoleId: general, protectedRoleIds: [general], availableScopes: ['all', 'own'], grants }
  const { calls, published } = mount((url, init) => {
    if (url === path) return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({ error: 'forbidden' }, { status: 403 })
    if (url.endsWith('/Role/query')) return Response.json({ items: [{ id: editor, version: 1, values: { name: 'Editors' } }] })
    if (init.method === 'GET') return Response.json(original)
    return Response.json({ error: 'acl_conflict' }, { status: 409 })
  }, 'Order')
  const user = userEvent.setup()
  await openFields()
  await user.click(await screen.findByRole('row', { name: /Code/ }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Code' }))
  await user.click(dialog.getByRole('tab', { name: 'Access' }))
  const read = await dialog.findByRole('combobox', { name: 'Read · Editors · Code' })
  expect(dialog.queryByRole('combobox', { name: /Edit · Editors/ })).toBeNull()
  expect(dialog.getAllByRole('columnheader').slice(1).map(th => th.textContent)).toEqual(['Read', 'Edit'])
  expect(dialog.queryByRole('combobox', { name: /Create · Editors/ })).toBeNull()
  expect(within(dialog.getByRole('row', { name: /General/ })).queryByRole('combobox')).toBeNull()
  await user.click(read)
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Same as object', 'No'])
  await user.click(screen.getByRole('option', { name: 'No' }))
  expect(dialog.queryByRole('combobox', { name: /Create · Editors/ })).toBeNull()
  const save = dialog.getByRole('button', { name: 'Save' })
  await user.click(save)
  expect(await dialog.findByRole('alert')).toHaveTextContent('The data has changed')
  expect(save).toBeDisabled()
  expect(read).toHaveTextContent('No')
  await user.click(dialog.getByRole('tab', { name: 'Settings' }))
  const discard = await screen.findByRole('alertdialog', { name: 'Discard changes?' })
  await user.click(within(discard).getByRole('button', { name: 'No' }))
  expect(read).toHaveTextContent('No')
  await user.click(await dialog.findByRole('button', { name: 'Refresh' }))
  await user.click(await screen.findByRole('button', { name: 'Yes' }))
  expect(await dialog.findByRole('combobox', { name: 'Read · Editors · Code' })).toHaveTextContent('Same as object')
  expect(published).not.toHaveBeenCalled()
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes).toHaveLength(1)
  expect(writes[0][0]).toBe('/api/web/admin/acl/Order')
  expect(JSON.parse(String(writes[0][1].body))).toEqual({
    ...original, grants: [grants[0], { ...grants[1], fieldAccess: { code: 'none' } }, grants[2]],
  })
})

it('shows a new publication in a clean editor after a background refresh', async () => {
  let label = 'Orders'
  const { calls, client } = mount(() => Response.json({ ...metadata, revision: label === 'Orders' ? revision : candidate,
    objects: [{ ...entry, instance: false, properties: [{ ...entry.properties[0], value: label }],
      overrideSource: { settings: { label } } }],
  }), 'Order')
  expect(await screen.findByDisplayValue(label)).toBeVisible()
  label = 'Shipments'
  await act(async () => { await client.invalidateQueries() })
  expect(await screen.findByDisplayValue(label)).toBeVisible()
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('retains an edited field on a background refresh that withdraws its record operations', async () => {
  const roleId = 'c52340d6-9558-457b-bd10-3a4abd2ee00a'
  let archived = false
  const { calls, client } = mount(url => {
    const version = archived ? candidate : revision
    if (url === path) return Response.json({ ...metadata, revision: version, objects: [
      { ...custom, instance: false, fields: [{ ...codeField, grantActions: archived ? [] : ['read'] }] },
    ] })
    if (url.endsWith('/Role/query')) return Response.json({ items: [{ id: roleId, version: 1, values: { name: 'Editors' } }] })
    return Response.json({ revision: version, defaultRoleId: 'aa5372ce-facc-4257-a5c2-4702b0ad002e',
      availableScopes: ['all', 'own'], grants: [{ roleId, action: 'read', scope: 'all' }] })
  }, 'Order')
  const user = userEvent.setup()
  await openFields()
  await user.click(await screen.findByRole('row', { name: /Code/ }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Code' }))
  await user.click(dialog.getByRole('tab', { name: 'Access' }))
  await user.click(await dialog.findByRole('combobox', { name: 'Read · Editors · Code' }))
  await user.click(screen.getByRole('option', { name: 'Own' }))
  await user.click(dialog.getByRole('button', { name: 'Close' }))
  const question = await screen.findByRole('alertdialog', { name: 'Save changes?' })
  expect(within(question).getByRole('button', { name: 'Yes' })).toBeEnabled()
  archived = true
  await act(async () => { await client.invalidateQueries() })
  await waitFor(() => expect(within(question).getByRole('button', { name: 'Yes' })).toBeDisabled())
  expect(question).toHaveAccessibleName('Save changes?')
  await user.keyboard('{Escape}')
  expect(await dialog.findByRole('alert')).toHaveTextContent('The data has changed')
  expect(dialog.getByRole('combobox', { name: 'Read · Editors · Code' })).toHaveTextContent('Own')
  expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await user.click(dialog.getByRole('button', { name: 'Refresh' }))
  await user.click(await screen.findByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(dialog.queryByRole('tab', { name: 'Access' })).toBeNull())
  expect(calls.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
})

it('includes the plural label, chosen menu icon, color and visibility in one save without a preview', async () => {
  const { calls, published } = mount((_, init) => init.method === 'GET' ? Response.json(metadata)
    : Response.json({ revision: candidate }))
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  await input('Plural name', 'Orders')
  const user = userEvent.setup()
  fireEvent.click(screen.getByRole('button', { name: 'Choose icon' }))
  const icons = await screen.findByPlaceholderText('Search icons')
  expect(icons).toHaveAttribute('role', 'combobox')
  fireEvent.change(icons, { target: { value: 'shopping-cart' } })
  fireEvent.keyDown(icons, { key: 'Enter' })
  fireEvent.click(screen.getByRole('button', { name: 'Choose color' }))
  fireEvent.click(await screen.findByRole('button', { name: 'rose' }))
  await user.click(screen.getByRole('switch', { name: 'Show in navigation' }))
  const relations = screen.getByRole('switch', { name: 'In relations' })
  expect(relations).toBeChecked()
  fireEvent.click(relations)
  const manual = screen.getByRole('switch', { name: 'In lists' })
  expect(manual).toBeChecked()
  await user.click(manual)
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull()
  await click('Save')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  expect(calls.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[path, 'GET'], [path, 'POST']])
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order.settings).toEqual({
    label: 'Order', pluralLabel: 'Orders', icon: 'shopping-cart', color: 'rose', showNavigation: false, allowCreateManual: false, allowCreateRelation: false,
    calendarEnabled: false, titleField: 'name',
  })
})

it('saves an authored expression with the requested storage mode', async () => {
  const fieldTypes = [{ key: 'expression', instanceOpen: true, properties: [
    { path: '/settings/expressionTemplate', editable: true }, { path: '/settings/materialized', editable: true },
  ] }]
  const { calls } = mount((url, init) => {
    if (url.endsWith('/expressions/functions')) return Response.json({ functions: [] })
    if (init.method === 'GET') return Response.json({ ...metadata, fieldTypes })
    return Response.json({ revision: candidate })
  })
  await input('Object key', 'Order')
  await input('Singular name', 'Order')
  await openFields()
  await click('Add field')
  await input('Field name', 'Price')
  await input('Field key', 'total')
  await input('Expression or template', '10.05 * 2')
  expect(screen.getByRole('button', { name: 'Expression mode' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('switch', { name: 'Store result' }))
  await click('Apply changes')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.fields.total).toEqual({
    type: 'expression', settings: { label: 'Price', materialized: true, expressionTemplate: { source: '10.05 * 2' } },
  })
})

it('offers a background option for a lookup index, excluding uniqueness changes, removals and new physical fields', () => {
  const before = { fields: { code: { type: 'short_text' } } }
  const next = { ...before, settings: { indexes: { fields: [{ field: 'code' }], groups: [] } } }
  expect(preparationAvailable(before, next)).toBe(true)
  expect(preparationAvailable(before, { ...next, fields: { code: {
    type: 'short_text', settings: { formula: { enabled: true, expression: '"Hi"' } },
  } } })).toBe(false)
  expect(preparationAvailable(next, before)).toBe(false)
  expect(preparationAvailable(before, { settings: { indexes: { fields: [{ field: 'code', unique: true }] } } })).toBe(false)
  expect(preparationAvailable(before, { ...next, fields: { ...before.fields, due: { type: 'date' } } })).toBe(false)
})

it.each([false, true])('waits for a stored calculation before accepting another field edit (retry: %s)', async retry => {
  const fieldTypes = [{ key: 'expression', instanceOpen: true, properties: [
    { path: '/settings/expressionTemplate', editable: true }, { path: '/settings/materialized', editable: true },
  ] }]
  let finish!: (response: Response) => void
  const deferred = new Promise<Response>(resolve => { finish = resolve })
  let writes = 0
  const { calls, published } = mount((url, init) => {
    if (url.endsWith('/expressions/functions')) return Response.json({ functions: [] })
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, fieldTypes, objects: [custom] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: { label: 'Orders' } } }, records: [],
    })
    return ++writes === 1 ? deferred : Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  const add = await screen.findByRole('button', { name: 'Add field' })
  fireEvent.click(add)
  await input('Field name', 'Price')
  await input('Field key', 'total')
  await input('Expression or template', '10.05 * 2')
  fireEvent.click(screen.getByRole('switch', { name: 'Store result' }))
  expect(screen.queryByRole('button', { name: 'Update all' })).toBeNull()
  await click('Apply changes')
  await autosaved(calls)
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body))).toEqual({ revision, objects: { Order: {
    settings: { label: 'Orders' }, fields: { total: {
      type: 'expression', settings: { label: 'Price', materialized: true, expressionTemplate: { source: '10.05 * 2' } },
    } },
  } } })
  await waitFor(() => expect(add).toBeDisabled())
  expect(add.closest('fieldset[aria-busy=true]')).toHaveAttribute('inert')
  expect(published).not.toHaveBeenCalled()
  expect(screen.queryByText('Changes saved')).toBeNull()
  if (retry) {
    finish(Response.json({ error: 'internal_error' }, { status: 500 }))
    const again = await screen.findByRole('button', { name: 'Retry' })
    expect(add).toBeEnabled()
    expect(published).not.toHaveBeenCalled()
    expect(screen.queryByText('Changes saved')).toBeNull()
    expect(writes).toBe(1)
    await userEvent.click(again)
  } else finish(Response.json({ revision: candidate }))
  await screen.findByText('Changes saved')
  expect(writes).toBe(retry ? 2 : 1)
  expect(calls.mock.calls.filter(([url, init]) => url === path && init.method === 'POST').at(-1)?.[1].body)
    .toEqual(submit?.[1].body)
  expect(published).toHaveBeenCalledWith('Order')
  expect(add).toBeEnabled()
  expect(calls.mock.calls.some(([url]) => url.includes('/jobs/'))).toBe(false)
})

it('keeps a failed background index visible instead of silently publishing it synchronously', async () => {
  const job = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', group: 'bulk', kind: 'schema_plan',
    state: 'queued', attempts: 0, processed: 0, createdAt: '2026-03-08T12:00:00Z' }
  const choices = ['code']
  const indexes = { path: '/settings/indexes', editable: true, declaration: { shape: { properties: {
    fields: { items: { properties: { field: { choices } } } },
    groups: { items: { properties: { fields: { items: { choices } } } } },
  } } } }
  const item = { ...custom, properties: [...custom.properties, indexes] }
  const { calls } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: authored }, records: [],
    })
    if (url === path) return Response.json(job, { status: 202, headers: { Location: '/api/web/jobs/' + job.id } })
    expect(url).toBe('/api/web/jobs/' + job.id)
    return Response.json({ ...job, state: 'failed', lastError: 'schema_plan_failed' })
  }, 'Order')
  fireEvent.click(await screen.findByRole('tab', { name: 'Indexes' }))
  fireEvent.click(screen.getByRole('switch', { name: 'Prepare in background' }))
  await userEvent.click(screen.getByRole('combobox', { name: 'Indexed field' }))
  await userEvent.click(await screen.findByRole('option', { name: /Code/ }))
  await click('Add index')
  const failure = await screen.findByRole('alert')
  expect(failure).toHaveTextContent('Background changes were not applied.')
  expect(failure).toHaveTextContent('schema_plan_failed')
  expect(screen.getByRole('tab', { name: 'Indexes' })).toBeVisible()
  await new Promise(resolve => setTimeout(resolve, 100))
  const writes = calls.mock.calls.filter(([url, request]) => url === path && request.method === 'POST')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(String(writes[0][1].body))).toHaveProperty('background', true)
})

it('requires a separate decision for an irreversible stored result retype and reuses the original revision', async () => {
  const detail = { object: 'Order', field: 'total', code: 'migration_required',
    path: '/fields/total/settings', params: { from: 'decimal', to: 'text', irreversible: true } }
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { fields: {
        total: { type: 'expression', settings: { materialized: true, expressionTemplate: { source: '{price}' } } },
      } } }, records: [],
    })
    if (!JSON.parse(String(init.body)).retypes) return Response.json({ error: 'invalid_metadata_change', issues: [detail] }, { status: 400 })
    return Response.json({ revision: candidate })
  }, 'Order')
  await input('Singular name', 'Orders 2')
  await autosaved(calls)
  const dialog = await screen.findByRole('alertdialog', { name: 'Change stored result type?' })
  expect(dialog).toHaveTextContent('Order.total · decimal → text')
  expect(calls).toHaveBeenCalledTimes(3)
  await clickMessage('Archive previous values and publish')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  expect(JSON.parse(String(calls.mock.calls[3][1].body))).toEqual({
    ...JSON.parse(String(calls.mock.calls[2][1].body)), retypes: [{ object: 'Order', field: 'total', ...detail.params }],
  })
})

it('edits limits, the private field switch, defaults and technical settings', async () => {
  const technicalKeys = inventory.filter(row => row.control === 'technical').flatMap(row => row.properties)
  expect([...technicalKeys].sort()).toEqual(['api', 'presentation', 'query'])
  expect(inventory.filter(row => row.control === 'default').flatMap(row => row.properties)).toEqual(['defaultValue'])
  const technical = { presentation: { inlineEditable: false }, api: { write: false }, query: { sort: false } }
  const field = { key: 'code', open: true, properties: [
    { path: '/type', editable: false, value: 'short_text' },
    { path: '/settings/label', editable: false, value: 'Code' },
    { path: '/settings/defaultValue', editable: true },
    { path: '/settings/maxLength', editable: true, declaration: { minimum: 1 } },
    { path: '/settings/protected', editable: true },
    ...technicalKeys.map(key => ({ path: '/settings/' + key, editable: true,
      declaration: { shape: { properties: key === 'api' ? { read: {}, write: {} } : key === 'query' ? { sort: {} } : { inlineEditable: {} } } } })),
  ] }
  const item = { ...custom, fields: [field] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item],
      fieldTypes: [{ key: 'short_text', instanceOpen: true,
        composition: { attributes: [{ suffix: '', storage: 'column', role: 'value', kind: 'text' }] } }],
    })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { ...authored, fields: {
        code: { ...authored.fields.code, settings: { ...authored.fields.code.settings, ...technical } },
      } } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  await input('Maximum length', '36')
  await input('Default value', 'Initial')
  await click('Try field')
  expect(screen.getByRole('textbox', { name: 'Code' })).toHaveValue('Initial')
  await input('Code', 'Local sample')
  expect(screen.getByRole('textbox', { name: 'Default value' })).toHaveValue('Initial')
  const user = userEvent.setup()
  for (const name of ['API writes', 'Inline editing', 'Sorting']) {
    const field = screen.getByRole('switch', { name })
    expect(field).not.toBeChecked()
    await user.click(field)
  }
  expect(screen.getByRole('switch', { name: 'API reads' })).toBeChecked()
  const protection = screen.getByRole('switch', { name: 'Private field' })
  expect(protection).not.toBeChecked()
  await user.click(protection)
  expect(protection).toBeChecked()
  await click('Apply changes')
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order.fields.code.settings).toEqual({
    ...authored.fields.code.settings, maxLength: 36, defaultValue: 'Initial', protected: true,
    presentation: { inlineEditable: true }, api: { write: true }, query: { sort: true },
  })
})

it('edits stored currency and collection defaults through the same administrative controls as a local preview', async () => {
  const fields = {
    amount: { type: 'currency', settings: { label: 'Price', defaultValue: { value: '59.30', currency: 'EUR' } } },
    recipients: { type: 'multi_email', settings: { label: 'Recipients', defaultValue: ['a@example.org', 'b@example.org'] } },
  }
  const item = { ...custom, fields: Object.entries(fields).map(([key, { type, settings }]) => ({
    key, open: true, properties: [
      { path: '/type', editable: false, value: type },
      { path: '/settings/label', editable: false, value: settings.label },
      { path: '/settings/defaultValue', editable: true },
    ],
  })) }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item], fieldTypes: [
      { key: 'currency', instanceOpen: true, composition: { attributes: [
        { suffix: 'Amount', storage: 'column', role: 'value', kind: 'decimal' },
        { suffix: 'Unit', storage: 'column', role: 'currency', kind: 'text' },
      ] } },
      { key: 'multi_email', instanceOpen: true, composition: { collection: true,
        attributes: [{ suffix: '', storage: 'column', role: 'value', kind: 'text' }] } },
    ] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: authored.settings, fields } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Price/ }))
  expect(screen.getByRole('combobox', { name: 'Currency' })).toHaveTextContent('€')
  expect(screen.getByRole('textbox', { name: 'Default value' })).toHaveValue('59.30')
  await input('Default value', '12,70')
  await click('Try field')
  expect(screen.getByRole('textbox', { name: 'Price' })).toHaveValue('12.70')
  await click('Apply changes')
  fireEvent.click(await screen.findByRole('row', { name: /Recipients/ }))
  const recipient = await screen.findByDisplayValue('b@example.org')
  expect(recipient.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  fireEvent.change(recipient, { target: { value: 'new@example.org' } })
  await click('Apply changes')
  const draft = (await latestObject(calls)).fields
  expect(draft.amount.settings.defaultValue).toEqual({ value: '12.70', currency: 'EUR' })
  expect(draft.recipients.settings.defaultValue).toEqual(['a@example.org', 'new@example.org'])
})

function optionEntry(name: 'Value' | 'Option key') {
  const inputs = screen.getAllByRole('textbox', { name }).filter(input => !input.closest('[data-record]'))
  expect(inputs).toHaveLength(1)
  return inputs[0]
}

it('edits the system priority list without changing its identity, default or hidden historical keys', async () => {
  const active = [
    { key: 'normal', label: 'Normal', color: 'neutral', icon: 'flag-filled' },
    { key: 'medium', label: 'Medium', color: 'amber', icon: 'flag-filled' },
    { key: 'high', label: 'High', color: 'red', icon: 'flag-filled' },
  ]
  const hidden = [{ key: 'low', label: 'Low', active: false }, { key: 'urgent', label: 'Urgent', active: false }]
  const list = { name: 'Task priority', key: 'taskPriority', names: { ru: 'Приоритет' },
    factoryObject: 'Task', factoryField: 'priority', options: [...active, ...hidden] }
  const { calls } = mount((url, init) => {
    if (url === tagsPath) return Response.json(emptyTags)
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom], optionCatalogs: { [first]: list } })
    return Response.json({ revision: candidate })
  }, 'catalogs', { admin: false, canManage: true })
  expect(await screen.findByRole('row', { name: /Tags.*All objects/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Object actions ·/ })).toBeNull()
  fireEvent.click(await screen.findByRole('row', { name: /^Priority.*Normal, Medium, High.*3 \/ 3/ }))
  expect(await screen.findByRole('dialog', { name: 'Priority' })).toBeVisible()
  expect(screen.getByDisplayValue('Priority')).toHaveAttribute('readonly')
  expect(screen.getByDisplayValue('taskPriority')).toHaveAttribute('readonly')
  expect(screen.queryByDisplayValue('low')).toBeNull()
  expect(screen.queryByDisplayValue('urgent')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Remove option · normal' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Remove option · high' })).toBeEnabled()
  fireEvent.change(screen.getByDisplayValue('Normal'), { target: { value: 'Standard' } })
  fireEvent.change(optionEntry('Value'), { target: { value: 'Critical' } })
  fireEvent.change(optionEntry('Option key'), { target: { value: 'critical' } })
  await click('Add option')
  fireEvent.change(optionEntry('Value'), { target: { value: 'Deferred' } })
  fireEvent.change(optionEntry('Option key'), { target: { value: 'low' } })
  await click('Add option')
  await click('Save list')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const writes = calls.mock.calls.filter(([, init]) => init.method !== 'GET')
  expect(writes).toHaveLength(1)
  expect(writes[0][0]).toBe(path + '/catalogs')
  expect(JSON.parse(String(writes[0][1].body))).toEqual({
    revision, id: first, name: list.name, key: list.key, names: list.names, options: [
      { ...active[0], labels: { en: 'Standard' } }, active[1], active[2],
      { key: 'critical', label: 'Critical', labels: { en: 'Critical' }, icon: 'flag-filled', active: true,
        color: 'neutral', order: 3, id: expect.any(String) },
      { key: 'low', label: 'Deferred', labels: { en: 'Deferred' }, icon: 'flag-filled', active: true, color: 'neutral', order: 4 },
      hidden[1],
    ],
  })
})

it('saves system tag choices in the catalog dialog, confirms removal and keeps descriptions', async () => {
  const first = { key: 'tag_first', label: 'First', active: true, color: '#808080', description: 'First in line' }
  const second = { key: 'tag_second', label: 'Second', active: true, color: '#64748b' }
  const thirdKey = 'fcde654b'
  const fourthKey = 'a4523f65'
  const { calls, published } = mount((url, init) => {
    if (url === path) return Response.json(metadata)
    if (init.method === 'GET') return Response.json({ version: 4, items: [first, second] })
    const body = JSON.parse(String(init.body))
    return Response.json({ version: body.version + 1,
      items: [body.items[0], { ...body.items[1], key: thirdKey }, { ...body.items[2], key: fourthKey }] })
  }, 'catalogs')
  fireEvent.click(await screen.findByRole('row', { name: /Tags.*First, Second.*All objects/ }))
  expect(await screen.findByRole('dialog', { name: 'Tags' })).toBeVisible()
  expect(screen.queryByRole('textbox', { name: 'Option key' })).toBeNull()
  expect(screen.queryByDisplayValue(first.key)).toBeNull()
  const original = screen.getByDisplayValue('First')
  fireEvent.change(original, { target: { value: ' second ' } })
  expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled()
  fireEvent.change(original, { target: { value: ' Priority ' } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Choose color' })[0])
  fireEvent.click(await screen.findByRole('button', { name: 'rose' }))
  await click('Remove option · Second')
  expect(await screen.findByRole('alertdialog', { name: /Remove .*Second/ })).toHaveTextContent('All objects')
  await clickMessage('Remove')
  const entry = optionEntry('Value')
  const add = screen.getByRole('button', { name: 'Add option' })
  expect(add).toBeDisabled()
  for (const value of [' priority ', 'a'.repeat(129)]) {
    fireEvent.change(entry, { target: { value } })
    expect(add).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled()
  }
  fireEvent.change(entry, { target: { value: 'Третий' } })
  expect(add).toBeEnabled()
  fireEvent.click(add)
  expect(optionEntry('Value')).toHaveValue('')
  expect(optionEntry('Value')).toHaveFocus()
  fireEvent.change(optionEntry('Value'), { target: { value: 'Fourth draft' } })
  fireEvent.keyDown(optionEntry('Value'), { key: 'Enter' })
  fireEvent.change(screen.getByDisplayValue('Fourth draft'), { target: { value: 'Fourth' } })
  await click('Save list')
  fireEvent.click(await screen.findByRole('row', { name: /Tags.*Priority, Третий, Fourth/ }))
  expect(await screen.findByDisplayValue('Третий')).toBeVisible()
  expect(screen.queryByDisplayValue(thirdKey)).toBeNull()
  const updates = calls.mock.calls.filter(([, init]) => init.method !== 'GET')
  expect(updates).toHaveLength(1)
  const [url, put] = updates[0]
  expect(url).toBe(tagsPath)
  expect(put.headers).toMatchObject({ 'X-CSRF-Token': 'session' })
  expect(JSON.parse(String(put.body))).toEqual({ version: 4, items: [
    { ...first, label: 'Priority', labels: { en: 'Priority' }, color: 'rose' },
    { key: '', label: 'Третий', labels: { en: 'Третий' }, active: true, color: 'neutral' },
    { key: '', label: 'Fourth', labels: { en: 'Fourth' }, active: true, color: 'neutral' },
  ] })
  fireEvent.change(screen.getByDisplayValue('Fourth'), { target: { value: 'Fourth updated' } })
  await click('Save list')
  expect(await screen.findByRole('row', { name: /Tags.*Fourth updated/ })).toBeVisible()
  const puts = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(puts).toHaveLength(2)
  expect(JSON.parse(String(puts[1][1].body))).toMatchObject({ version: 5, items: [
    { key: first.key }, { key: thirdKey }, { key: fourthKey, label: 'Fourth updated', labels: { en: 'Fourth updated' } },
  ] })
  expect(published).not.toHaveBeenCalled()
})

it('keeps unsaved system tags after a version conflict and discards them only on confirmation', async () => {
  const { calls } = mount((url, init) => {
    if (url === path) return Response.json(metadata)
    if (init.method === 'GET') return Response.json(emptyTags)
    return Response.json({ error: 'conflict' }, { status: 409 })
  }, 'catalogs')
  fireEvent.click(await screen.findByRole('row', { name: /Tags.*0 \/ 0/ }))
  await input('Value', 'First tag')
  await userEvent.keyboard('{Escape}')
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(optionEntry('Value')).toHaveValue('First tag')
  fireEvent.keyDown(optionEntry('Value'), { key: 'Enter' })
  expect(optionEntry('Value')).toHaveValue('')
  await click('Save list')
  expect(await screen.findByRole('alert')).toHaveTextContent('The data has changed')
  expect(screen.getByDisplayValue('First tag')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled()
  await click('Cancel')
  fireEvent.click(await screen.findByRole('button', { name: 'Yes' }))
  expect(await screen.findByRole('row', { name: /Tags.*0 \/ 0/ })).toBeVisible()
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
})

it('shows system tags read-only to a delegated catalog manager', async () => {
  const tag = { key: 'a4d278e5', label: 'Priority', labels: { ru: 'Приоритет' }, active: true, color: '#64748b' }
  const { calls } = mount(url => Response.json(url === path + '/catalogs' ? metadata : { version: 1, items: [tag] }),
    'catalogs', { admin: false, canManage: true })
  fireEvent.click(await screen.findByRole('row', { name: /Tags.*Priority/ }))
  expect(await screen.findByDisplayValue('Priority')).toHaveAttribute('readonly')
  expect(screen.queryByDisplayValue(tag.key)).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'Option key' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save list' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add option' })).toBeNull()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path + '/catalogs', tagsPath])
})

it('opens a shared catalog by a visible field and preserves published identities when editing options', async () => {
  const id = 'cfc047b3-2284-47de-be2a-86757f959940'
  const started = { key: 'started', label: 'Started', id: revision.slice(0, 16), order: 0, color: '#808080', icon: 'sun' }
  const optionCatalogs = { [id]: { name: 'Statuses', names: { ru: 'Состояния' }, options: [started, 'done'] } }
  const properties = [{ path: '/settings/optionSource', editable: false, value: { kind: 'catalog', catalogId: id } }]
  const consumer = { ...entry, key: 'Shipment', fields: [{ key: 'state', open: true, properties }, { key: 'secret', open: false, properties }] }
  const { calls, published } = mount((url, init) => {
    if (url === tagsPath) return Response.json(emptyTags)
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [consumer], optionCatalogs })
    return Response.json({ revision: candidate })
  }, 'catalogs', { admin: false, canManage: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Search' }))
  await screen.findByRole('row', { name: /All objects/ })
  const search = screen.getByRole('textbox', { name: 'Search' })
  fireEvent.change(search, { target: { value: 'состояния' } })
  expect(screen.getByRole('row', { name: /Started/ })).toBeVisible()
  expect(screen.queryByRole('row', { name: /All objects/ })).toBeNull()
  fireEvent.change(search, { target: { value: 'shipment.secret' } })
  expect(screen.queryByRole('row', { name: /Started/ })).toBeNull()
  fireEvent.change(search, { target: { value: 'Shipment.state' } })
  const usage = await screen.findByText('1', { selector: 'span[tabindex="0"]' })
  await userEvent.hover(usage)
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Shipment\.state$/)
  await userEvent.unhover(usage)
  fireEvent.change(search, { target: { value: 'done' } })
  fireEvent.click(await screen.findByRole('row', { name: /Started.*2 \/ 2/ }))
  await input('List name', 'Order statuses')
  const label = await screen.findByDisplayValue('Started')
  const locked = screen.getByDisplayValue('started')
  expect(locked).toHaveAttribute('readonly')
  const pointer = userEvent.setup()
  await pointer.pointer({ target: label, keys: '[MouseLeft>]' })
  expect(document.documentElement).not.toHaveAttribute('data-pointer-grabbing')
  await pointer.pointer('[/MouseLeft]')
  await pointer.pointer({ target: locked.closest('[data-option-key]')!, keys: '[MouseLeft>]' })
  expect(document.documentElement).toHaveAttribute('data-pointer-grabbing')
  await pointer.pointer('[/MouseLeft]')
  expect(document.documentElement).not.toHaveAttribute('data-pointer-grabbing')
  fireEvent.change(label, { target: { value: 'In progress' } })
  const key = optionEntry('Option key')
  const add = screen.getByRole('button', { name: 'Add option' })
  expect(key).not.toHaveAttribute('readonly')
  fireEvent.change(optionEntry('Value'), { target: { value: 'Review' } })
  expect(add).toBeDisabled()
  for (const value of ['Bad key', 'done']) {
    fireEvent.change(key, { target: { value } })
    expect(add).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled()
  }
  fireEvent.change(key, { target: { value: 'review' } })
  expect(add).toBeEnabled()
  fireEvent.keyDown(key, { key: 'Enter' })
  expect(screen.getByDisplayValue('review')).toHaveAttribute('readonly')
  expect(optionEntry('Option key')).toHaveValue('')
  expect(optionEntry('Value')).toHaveValue('')
  await click('Remove option · review')
  await click('Save list')
  await screen.findByRole('button', { name: 'Create list' })
  const updates = calls.mock.calls.filter(([, init]) => init.method !== 'GET')
  expect(updates).toHaveLength(1)
  expect(updates[0][0]).toBe(path + '/catalogs')
  expect(updates[0][1].method).toBe('PUT')
  expect(updates[0][1].headers).toMatchObject({ 'X-CSRF-Token': 'session' })
  expect(JSON.parse(String(updates[0][1].body))).toEqual({
    revision, id, name: 'Order statuses', options: [{ ...started, labels: { en: 'In progress' } }, 'done'],
  })
  expect(published).not.toHaveBeenCalled()
})

it('creates an independent empty list and returns to the directory even with no objects', async () => {
  const optionCatalogs: Record<string, { name: string; options: string[] }> = { [first]: { name: 'Existing', options: ['done'] } }
  const { calls, published } = mount((url, init) => {
    if (url === tagsPath) return Response.json(emptyTags)
    if (init.method === 'GET') return Response.json({ ...metadata, optionCatalogs })
    const { id, name, options } = JSON.parse(String(init.body))
    optionCatalogs[id] = { name, options }
    return Response.json({ revision: candidate })
  }, 'catalogs', { admin: false, canManage: true })
  await screen.findByRole('row', { name: /Existing/ })
  expect(screen.queryByRole('button', { name: 'Object manager' })).toBeNull()
  expect(screen.getByRole('combobox')).toHaveAccessibleName('Records per page')
  await click('Create list')
  for (const value of ['   ', 'a'.repeat(129)]) {
    await input('List name', value)
    expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled()
  }
  await input('List name', '  New list  ')
  await input('List key', 'orderStatus')
  await click('Save list')
  await screen.findByRole('row', { name: /New list.*0 \/ 0/ })
  expect(screen.getByRole('row', { name: /Existing/ })).toBeVisible()
  const put = calls.mock.calls.find(([url, init]) => url === path + '/catalogs' && init.method === 'PUT')![1]
  const body = JSON.parse(String(put.body))
  expect(body).toEqual({ revision, id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/), name: 'New list', key: 'orderStatus', options: [] })
  expect(body.id).not.toBe(first)
  expect(published).not.toHaveBeenCalled()
})

it('preserves the list draft on a concurrent update until the user confirms discarding it', async () => {
  const { calls } = mount((url, init) => {
    if (url === tagsPath) return Response.json(emptyTags)
    if (init.method === 'GET') return Response.json(metadata)
    return Response.json({ error: 'conflict' }, { status: 409 })
  }, 'catalogs')
  await click('Create list')
  await input('List name', 'Priority')
  await input('List key', 'priority')
  await click('Save list')
  expect(await screen.findByRole('alert')).toHaveTextContent('The data has changed')
  expect(screen.getByDisplayValue('Priority')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled()
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Dismiss message' }))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByDisplayValue('Priority')).toBeVisible()
  await click('Close')
  fireEvent.click(await screen.findByRole('button', { name: 'Yes' }))
  expect(await screen.findByRole('button', { name: 'Create list' })).toBeEnabled()
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
})

it('opens a single import picker from the transfer route without requiring the catalog to read a ZIP', async () => {
  const { calls } = mount(() => Response.json({ error: 'metadata_unavailable' }, { status: 503 }), 'transfer')
  expect(await screen.findByLabelText('Configuration file')).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Download JSON' })).toBeNull()
  expect(calls).not.toHaveBeenCalled()
})

it('offers a JSON export for selected definitions without requiring records', async () => {
  const { calls } = mount(() => Response.json({ ...metadata, objects: [custom] }), 'export')
  const definitions = await screen.findByRole('combobox', { name: 'Object definitions' })
  const download = screen.getByRole('button', { name: 'Download JSON' })
  expect(download).toBeDisabled()
  expect(screen.queryByLabelText('Configuration file')).toBeNull()
  await userEvent.click(definitions)
  await userEvent.click(await screen.findByRole('option', { name: /Order/ }))
  await userEvent.keyboard('{Escape}')
  expect(download).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('changes a validation message without losing the condition or another field rule', async () => {
  const predicate = [{ field: 'name', op: 'is_null' }]
  const rules = { visible: [{ field: 'name', op: 'isNull' }], validation: { invalidWhen: predicate, message: 'Enter a name' } }
  const code = { ...codeField, properties: [...codeField.properties, {
    path: '/settings/rules', editable: true, declaration: { shape: { properties: { visible: {}, validation: {} } } },
  }] }
  const object = { ...custom, fields: [code] }
  const { calls } = mount(url => {
    if (url === path) return Response.json({ ...metadata, objects: [object] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { fields: {
        code: { type: 'short_text', settings: { ...authored.fields.code.settings, rules } },
      } } }, records: [],
    })
    if (url.endsWith('/schema')) return Response.json({ object: 'Order', revision, maxHops: 2, fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'Customer' },
        attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true, operators: ['isNull'] }] },
    } })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  await click('Conditions and validation')
  expect(await screen.findByText('Customer · Empty')).toBeVisible()
  expect(screen.getByText('Saved condition (read-only)')).toBeVisible()
  expect(screen.getByRole('dialog')).not.toHaveTextContent('"op"')
  await input('Validation message', 'Set a name before continuing')
  await click('Apply changes')
  await autosaved(calls)
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.fields.code.settings.rules).toEqual({
    ...rules, validation: { ...rules.validation, message: 'Set a name before continuing' },
  })
})

it('finds field translations by key or caption and cancels after switching sections', async () => {
  const translations = { en: { fields: { code: 'Reference' } } }
  const item = { ...custom, properties: [...custom.properties, { path: '/settings/translations', editable: true, value: translations }] }
  const { calls } = mount(() => Response.json({ ...metadata, objects: [item] }), 'localization')
  await input('Search', 'REFERENCE')
  fireEvent.click(screen.getByRole('button', { name: 'Order.fields.code · Reference' }))
  expect(screen.getByRole('textbox', { name: 'code' })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: 'Restore default · code' }))
  expect(screen.getByRole('textbox', { name: 'code' })).toHaveValue('Code')
  fireEvent.click(screen.getByRole('tab', { name: 'Interface' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await input('Search', 'Order.fields.code')
  expect(screen.getByRole('button', { name: 'Order.fields.code · Reference' })).toBeVisible()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path])
})

it('publishes a locale-specific object and field caption without replacing the other language', async () => {
  const field = { ...custom.fields[1], properties: [
    { path: '/type', editable: false, value: 'short_text' }, { path: '/settings/label', editable: true, value: 'Code' },
  ] }
  const translations = { ru: { label: 'Заказ', fields: { code: 'Код' } } }
  const object = { ...custom, fields: [field], properties: [...custom.properties, { path: '/settings/pluralLabel', editable: true }, {
    path: '/settings/translations', editable: true, value: translations,
  }] }
  const { calls } = mount((_, init) => Response.json(init.method === 'GET'
    ? { ...metadata, objects: [object] } : { revision: candidate }), 'localization')
  await input('label', 'Order')
  await input('pluralLabel', 'Customer orders')
  await input('code', 'Order code')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('Changes saved')
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order).toEqual({
    ...translations, en: { label: 'Order', pluralLabel: 'Customer orders', fields: { code: 'Order code' } },
  })
})

it('projects translated labels for the current locale without changing the query cache', () => {
  const source = catalog.parse({ revision, items: [{ object: 'Order', navigation: true, actions: [], label: 'Order',
    translations: { ru: { label: 'Заказ', pluralLabel: 'Заказы' } } }] })
  const schema = recordSchema.parse({ object: 'Order', revision, maxHops: 2, fields: {
    code: { type: 'short_text', create: true, update: true, multiple: false, attributes: [],
      settings: { label: 'Code', translations: { ru: 'Код' } } },
  } })
  expect(translateCatalog(source, 'ru').items[0]).toMatchObject({ label: 'Заказ', pluralLabel: 'Заказы' })
  expect(translateSchema(schema, 'ru').fields.code.settings?.label).toBe('Код')
  expect(translateCatalog(source, 'en').items[0].label).toBe('Order')
  expect(translateSchema(schema, 'en').fields.code.settings?.label).toBe('Code')
})

it('opens archived fields from their owner without a separate revision screen', async () => {
  const item = { ...custom, fields: [{ key: 'code', open: true, properties: [{ ...archiveFlag, value: true }] }] }
  const { calls } = mount(url => url === path ? Response.json({ ...metadata, objects: [item] }) : Response.json({
    format: 'mpcrm.configuration', version: 1, objects: { Order: authored }, records: [],
  }))
  fireEvent.click(await screen.findByRole('row', { name: /Orders/ }))
  await openFields()
  fireEvent.click(await screen.findByRole('switch', { name: 'Show archived fields' }))
  await screen.findByRole('row', { name: /code/ })
  expect(screen.queryByText(revision)).toBeNull()
  expect(calls.mock.calls.filter(([url, init]) => url === path && init.method === 'GET')).toHaveLength(1)
  expect(calls.mock.calls.some(([url, init]) => url === path && init.method === 'POST')).toBe(false)
})

it('preserves long decimal bounds while editing another field and stops before rounding opaque numbers', async () => {
  const pkg = '{"format":"mpcrm.configuration","version":1,"objects":{"Order":{"fields":{"amount":{"type":"decimal","settings":{"min":10000000000000000001.25,"max":10000000000000000001.26}}}}},"records":[]}'
  vi.stubGlobal('fetch', vi.fn(async () => new Response(pkg)))
  const signal = new AbortController().signal
  const doc = await sourceFor('Order', 'session', signal)
  expect(doc.fields?.amount.settings).toEqual({ min: '10000000000000000001.25', max: '10000000000000000001.26' })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(pkg.replace('"min"', '"extension"'))))
  await expect(sourceFor('Order', 'session', signal)).rejects.toBeInstanceOf(ImpreciseSource)
})

it('keeps unsaved object edits while switching its tabs and confirms before leaving the draft', async () => {
  const { calls } = manage()
  await input('Singular name', '')
  await input('Object description', 'Draft')
  fireEvent.click(await screen.findByRole('tab', { name: 'Relations' }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }))
  expect(await screen.findByRole('textbox', { name: 'Object description' })).toHaveValue('Draft')
  fireEvent.click(await screen.findByRole('tab', { name: 'Access' }))
  await clickMessage('No')
  expect(await screen.findByRole('textbox', { name: 'Object description' })).toHaveValue('Draft')
  expect(calls.mock.calls.some(([url]) => url.includes('/acl/'))).toBe(false)
  await click('Object manager')
  await clickMessage('Yes')
  await screen.findByRole('row', { name: /Orders/ })
  expect(calls.mock.calls.some(([url, init]) => url === path && init.method === 'POST')).toBe(false)
})

it('offers only collection paths to rollups and narrows aggregates to the projected value kind', () => {
  const prop = (type: string) => ({ path: '/type', editable: false, value: type })
  const link = (key: string, type: string, target: string) => ({
    key, open: true, properties: [prop(type), { path: '/relation', editable: false, value: { targets: [target] } }],
  })
  const scalar = (key: string, kind: string) => ({ key, open: true, properties: [prop(kind)],
    attributes: [{ key, role: 'value', kind, storage: 'column', open: true }] })
  const orders = { ...entry, fields: [scalar('name', 'text'), link('lines', 'relation_many', 'Line'),
    link('parent', 'parent_many', 'Line'), { ...scalar('tags', 'text'), properties: [prop('multi_enum')] }] }
  const lines = { ...entry, key: 'Line', fields: [scalar('price', 'decimal'), scalar('day', 'date'),
    scalar('note', 'text'), link('order', 'relation', 'Order'), link('children', 'relation_many', 'Line')] }
  const metadata = { type: 'rollup', object: 'Order', objects: [orders, lines], local: ['name'],
    field: { key: 'total', open: true }, fieldTypes: [], drafts: [] }
  expect(calculationPaths(metadata, '').paths).toEqual(['lines', 'tags'])
  const targets = calculationPaths(metadata, 'lines')
  expect(targets.member).toEqual({ object: 'Line', maxHops: 1 })
  expect(calculationPaths(metadata, 'lines.order.name').member).toEqual({ object: 'Line', maxHops: 1 })
  expect(calculationPaths(metadata, 'tags').member).toBeUndefined()
  expect(calculationPaths({ ...metadata, object: 'Line' }, 'order.lines.price').member).toEqual({ object: 'Line', maxHops: 0 })
  const deep = { ...metadata, maxHops: 3, object: 'Line' }
  expect(calculationPaths(deep, 'order.lines.price').member).toEqual({ object: 'Line', maxHops: 1 })
  expect(calculationPaths(deep, 'order.lines.order').paths).toEqual(['order.lines.order.name'])
  const formula = calculationPaths({ ...deep, type: 'expression' }, 'order.lines.0.order.name')
  expect(formula.kinds.has('order.lines.0.order.name')).toBe(true)
  expect(formula.kinds.has('order.lines.0.order.lines.price')).toBe(false)
  expect(calculationPaths({ ...metadata, maxHops: 0 }, '').paths).toEqual(['tags'])
  expect(targets.paths).toEqual(['lines.price', 'lines.day', 'lines.note'])
  expect(targets.through).toEqual(['lines', 'lines.order'])
  expect([...targets.branches]).toEqual([
    ['lines', ['lines', 'lines.price', 'lines.day', 'lines.note']],
    ['lines.order', ['lines.order.name']], ['$here', ['tags']],
  ])
  const linked = calculationPaths({ ...metadata, object: 'Line' }, '')
  expect(linked.branches.has('order')).toBe(true) // Order has a local tags collection.
  expect(linked.branches.get('order')).toEqual(['order.tags'])
  expect(linked.branches.get('order.lines')).toContain('order.lines.price')
  expect(calculationPaths(metadata, 'lines.order').paths).toEqual(['lines.order.name'])
  expect(aggregateChoices(targets.kinds.get('lines.day'))).toEqual(['min', 'max', 'count', 'count_distinct'])
  expect(aggregateChoices(targets.kinds.get('lines.note'))).toEqual(['count', 'count_distinct'])
  expect(aggregateChoices(targets.kinds.get('lines.price'))).toContain('sum')
  expect(calculationPaths({ ...metadata, type: 'lookup' }, '').through).toEqual([])
  const expression = calculationPaths({ ...metadata, type: 'expression' }, '')
  expect(expression.fields).toMatchObject([
    { key: 'name' }, { key: 'lines' }, { kind: 'group', label: 'lines', items: [
      { key: 'lines.price' }, { key: 'lines.day' }, { key: 'lines.note' },
      { kind: 'group', label: 'order', items: [{ key: 'lines.order.name' }] },
      { kind: 'group', key: 'lines.0.', items: [
        { key: 'lines.0.price' }, { key: 'lines.0.day' }, { key: 'lines.0.note' },
        { kind: 'group', items: [{ key: 'lines.0.order.name' }] },
      ] },
    ] }, { key: 'tags' },
  ])
})

it('opens cyclic formula paths incrementally and restores the selected input', () => {
  const parent = { key: 'parent', open: true, properties: [
    { path: '/type', editable: false, value: 'relation' },
    { path: '/relation', editable: true, value: { targets: ['Order'] } },
  ] }
  const data = { type: 'expression', maxHops: 10, object: 'Order', objects: [{ ...entry, fields: [parent] }],
    local: ['name'], field: { key: 'result', open: true }, fieldTypes: [] }
  const path = 'parent.parent.parent.parent.name'
  expect(calculationPaths(data, '').kinds.has(path)).toBe(false)
  const reopened = calculationPaths(data, path)
  expect(reopened.kinds.has(path)).toBe(true)
  expect(reopened.kinds.has('parent.' + path)).toBe(false)
})

it('offers only published calculation inputs through a relation to a closed object', () => {
  const artist = { ...entry, key: 'Artist', fields: [{ key: 'assignee', open: true, properties: [
    { path: '/type', editable: false, value: 'relation' },
    { path: '/relation', editable: true, value: { targets: ['User'] } },
  ] }] }
  const user = { ...entry, key: 'User', open: false, fields: [
    { key: 'name', open: false, calculationKind: 'text' },
    { key: 'userType', open: false },
  ] }
  const metadata = { type: 'lookup', object: 'Artist', objects: [artist, user], local: [],
    field: { key: 'responsibleName', open: true }, fieldTypes: [] }
  const lookup = calculationPaths(metadata, 'assignee.name')
  expect(lookup.branches.get('assignee')).toEqual(['assignee.name'])
  expect(lookup.kinds.get('assignee.name')).toBe('text')
  expect(calculationPaths({ ...metadata, type: 'rollup' }, '').branches.size).toBe(0)
  expect(calculationPaths({ ...metadata, type: 'expression' }, '').fields).toMatchObject([
    { kind: 'group', key: 'assignee.', items: [{ key: 'assignee.name' }] },
  ])
})

it('reopens a lookup by caption and keeps the selected capture mode while changing the field', async () => {
  const calculation = { path: 'company.external', mode: 'copy_once' }
  const lookup = { type: 'lookup', settings: { label: 'Company code', calculation, materialized: true } }
  const relation = { targets: ['Company'] }
  const company = { key: 'company', open: true, properties: [
    { path: '/type', editable: false, value: 'relation' },
    { path: '/settings/label', editable: true, value: 'Customer' },
    { path: '/relation', editable: true, value: relation },
  ] }
  const result = { key: 'code', open: true, properties: [
    { path: '/type', editable: false, value: lookup.type },
    { path: '/settings/label', editable: true, value: lookup.settings.label },
    { path: '/settings/calculation', editable: true },
  ] }
  const text = (key: string, value: string) => ({ key, open: true, properties: [
    { path: '/type', editable: false, value: 'short_text' }, { path: '/settings/label', editable: true, value },
  ], attributes: [{ key, role: 'value', kind: 'text', storage: 'column', open: true }] })
  const { calls } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, objects: [
      { ...custom, fields: [result, company] },
      { ...entry, key: 'Company', fields: [text('external', 'External code'), text('office', 'Branch code')] },
    ] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: {
        fields: { code: lookup, company: { type: 'relation' } }, relations: { company: relation },
      } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Company code/ }))
  expect(screen.getByRole('combobox', { name: 'Target relation' })).toHaveTextContent('Customer')
  expect(screen.getByRole('combobox', { name: 'Object field' })).toHaveTextContent('External code')
  expect(screen.getByRole('combobox', { name: 'Lookup mode' })).toHaveTextContent('Copy once')
  expect(screen.queryByRole('combobox', { name: 'Aggregation' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Filter records for aggregation' })).toBeNull()
  await selectRelation('Object field', 'Branch code')
  await click('Apply changes')
  await waitFor(() => expect(calls.mock.calls.some(([url, init]) => url === path && init.method === 'POST')).toBe(true))
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.fields.code.settings.calculation)
    .toEqual({ path: 'company.office', mode: 'copy_once' })
})

it('edits the rollup member condition with the target schema and keeps it with the aggregation', async () => {
  const total = { key: 'total', open: true, properties: [
    { path: '/type', editable: false, value: 'rollup' },
    { path: '/settings/label', editable: true, value: 'Line count' },
    { path: '/settings/calculation', editable: true, declaration: { shape: { properties: {
      path: {}, aggregate: {}, filter: { kind: 'document' },
    } } } },
  ] }
  const lines = { key: 'lines', open: true, properties: [
    { path: '/type', editable: false, value: 'relation_many' },
    { path: '/settings/label', editable: true, value: 'Order lines' },
    { path: '/relation', editable: true, value: { targets: ['Line'] } },
  ] }
  const calculation = { path: 'lines', aggregate: 'count' }
  const price = { key: 'price', open: true, properties: [
    { path: '/type', editable: false, value: 'currency' },
    { path: '/settings/label', editable: true, value: 'Unit price' },
  ], attributes: [
    { key: 'priceValue', role: 'value', kind: 'decimal', storage: 'column', open: true },
    { key: 'priceCurrency', role: 'currency', kind: 'text', storage: 'column', open: true },
  ] }
  const { calls } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata,
      objects: [{ ...custom, fields: [total, lines] }, { ...entry, key: 'Line', fields: [price] }] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: {
        fields: { total: { type: 'rollup', settings: { label: 'Line count', calculation } }, lines: { type: 'relation_many' } },
        relations: { lines: { targets: ['Line'] } },
      } }, records: [],
    })
    if (url.endsWith('records/Line/schema')) return Response.json({ object: 'Line', revision, maxHops: 2, fields: {
      paid: { type: 'date', create: true, update: true, multiple: false, settings: { label: 'Payment date' },
        attributes: [{ key: 'paid', role: 'value', kind: 'date', sortable: true, operators: ['isNull'] }] },
    } })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Line count/ }))
  expect(screen.queryByRole('textbox', { name: 'Calculation path' })).toBeNull()
  expect(screen.getByRole('combobox', { name: 'Target relation' })).toHaveTextContent('Order lines')
  expect(screen.getByRole('combobox', { name: 'Object field' })).toHaveTextContent(/^$/)
  await selectRelation('Object field', 'Unit price')
  await selectRelation('Aggregation', 'Sum')
  await selectRelation('Object field', 'Unit price · Currency')
  expect(screen.getByRole('combobox', { name: 'Aggregation' })).toHaveTextContent('Count')
  await selectRelation('Object field', 'Unit price')
  await selectRelation('Aggregation', 'Sum')
  const name = 'Filter records for aggregation'
  await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled())
  await click(name)
  await click('Apply')
  expect(await screen.findByText('Payment date · Empty')).toBeVisible()
  await click(name)
  await click('Clear')
  expect(screen.queryByText('Payment date · Empty')).toBeNull()
  await click(name)
  await click('Apply')
  await click('Apply changes')
  await waitFor(() => expect(calls.mock.calls.some(([url, init]) => url === path && init.method === 'POST')).toBe(true))
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.fields.total.settings.calculation)
    .toEqual({ path: 'lines.priceValue', aggregate: 'sum', filter: { field: 'paid', op: 'isNull' } })
})

it('allows a new rollup to use a not-yet-published collection in the same object draft', () => {
  const initial = { type: 'rollup', object: 'Order', objects: [], local: ['name'],
    field: { key: 'total', open: true }, fieldTypes: [],
    drafts: [{ ...newField(), type: 'relation_many', key: 'lines', target: 'Line' },
      { ...newField(), type: 'checklist', key: 'preparation' }] }
  expect(calculationPaths(initial, '').paths).toEqual(['lines'])
  expect(calculationPaths(initial, 'lines').member).toEqual({ object: 'Line', maxHops: 1 })
  expect(calculationPaths({ ...initial, type: 'expression' }, '').paths).not.toContain('preparation')
})

it('shows only manager values to a metadata reader and never requests the administrative source or ACL', async () => {
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/indexes', editable: true, value: { fields: [{ field: 'code', unique: true }] } },
    { path: '/settings/translations', editable: true, value: { ru: { label: 'Заказ' } } },
  ] }
  const { calls } = mount(() => Response.json({ ...metadata, objects: [item] }), undefined, { admin: false, canManage: false })
  fireEvent.click(await screen.findByRole('row', { name: /Orders/ }))
  expect(screen.queryByRole('tab', { name: 'Access' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'Field name' })).toBeNull()
  await click('Back')
  fireEvent.click(await screen.findByRole('tab', { name: 'Indexes' }))
  expect(await screen.findByText('code')).toBeInTheDocument()
  expect(screen.queryByRole('tab', { name: 'Localization' })).toBeNull()
  await click('Object manager')
  expect(screen.queryByRole('button', { name: 'New object' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Transfer configuration' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('shows translations in the separate localization directory without administrative requests', async () => {
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/translations', editable: true, value: { ru: { label: 'Заказ' } } },
  ] }
  const { calls } = mount(() => Response.json({ ...metadata, objects: [item] }), 'localization', { admin: false, canManage: false })
  expect(await screen.findByRole('textbox', { name: 'label' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path + '/localization'])
})
it('edits translations without requesting source or submitting object definitions', async () => {
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/translations', editable: true, value: { ru: { label: 'Заказ' } } },
  ] }
  const { calls, published } = mount((_, init) => Response.json(init.method === 'GET'
    ? { ...metadata, objects: [item] } : { revision: candidate }), 'localization', { admin: false, canManage: true })
  await input('label', 'Purchase')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(published).toHaveBeenCalled(), { timeout: 2500 })
  expect(calls.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    [path + '/localization', 'GET'], [path + '/localization', 'PUT'], [path + '/localization', 'GET'],
  ])
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    revision, locale: 'en', messages: {}, objects: { Order: { ru: { label: 'Заказ' }, en: { label: 'Purchase' } } },
  })
})
it('opens a list read-only without any object definition or update grant', async () => {
  const optionCatalogs = { [first]: { name: 'Statuses', options: [{ key: 'todo', label: 'In progress', color: '#808080' }] } }
  const { calls } = mount(url => Response.json(url === tagsPath ? emptyTags : { ...metadata, optionCatalogs }),
    'catalogs', { admin: false, canManage: false })
  fireEvent.click(await screen.findByRole('row', { name: /Statuses.*In progress/ }))
  expect(await screen.findByDisplayValue('In progress')).toHaveAttribute('readonly')
  expect(screen.getByDisplayValue('todo')).toHaveAttribute('readonly')
  expect(screen.queryByRole('button', { name: 'Save list' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add option' })).toBeNull()
  await click('Close')
  expect(screen.queryByRole('button', { name: 'Create list' })).toBeNull()
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('shows published pipeline transitions using the shared catalog without requesting editor-only data for a delegate', async () => {
  const id = 'cfc047b3-2284-47de-be2a-86757f959940'
  const pipeline = { field: 'stage', stages: [{ key: 'todo', kind: 'start' }, { key: 'done', kind: 'success' }],
    transitions: [{ from: 'todo', to: 'done', required: ['code'] }] }
  const optionCatalogs = { [id]: { name: 'Stages', options: [{ key: 'todo', label: 'In progress' }, { key: 'done', label: 'Completed' }] } }
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/pipeline', editable: true, value: pipeline },
  ], fields: [...custom.fields, { key: 'stage', open: true, properties: [
    { path: '/settings/optionSource', editable: true, value: { kind: 'catalog', catalogId: id } },
  ] }] }
  const { calls } = mount(() => Response.json({ ...metadata, objects: [item], optionCatalogs }),
    'Order', { admin: false, canManage: true })
  const tab = await screen.findByRole('tab', { name: 'Pipelines' })
  expect(screen.queryByRole('tab', { name: 'Shared lists' })).toBeNull()
  fireEvent.click(tab)
  expect(screen.queryByRole('button', { name: 'Add pipeline' })).toBeNull()
  expect(screen.queryByRole('button', { name: /Pipeline actions ·/ })).toBeNull()
  fireEvent.click(await screen.findByRole('row', { name: /Main pipeline.*main/ }))
  expect(await screen.findByRole('row', { name: /In progress.*Completed.*code/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path])
})

it.each(['new', 'transfer', 'export', 'transfer-history'])('rejects direct read-only entry to %s even with an empty catalog', async object => {
  const { calls } = mount(() => Response.json(metadata), object, { admin: false, canManage: false })
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(object === 'new' ? 1 : 0)
})

it.each([{ admin: false, canManage: true }, { admin: true, canManage: false }])(
  'requires both administration and metadata update for the transfer route ($admin, $canManage)', async rights => {
    const { calls } = mount(() => Response.json({ ...metadata, objects: [custom] }), 'transfer', rights)
    await screen.findByRole('alert')
    expect(screen.queryByLabelText('Configuration file')).toBeNull()
    expect(calls).not.toHaveBeenCalled()
  })

it('creates a localized title as the base label when translation editing is closed', async () => {
  const { calls, published } = mount((_, init) => init.method === 'GET'
    ? Response.json(metadata) : Response.json({ revision: candidate }), 'new', { admin: false, canManage: true }, 'ru')
  await input('Ключ объекта', 'Client')
  await input('Название в единственном числе', 'Клиент')
  await click('Сохранить')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Client'))
  const doc = JSON.parse(String(calls.mock.calls[1][1].body)).objects.Client
  expect(doc.settings.translations).toBeUndefined()
  expect(doc.settings.titleField).toBe('name')
  expect(doc.fields.name.settings.label).toBe('Название')
})

it('allows a delegated manager to save a new object without fetching an existing document', async () => {
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [custom] })
    return Response.json({ revision: candidate })
  }, undefined, { admin: false, canManage: true })
  expect(await screen.findByRole('button', { name: 'New object' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Transfer configuration' })).toBeNull()
  fireEvent.click(await screen.findByRole('row', { name: /Orders/ }))
  expect(screen.queryByRole('tab', { name: 'Access' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await click('Object manager')
  await click('New object')
  await input('Object key', 'Client')
  await input('Singular name', 'Client')
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(published).toHaveBeenCalledWith('Client'))
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path, path])
})

it('creates a currency field with an initially empty unit and keeps the selected currency in its default', async () => {
  const descriptor = { key: 'currency', instanceOpen: true,
    properties: [{ path: '/settings/defaultValue', editable: true }, { path: '/settings/currency', editable: true }],
    composition: { component: 'currency', attributes: [
      { suffix: 'Value', storage: 'column', role: 'value', kind: 'decimal' },
      { suffix: 'Currency', storage: 'column', role: 'currency', kind: 'text' },
    ] } }
  const { calls } = mount((_, init) => init.method === 'GET'
    ? Response.json({ ...metadata, fieldTypes: [...metadata.fieldTypes, descriptor] })
    : Response.json({ revision: candidate }), 'new', {}, 'ru')
  await input('Ключ объекта', 'Order')
  await input('Название в единственном числе', 'Заказ')
  await userEvent.click(await screen.findByRole('tab', { name: 'Поля' }))
  await click('Добавить поле')
  await userEvent.click(screen.getByRole('combobox', { name: 'Тип поля' }))
  await userEvent.click(await screen.findByRole('option', { name: /^Валюта/ }))
  const unit = screen.getByRole('combobox', { name: 'Валюта' })
  expect(unit).toHaveTextContent(/^$/)
  await input('Ключ поля', 'amount')
  await input('Название поля', 'Сумма')
  await userEvent.click(unit)
  await userEvent.click(await screen.findByRole('option', { name: /EUR/ }))
  await input('Значение по умолчанию', '12,70')
  await click('Предпросмотр поля')
  expect(screen.getByRole('textbox', { name: 'Сумма' })).toHaveValue('12.70')
  await click('Применить изменения')
  await click('Сохранить')
  const body = JSON.parse(String(calls.mock.calls.at(-1)?.[1].body))
  expect(body.objects.Order.fields.amount).toEqual({ type: 'currency',
    settings: { label: 'Сумма', defaultValue: { value: '12.70', currency: 'EUR' } } })
})

it('publishes only the chosen additional global search fields and keeps the title independent', async () => {
  const item = { ...custom, properties: [...custom.properties,
    { path: '/settings/searchFields', editable: true, declaration: { kind: 'textList', choices: ['code'] } },
  ] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: { settings: { label: 'Orders' },
        fields: { code: { type: 'short_text', settings: { label: 'Code' } } } } }, records: [],
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  const user = userEvent.setup()
  const keys = inventory.filter(item => item.control === 'fieldChoice').flatMap(item => item.properties)
  expect(keys).toEqual(['searchFields', 'titleField', 'contactTargets'])
  const i18n = createI18n(['en'])
  const selector = await screen.findByRole('combobox', { name: i18n._('builder.' + keys[0]) })
  await user.click(selector)
  const option = await screen.findByRole('option', { name: 'Code · code' })
  expect(screen.getAllByRole('option')).toHaveLength(1)
  await user.click(option)
  await user.keyboard('{Escape}')
  await autosaved(calls)
  const write = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(write?.[1].body)).objects.Order.settings.searchFields).toEqual(['code'])
  await user.click(screen.getByRole('combobox', { name: i18n._('builder.' + keys[1]) }))
  await user.click(await screen.findByRole('option', { name: 'Code · code' }))
  await autosaved(calls, 2)
  expect((await latestObject(calls)).settings).toMatchObject({ titleField: 'code', searchFields: [] })
})

it('blocks broken message references and preserves cross-category drafts until explicit save', async () => {
  const item = { ...custom, properties: [...custom.properties, { path: '/settings/translations', editable: true, value: {} }] }
  let messages = {}
  const { calls } = mount((_, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item], messageOverrides: { en: messages } })
    messages = JSON.parse(String(init.body)).messages
    return Response.json({ revision: candidate })
  }, 'localization')
  const save = await screen.findByRole('button', { name: 'Save' })
  expect(save).toBeDisabled()
  await input('label', 'Purchase')
  await input('Search', 'translationEditor.cancel')
  fireEvent.click(screen.getByRole('button', { name: /translationEditor.cancel ·/ }))
  await input('cancel', '{@translationEditor.cancel}')
  expect(save).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('Circular reference')
  await input('cancel', 'Go back')
  expect(calls).toHaveBeenCalledTimes(1)
  fireEvent.click(save)
  await screen.findByText('Changes saved')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    revision, locale: 'en', objects: { Order: { en: { label: 'Purchase' } } }, messages: { 'translationEditor.cancel': 'Go back' },
  })
  expect(await screen.findByRole('button', { name: 'Go back' })).toBeDisabled()
})

it('selects a factory object and publishes its localized label without replacing protected schema', async () => {
  const item = { ...entry, key: 'Task', instance: false, properties: [] }
  const { calls } = mount((_, init) => Response.json(init.method === 'GET'
    ? { ...metadata, objects: [item] } : { revision: candidate }), 'localization')
  expect(await screen.findByRole('textbox', { name: 'label' })).toHaveValue('Task')
  await input('label', 'Assignment')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('Changes saved')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    revision, locale: 'en', objects: {}, messages: { 'tasks.TaskLabel': 'Assignment' },
  })
})

it('finds a local tile key with its displayed object section', async () => {
  const item = { ...entry, key: 'Task', instance: false, properties: [] }
  mount(() => Response.json({ ...metadata, objects: [item] }), 'localization')
  await screen.findByRole('textbox', { name: 'label' })
  await input('Search', 'Task.pluralLabel')
  fireEvent.click(screen.getByRole('button', { name: /tasks.Task · Tasks/ }))
  expect(screen.getByRole('textbox', { name: 'pluralLabel' })).toHaveFocus()
})

it('reopens a deletion condition and removes it without changing other object settings', async () => {
  const preventDeleteWhen = [{ field: 'name', op: 'isNull' }]
  const object = { ...custom, properties: [...custom.properties, { path: '/settings/preventDeleteWhen', editable: true }] }
  const { calls } = mount((url, init) => {
    if (url === path && init.method === 'GET') return Response.json({ ...metadata, objects: [object] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [],
      objects: { Order: { ...authored, settings: { ...authored.settings, preventDeleteWhen } } },
    })
    if (url.endsWith('/schema')) return Response.json({ object: 'Order', revision, maxHops: 2, fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'Customer' },
        attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true, operators: ['isNull'] }] },
    } })
    return Response.json({ revision: candidate })
  }, 'Order')
  expect(await screen.findByText('Deletion prohibited if')).toBeVisible()
  const condition = await screen.findByText('Customer · Empty')
  const group = within(condition.closest('section')!)
  fireEvent.click(group.getByRole('button', { name: /Remove/ }))
  await autosaved(calls)
  const submit = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(submit?.[1].body)).objects.Order.settings).toEqual(authored.settings)
})

it('opens a policy-enabled factory field, writes a sparse override and can reset that property', async () => {
  const field = { key: 'memo', open: true, properties: [
    { path: '/type', editable: false, value: 'short_text' },
    { path: '/settings/label', editable: false, value: 'Memo' },
    { path: '/settings/required', editable: true, value: true },
    { path: '/settings/api/write', editable: true, value: true },
  ] }
  const item = { ...entry, instance: false, fields: [field], overrideSource: { fields: { memo: { settings: { required: true } } } } }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Memo/ }))
  expect(screen.getByRole('switch', { name: 'Required' })).toBeChecked()
  expect(screen.queryByRole('switch', { name: 'API reads' })).toBeNull()
  fireEvent.click(screen.getByRole('switch', { name: 'API writes' }))
  fireEvent.click(screen.getByRole('button', { name: 'Reset to factory value · Required' }))
  await click('Apply changes')
  await autosaved(calls)
  expect(calls).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order.fields).toEqual({
    memo: { settings: { api: { write: false } } },
  })
})

it('publishes the inventoried object permissions and task feature switches', async () => {
  const keys = inventory.filter(row => row.control === 'capability').flatMap(row => row.properties)
  const item = { ...custom, properties: [...custom.properties, ...keys.map(key => ({ path: '/settings/' + key, editable: true }))] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [], objects: { Order: authored },
    })
    return Response.json({ revision: candidate })
  }, 'Order', { admin: true })
  const i18n = createI18n(['en'])
  for (const key of keys) {
    const control = await screen.findByRole('switch', { name: i18n._('builder.' + key) })
    if (key === 'contactEnabled' || key === 'contactsEnabled') {
      expect(control).toBeDisabled()
      continue
    }
    expect(control).toBeEnabled()
    fireEvent.click(control)
  }
  expect((await latestObject(calls)).settings).toMatchObject({
    allowCreateManual: false, allowCreateRelation: false, historyEnabled: false,
    assigneeEnabled: true, teamEnabled: true, groupEnabled: true, calendarEnabled: true, tasksEnabled: true, bookingEnabled: true,
  })
})

it('preserves legacy Kanban settings without offering them when renaming the object', async () => {
  const legacy = { kanbanEnabled: true, kanbanField: 'stage', kanbanColorColumns: false,
    kanbanCreateInOptions: ['new'], kanbanTotalField: 'amount', kanbanTotalOperation: 'avg' }
  const keys = inventory.filter(row => row.control === 'legacyBoard').flatMap(row => row.properties)
  const item = { ...custom, properties: [...custom.properties,
    ...keys.map(key => ({ path: '/settings/' + key, editable: true }))] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [item] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [], objects: { Order: { ...authored, settings: { ...authored.settings, ...legacy },
        fields: { ...authored.fields, amount: { type: 'decimal', settings: { label: 'Amount' } }, stage: { type: 'enum', settings: { options: ['new', 'done'] } } } } },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await input('Singular name', 'Purchases')
  expect(screen.queryByRole('button', { name: 'Kanban defaults' })).toBeNull()
  expect(screen.queryByRole('switch', { name: 'Kanban' })).toBeNull()
  await autosaved(calls)
  const write = calls.mock.calls.find(([url, init]) => url === path && init.method === 'POST')
  expect(JSON.parse(String(write?.[1].body)).objects.Order.settings).toEqual({
    ...authored.settings, ...legacy, label: 'Purchases',
  })
})

const inventory = z.array(z.object({
  scope: z.enum(['field', 'object']), editor: z.string(), save: z.string(),
  properties: z.string().array(), control: z.enum(['switch', 'fieldChoice', 'parameters', 'technical', 'default', 'legacyBoard', 'capability']).optional(),
})).parse(JSON.parse(readFileSync('../mp-backend/resources/testdata/editor-inventory.json', 'utf8')))

it('connects every server-declared editor and submitter to a client component or hook', async () => {
  const modules = import.meta.glob<Record<string, unknown>>(['./Builder*.tsx', './TaskFieldScope.tsx', './*-publication.ts',
    '!./*.test.tsx', '!./*.stories.tsx'])
  for (const reference of new Set(inventory.flatMap(({ editor, save }) => [editor, save]))) {
    const [file, name] = reference.split('.')
    const load = modules['./' + file + '.tsx'] ?? modules['./' + file + '.ts']
    expect(load, reference).toBeTypeOf('function')
    expect((await load())[name], reference).toBeTypeOf('function')
  }
})

const parameterCases: { type: string; expected: Record<string, number | string | boolean> }[] = [
  { type: 'auto_number', expected: { prefix: 'SO-', suffix: '-X', start: 101, digits: 5 } },
  { type: 'uuid', expected: { version: 7 } },
  { type: 'decimal', expected: { min: '2.2', max: '100.5', precision: 2, format: '0.00' } },
  { type: 'multi_email', expected: { minLength: 4, maxLength: 50, minItems: 1, maxItems: 3 } },
  { type: 'phone', expected: { defaultCountry: 'DE', displayFormat: 'international' } },
  { type: 'currency', expected: { currency: 'EUR' } },
  { type: 'currency', expected: { defaultCurrency: 'USD' } },
  { type: 'boolean', expected: { displayMode: 'checkbox' } },
  { type: 'image', expected: { mode: 'cover' } },
  { type: 'short_text', expected: { descriptionEnabled: true, description: 'Hint', editability: 'read_only' } },
]

it('assigns every parameter control to a save scenario', () => {
  const parameters = inventory.filter(row => row.editor.startsWith('BuilderParameters.'))
  for (const row of parameters) expect(row.control, row.properties.join(',')).toBeDefined()
  const covered = new Set(parameterCases.flatMap(item => Object.keys(item.expected)))
  expect(parameters.filter(row => row.control === 'parameters').flatMap(row => row.properties).sort()).toEqual([...covered].sort())
})

it.each(parameterCases)('edits inventoried $type parameters ($expected)', async ({ type, expected }) => {
  const keys = inventory.filter(item => item.control === 'parameters').flatMap(item => item.properties)
  const definition = z.object({ settings: z.record(z.string(), z.unknown()) }).parse(JSON.parse(
    readFileSync('../mp-backend/resources/metadata/definition/field-types/' + type + '.json', 'utf8')))
  const editable = keys.filter(key => Object.hasOwn(expected, key) && Object.hasOwn(definition.settings, key))
  expect([...editable].sort()).toEqual(Object.keys(expected).sort())
  const field = { key: 'code', open: true, properties: [
    { path: '/type', editable: false, value: type },
    { path: '/settings/label', editable: false, value: 'Code' },
    ...editable.map(key => ({ path: '/settings/' + key, editable: true, declaration: definition.settings[key] })),
  ] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [{ ...custom, fields: [field] }] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [],
      objects: { Order: { ...authored, fields: { code: { type, settings: { label: 'Code' } } } } },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  const i18n = createI18n(['en'])
  const user = userEvent.setup()
  const options: Record<string, string | RegExp> = {
    version: '7', defaultCountry: /Germany.*49/, currency: /EUR/, defaultCurrency: /USD/,
    displayFormat: i18n._('builder.international'), displayMode: i18n._('builder.checkbox'), mode: i18n._('builder.cover'),
  }
  const captions: Record<string, string> = {
    currency: 'builder.fixedCurrency', defaultCurrency: 'settings.defaultCurrency', mode: 'builder.imageMode',
  }
  if (expected.descriptionEnabled) await user.click(screen.getByRole('checkbox', { name: i18n._('builder.description') }))
  for (const key of editable) {
    const name = i18n._(captions[key] ?? 'builder.' + key)
    if (key === 'descriptionEnabled') continue
    if (key === 'editability') await user.click(screen.getByRole('switch', { name: i18n._('builder.read_only') }))
    else if (options[key]) {
      await user.click(await screen.findByRole('combobox', { name }))
      await user.click(await screen.findByRole('option', { name: options[key] }))
    } else await input(name, String(expected[key]))
  }
  await click('Apply changes')
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order.fields.code.settings).toMatchObject(expected)
})

it('renders the inventoried field switches and writes explicit values through one save', async () => {
  const keys = inventory.filter(item => item.control === 'switch').flatMap(item => item.properties)
  const i18n = createI18n(['en'])
  const field = { key: 'code', open: true, properties: [
    { path: '/type', editable: false, value: 'short_text' },
    { path: '/settings/label', editable: false, value: 'Code' },
    ...keys.map(key => ({ path: '/settings/' + key, editable: true })),
  ] }
  const { calls } = mount((url, init) => {
    if (init.method === 'GET') return Response.json({ ...metadata, objects: [{ ...custom, fields: [field] }] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, records: [], objects: { Order: authored },
    })
    return Response.json({ revision: candidate })
  }, 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Code/ }))
  const expected: Record<string, boolean> = {}
  for (const key of keys.sort((a, b) => Number(b === 'hidden') - Number(a === 'hidden'))) {
    const control = screen.getByRole('switch', { name: i18n._('builder.' + key) })
    expect(control).toBeEnabled()
    fireEvent.click(control)
    expected[key] = control.getAttribute('aria-checked') === 'true'
  }
  await click('Apply changes')
  await autosaved(calls)
  const next = JSON.parse(String(calls.mock.calls[2][1].body)).objects.Order
  expect(next.fields.code.settings).toMatchObject(expected)
  expect(calls.mock.calls.filter(([url, init]) => url === path && init.method === 'POST')).toHaveLength(1)
})

it.each([
  { path: ['objects', 'Order', 'fields', 'season', 'settings', 'options'], title: 'builder.options' },
  { path: ['catalogOptions', 'seasons'], title: 'builder.optionCatalogs' },
])('labels structured $title conflicts in the active language while keeping option keys visible', async ({ path, title }) => {
  const local = [{ key: 'local', label: 'Лето', active: false, color: 'teal' }]
  const remote = [{ key: 'remote', label: 'Весна', active: true, color: 'rose' }]
  const retry = vi.fn()
  const i18n = createI18n(['ru'])
  render(<I18nProvider i18n={i18n}>
    <BuilderReview dark={false} value={{ revision, objects: {} }} retry={retry} reload={vi.fn()}
      conflicts={[{ path, local, remote }]} />
  </I18nProvider>)
  const dialog = await screen.findByRole('dialog')
  expect(dialog).toHaveAccessibleName(new RegExp(i18n._(title) + '.*' + path.at(-1)))
  expect(dialog).toHaveTextContent(i18n._('builder.valueName'))
  expect(dialog).toHaveTextContent(i18n._('builder.optionColor'))
  expect(dialog).toHaveTextContent(i18n._('builder.optionActive'))
  expect(dialog).not.toHaveTextContent(i18n._('builder.name'))
  expect(dialog).toHaveTextContent(i18n._('crm.yes'))
  expect(dialog).toHaveTextContent(i18n._('crm.no'))
  expect(dialog).toHaveTextContent(/remote.*Весна/)
  expect(dialog).toHaveTextContent(/local.*Лето/)
  expect(dialog).not.toHaveTextContent('"active"')
})

it('resolves translation collisions without overwriting a new translation in another language', async () => {
  let writes = 0
  const { calls, published } = mount((_, init) => {
    if (init.method === 'PUT') return writes++ === 0 ? Response.json({ error: 'conflict' }, { status: 409 }) :
      Response.json({ revision: 'c'.repeat(64) })
    return Response.json({ ...metadata, revision: writes ? candidate : revision, objects: [{ ...custom, properties: [
      ...custom.properties, { path: '/settings/translations', editable: true,
        value: writes ? { ru: { label: 'Заказ' }, en: { label: 'Invoice' } } : {} },
    ] }] })
  }, 'localization', { admin: false, canManage: true })
  await input('label', 'Purchase')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(await screen.findByRole('dialog')).toHaveAccessibleName(/Object name.*label/)
  fireEvent.click(await screen.findByRole('button', { name: 'Replace with mine' }))
  await waitFor(() => expect(published).toHaveBeenCalled(), { timeout: 2500 })
  expect(JSON.parse(String(calls.mock.calls[3][1].body))).toEqual({
    revision: candidate, locale: 'en', messages: {}, objects: { Order: { ru: { label: 'Заказ' }, en: { label: 'Purchase' } } },
  })
})

it('keeps independent catalog options while retrying a rename on the latest revision', async () => {
  let writes = 0
  const { calls, published } = mount((url, init) => {
    if (url === tagsPath) return Response.json(emptyTags)
    if (init.method === 'PUT') return writes++ === 0 ? Response.json({ error: 'conflict' }, { status: 409 }) :
      Response.json({ revision: 'c'.repeat(64) })
    return Response.json({ ...metadata, revision: writes ? candidate : revision,
      optionCatalogs: { [first]: { name: 'Statuses', options: writes ? ['open', 'won'] : ['open'] } } })
  }, 'catalogs')
  fireEvent.click(await screen.findByRole('row', { name: /Statuses/ }))
  await input('List name', 'Phases')
  await click('Save list')
  await screen.findByRole('button', { name: 'Create list' })
  expect(published).not.toHaveBeenCalled()
  const changes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(JSON.parse(String(changes[1][1].body))).toEqual({ id: first, revision: candidate, name: 'Phases', options: ['open', 'won'] })
})

it('archives a factory object only with a writable projected flag and authorized override', async () => {
  const item = { ...custom, instance: false, overrideSource: { settings: { description: 'Keep' } } }
  const { calls, published } = mount((_, init) => Response.json(init.method === 'GET'
    ? { ...metadata, objects: [item] } : { revision: candidate }))
  await userEvent.click(await screen.findByRole('button', { name: 'Object actions · Orders' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Archive object' }))
  await click('Archive object')
  await waitFor(() => expect(published).toHaveBeenCalledWith(''))
  expect(calls.mock.calls.map(([url]) => url)).toEqual([path, path])
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order).toEqual({ settings: { description: 'Keep', archived: true } })
})

it('opens only the validation message when that leaf is writable in the release policy', async () => {
  const field = { key: 'memo', open: true, properties: [
    { path: '/type', editable: false, value: 'short_text' },
    { path: '/settings/label', editable: false, value: 'Memo' },
    { path: '/settings/rules/validation/message', editable: true, value: 'Default message' },
  ] }
  const item = { ...entry, instance: false, fields: [field], overrideSource: {} }
  const { calls } = mount((_, init) => Response.json(init.method === 'GET'
    ? { ...metadata, objects: [item] } : { revision: candidate }), 'Order')
  await openFields()
  fireEvent.click(await screen.findByRole('row', { name: /Memo/ }))
  await click('Conditions and validation')
  expect(screen.getByRole('textbox', { name: 'Validation message' })).toHaveValue('Default message')
  expect(screen.queryByText('Required if')).toBeNull()
  await input('Validation message', 'Missing customer')
  await click('Apply changes')
  await autosaved(calls)
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).objects.Order.fields).toEqual({
    memo: { settings: { rules: { validation: { message: 'Missing customer' } } } },
  })
})
