import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Builder } from './Builder'
import { compileFields, fieldProblem, newField } from './builder-model'

afterEach(() => vi.unstubAllGlobals())

const revision = 'a'.repeat(64)
const candidate = 'b'.repeat(64)
const entry = { key: 'Order', open: true, addFields: true, addRelations: true,
  fields: [{ key: 'name', open: true }], properties: [{ path: '/settings/label', editable: true, value: 'Orders' }] }
const metadata = { revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }], objects: [] }
const path = '/api/web/admin/metadata'

function mount(handler: (url: string, init: RequestInit) => Response, object?: string) {
  const calls = vi.fn(async (url: string, init: RequestInit) => handler(url, init))
  vi.stubGlobal('fetch', calls)
  const published = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Builder csrfToken="session" dark={false} object={object} onPublished={published} />
  </QueryClientProvider></I18nProvider>)
  return { calls, published }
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

it('previews a new object and publishes the exact reviewed request only after confirmation', async () => {
  const { calls, published } = mount((url, init) => {
    if (init.method === 'GET') return Response.json(metadata)
    if (url === path + '/preview') return Response.json({ revision, candidate, objects: [entry] })
    return Response.json({ revision: candidate })
  })
  await input('Object key', 'Order')
  await input('Object name', 'Orders')
  await click('Add field')
  await input('Field name', 'Reference')
  await input('Field key', 'reference')
  await click('Preview')
  await screen.findByRole('button', { name: 'Publish' })
  expect(calls).toHaveBeenCalledTimes(2)
  await click('Publish')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const [, preview, submit] = calls.mock.calls
  expect(preview[0]).toBe(path + '/preview')
  expect(submit[0]).toBe(path)
  expect(submit[1].headers).toMatchObject({ 'X-CSRF-Token': 'session' })
  expect(submit[1].body).toBe(preview[1].body)
  expect(JSON.parse(String(submit[1].body))).toEqual({ revision, objects: { Order: {
    settings: { label: 'Orders' }, fields: { reference: { type: 'short_text', settings: { label: 'Reference' } } },
  } } })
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
    if (url === path + '/preview') return Response.json({ revision, candidate, objects: [entry] })
    return Response.json({ error: 'metadata_revision_conflict' }, { status: 409 })
  }, 'Order')
  await input('Object name', 'Orders 2')
  await click('Preview')
  await click('Publish')
  await screen.findByRole('alert')
  expect(published).not.toHaveBeenCalled()
  expect(calls).toHaveBeenCalledTimes(4)
  expect(JSON.parse(String(calls.mock.calls[3][1].body)).objects.Order).toEqual({
    ...original, settings: { ...original.settings, label: 'Orders 2' },
  })
})

it('compiles conditional requirements, relation targets and a complete pipeline with explicit terminal stages', () => {
  const fields = [
    { ...newField(), type: 'boolean', key: 'approved', label: 'Approved' },
    { ...newField(), key: 'code', label: 'Code', when: 'approved' },
    { ...newField(), type: 'relation', key: 'customer', label: 'Customer', target: 'Customer' },
    { ...newField(), type: 'enum', key: 'stage', label: 'Stage', pipeline: true,
      options: 'new = New\nwork = Work\nwon = Won\nlost = Lost' },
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
    return Response.json({ revision, candidate, objects: [entry] })
  }, 'Order')
  await click('Add field')
  await input('Field name', 'Reference')
  await input('Field key', 'reference')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('combobox', { name: 'Required' }))
  await user.click(await screen.findByRole('option', { name: /Approved/ }))
  await click('Preview')
  await screen.findByRole('button', { name: 'Publish' })
  const preview = calls.mock.calls[2]
  expect(JSON.parse(String(preview[1].body)).objects.Order.fields.reference.settings.rules).toEqual({
    required: [{ field: 'approved', op: 'eq', value: true }],
  })
})

it('changes only the selected basic General grant and preserves restricted scopes and other roles', async () => {
  const roleId = 'c52340d6-9558-457b-bd10-3a4abd2ee00a'
  const original = {
    revision, defaultRoleId: roleId, availableScopes: ['all', 'own'], ownerField: 'assignee',
    grants: [
      { roleId, action: 'read', scope: 'all', fields: ['name'] },
      { roleId: 'aa5372ce-facc-4257-a5c2-4702b0ad002e', action: 'delete', scope: 'all' },
      { roleId, action: 'delete', scope: 'own' },
    ],
  }
  const { calls, published } = mount((url, init) => {
    if (url === path) return Response.json({ ...metadata, objects: [entry] })
    if (url.endsWith('/configuration/export')) return Response.json({ error: 'forbidden' }, { status: 403 })
    if (init.method === 'GET') return Response.json(original)
    return new Response(null, { status: 204 })
  }, 'Order')
  fireEvent.click(await screen.findByRole('tab', { name: 'Permissions' }))
  const field = await screen.findByRole('combobox', { name: 'Delete' })
  expect(screen.queryByRole('combobox', { name: 'Read' })).toBeNull()
  const user = userEvent.setup()
  await user.click(field)
  await user.click(await screen.findByRole('option', { name: 'No access' }))
  await click('Save permissions')
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const written = calls.mock.calls.find(([, init]) => init.method === 'PUT')
  expect(written?.[0]).toBe('/api/web/admin/acl/Order')
  expect(JSON.parse(String(written?.[1].body))).toEqual({ ...original, grants: original.grants.slice(0, 2) })
})

it('makes reopening explicit and keeps the configured image mode and attachment type', () => {
  const phase = {
    ...newField(), type: 'enum', key: 'phase', label: 'Stage', pipeline: true,
    options: 'new = New\nwon = Won\nlost = Lost',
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

it('publishes parallel alternatives and return edges without connecting the siblings', () => {
  const phase = {
    ...newField(), type: 'enum', key: 'phase', label: 'Stage', pipeline: true, reopen: true,
    options: 'new = New\ncheck = Check\nreview = Review\nwon = Won\nlost = Lost',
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
