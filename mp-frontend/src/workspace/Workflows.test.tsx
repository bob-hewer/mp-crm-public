import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useParams } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { PreferencesContext, resolvePreferences } from './preferences'
import { automationNavigation, type SettingsItem } from './settings-navigation'
import { WorkflowActions, Workflows } from './Workflows'
import { useListActions } from './Actions'
import { LocalSearchProvider } from './local-search'

const id = '97ea885b-49f0-49d5-87be-7e4584dfed8a'
const record = '3b4dafc3-e753-4841-9c64-2656fa0ca895'
const action = { key: 'review', label: 'Review album', scope: 'object', object: 'Album', version: 1, placements: ['button'] }
const definition = {
  label: action.label, scope: action.scope, object: 'Album', placements: action.placements,
  start: 'later', nodes: { end: { kind: 'end' }, later: { kind: 'wait', seconds: 60, next: 'end' } },
}
const run = { id, process: 'review', version: 1, object: 'Album', node: 'later', status: 'pending', canControl: true, createdAt: '2026-03-24T11:25:00Z' }

type Grants = { canRead?: boolean; canCreate?: boolean; canUpdate?: boolean; canPublish?: boolean; canWebhook?: boolean; canAddAction?: boolean; canReadGraph?: boolean }

function Page({ admin, ...grants }: { admin: boolean; navigation: SettingsItem } & Grants) {
  const { key } = useParams()
  return <Workflows {...grants} dark={false} csrfToken="csrf" workflowKey={key} admin={admin}
    items={[{ object: 'Album', navigation: true, label: 'Albums', actions: ['read'] }]} />
}

function AlbumCommands() {
  const { buttons, controls } = useListActions({ dark: false, ready: true, csrfToken: 'csrf',
    schema: { object: 'Album', revision: '1', maxHops: 1, fields: {} } })
  return <>{buttons}{controls}</>
}

function mount(admin: boolean, responder: (path: string, init: RequestInit) => Response, path = '/crm/workflows',
  grants: Grants = {}, preferences: Partial<ReturnType<typeof resolvePreferences>> = {}) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    return responder(init.method + ' ' + url.slice('/api/web/'.length), init)
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: 'owner' })
  const i18n = createI18n(['en'])
  const canList = admin || !!grants.canRead || !!grants.canCreate
  const actions = path.startsWith('/crm/workflow-actions')
  const navigation = automationNavigation(actions ? admin || !!grants.canReadGraph : canList, actions ? canList : admin, admin, key => i18n._(key))
  render(<I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <PreferencesContext.Provider value={{ ...resolvePreferences(), timeZone: 'Europe/Berlin', ...preferences }}>
      <LocalSearchProvider><MemoryRouter initialEntries={[path]}><Routes>
        <Route path="/crm/Album" element={<AlbumCommands />} />
        <Route path="/crm/workflows/:key?" element={<Page {...grants} navigation={navigation} admin={admin} />} />
        <Route path="/crm/workflow-actions" element={<WorkflowActions {...grants} navigation={navigation} admin={admin} csrfToken="csrf" dark={false}
          items={[{ object: 'Album', navigation: true, label: 'Albums', actions: ['read'] }]} />} />
      </Routes></MemoryRouter></LocalSearchProvider>
    </PreferencesContext.Provider>
  </QueryClientProvider></I18nProvider>)
  return fetch
}

const click = async (name: string, role = 'button') =>
  userEvent.click(await screen.findByRole(role, { name }))
function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
}
afterEach(() => vi.unstubAllGlobals())

it('opens only the available settings tabs and keeps manual launches out of settings', async () => {
  const fetch = mount(false, path => {
    expect(path).toBe('GET workflow-runs')
    return Response.json({ items: [] })
  }, '/crm/workflows?tab=actions')
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Run history'])
  expect(screen.getByRole('tab', { name: 'Run history' })).toHaveAttribute('aria-selected', 'true')
  await waitFor(() => expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/workflow-runs']))
})

it('shows published, inactive and draft automations together in the first tab', async () => {
  mount(true, path => {
    expect(path).toBe('GET admin/workflows')
    return Response.json({ items: [
      { ...action, revision: 4, published: 2 },
      { ...action, key: 'retired', label: 'Retired', revision: 2, previousVersion: 1, published: 0 },
      { ...action, key: 'draft', label: 'New draft', revision: 1, published: 0 },
    ] })
  })
  const table = within(await screen.findByRole('table', { name: 'Automations' }))
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Automations', 'Workflow actions', 'Run history', 'Awaiting responses'])
  expect(screen.getByRole('tab', { name: 'Automations' })).toHaveAttribute('aria-selected', 'true')
  expect(table.getByRole('row', { name: /Review album/ })).toHaveTextContent('Published · 2')
  expect(table.getByRole('row', { name: /Retired/ })).toHaveTextContent('Inactive')
  expect(table.getByRole('row', { name: /New draft/ })).toHaveTextContent('Draft')
})

it('offers templates to graph creators only when they can also create the source placements', async () => {
  mount(false, path => {
    expect(path).toBe('GET admin/workflows')
    return Response.json({ items: [
      { ...action, revision: 3, published: 2 },
      { key: 'archive', label: 'Archive', object: 'Album', revision: 2, published: 0 },
      { key: 'sync', label: 'Sync', object: 'Album', revision: 2, published: 1, actionKey: 'notify', publishedAction: true },
    ] })
  }, '/crm/workflows', { canRead: true, canCreate: true })
  for (const name of ['Review album', 'Sync']) {
    await click('Actions · ' + name)
    await screen.findByRole('menuitem', { name: 'Run history' })
    expect(screen.queryByRole('menuitem', { name: 'Create from template' })).toBeNull()
    await userEvent.keyboard('{Escape}')
  }
  await click('Actions · Archive')
  expect(await screen.findByRole('menuitem', { name: 'Create from template' })).toBeEnabled()
})

it('binds only entered inputs of a published subprocess and keeps the parent draft open', async () => {
  const call = { kind: 'call', next: 'end' }
  const parent = { ...definition, start: 'call', parameters: { summary: { kind: 'text' } },
    nodes: { call, end: definition.nodes.end } }
  const child = { ...definition, parameters: {
    memo: { kind: 'text', label: 'Memo', required: true }, qty: { kind: 'integer', label: 'Count' },
    flag: { kind: 'boolean', label: 'Urgent' },
  } }
  const row = { key: 'child', label: 'Child', object: 'Album', revision: 2, published: 2,
    publishedScope: 'object', publishedLabel: 'Child' }
  const saves: unknown[] = []
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 0, definition: parent })
    if (path === 'GET admin/workflows') return Response.json({ items: [row, { ...row, key: 'review' },
      { ...row, key: 'other', publishedScope: 'record' }, { ...row, key: 'draft', published: 0 }] })
    if (path === 'GET admin/workflows/child') return Response.json({ revision: 2, published: 2, definition: child })
    expect(path).toBe('PUT admin/workflows/review')
    const body = JSON.parse(String(init.body))
    saves.push(body)
    return Response.json({ revision: 2, published: 0, definition: body.definition })
  }, '/crm/workflows/review')
  await click('Subprocess', 'combobox')
  await screen.findByRole('option', { name: 'Child' })
  expect(screen.getAllByRole('option')).toHaveLength(2)
  await click('Child', 'option')
  const memo = await screen.findByRole('textbox', { name: 'Memo · Required' })
  const group = memo.closest<HTMLElement>('[data-field-type=dynamicFilter]')!
  await userEvent.click(within(group).getByRole('button', { name: 'Insert field' }))
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Input parameters' }))
  await click('Summary', 'menuitem')
  fill('Count', '3')
  expect(screen.getByRole('combobox', { name: 'Urgent' })).toBeVisible()
  expect(screen.queryByRole('textbox', { name: 'Input name' })).not.toBeInTheDocument()
  const link = screen.getByRole('button', { name: 'Open child process' })
  expect(link).toHaveAttribute('href', '/crm/workflows/child')
  expect(link).toHaveAttribute('target', '_blank')
  expect(link).toHaveAttribute('rel', 'noopener')
  expect(saves).toHaveLength(0)
  await click('Save')
  await waitFor(() => expect(saves).toEqual([{ revision: 1, published: 0, definition: { ...parent, nodes: {
    ...parent.nodes, call: { ...call, process: 'child', with: { memo: { ref: 'input.summary' }, qty: { literal: 3 } } },
  } } }]))
})

it.each([0, 2])('reads typed child inputs directly, using the active version when available (%i)', async published => {
  const step = { kind: 'foreach', next: 'end', process: 'child', items: { ref: 'input.batch' }, limit: 1,
    with: { obsolete: { literal: 'keep' } } }
  const parent = { ...definition, start: 'iterate', parameters: { batch: { kind: 'text[]' } },
    nodes: { iterate: step, end: definition.nodes.end } }
  const parameters = { memo: { kind: 'text', label: 'Memo' }, stage: { kind: 'text', options: ['Sent', 'Draft'] },
    tags: { kind: 'text[]', component: 'string_array' }, lines: { kind: 'json[]', columns: { units: { kind: 'integer' } } } }
  const fetch = mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 0, definition: parent })
    if (path === 'GET admin/workflows') return Response.json({ items: [{ key: 'child', object: 'Album',
      revision: 3, published, scope: 'object', publishedScope: published ? 'object' : undefined, label: 'New edit', publishedLabel: 'Active' }] })
    if (path === 'GET admin/workflows/child') return Response.json({ revision: 3, published,
      definition: { ...definition, parameters: published ? { changed: { kind: 'integer' } } : parameters },
      publishedInputs: published ? { label: 'Active', scope: 'object', parameters } : undefined })
    expect(path).toBe('PUT admin/workflows/review')
    const edited = JSON.parse(String(init.body)).definition
    return Response.json({ revision: 2, published: 0, definition: edited })
  }, '/crm/workflows/review')
  const memo = await screen.findByRole('textbox', { name: 'Memo' })
  expect(screen.queryByRole('textbox', { name: 'changed' })).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: 'Input name' })).not.toBeInTheDocument()
  expect(screen.queryByText(/JSON/)).not.toBeInTheDocument()
  expect(screen.getByText(/Some inputs are absent/)).toBeVisible()
  expect(screen.getByText('Obsolete')).toBeVisible()
  await click('Remove Obsolete')
  const group = memo.closest<HTMLElement>('[data-field-type=dynamicFilter]')!
  await userEvent.click(within(group).getByRole('button', { name: 'Insert field' }))
  await click('Current item', 'menuitem')
  await click('Stage', 'combobox')
  await click('Sent', 'option')
  const units = () => screen.getAllByRole('textbox', { name: /Units/ })
  await userEvent.type(units()[0], '24')
  await click('Add · Lines')
  expect(units()).toHaveLength(2)
  await userEvent.type(units()[1], '13')
  fill('Tags', 'Old')
  await click('Add · Tags')
  expect(screen.getByRole('textbox', { name: 'Tags 1' })).toHaveValue('Old')
  fill('Tags', 'Pending')
  await click('Remove Tags')
  expect(screen.queryByRole('textbox', { name: 'Tags 1' })).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Tags' })).toHaveValue('')
  fill('Tags', 'New')
  await click('Add · Tags')
  fill('Tags', 'Next')
  await click('Save')
  await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(true))
  const [, request] = fetch.mock.calls.find(([, init]) => init.method === 'PUT')!
  expect(JSON.parse(String(request.body)).definition.nodes.iterate.with).toEqual({
    memo: { ref: 'loop.item' }, stage: { literal: 'Sent' }, lines: { literal: [{ units: 24 }, { units: 13 }] }, tags: { literal: ['New', 'Next'] },
  })
  expect(fetch.mock.calls.map(([url]) => url)).not.toContain('/api/web/actions')
})

it('allows unfinished drafts and identifies the broken step only on publish', async () => {
  const draft = { ...definition, nodes: { later: { kind: 'wait', label: 'Overnight', seconds: 60 } } }
  const requests: string[] = []
  mount(true, (path, init) => {
    requests.push(path)
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, definition: draft, published: 0 })
    expect(path).toBe('PUT admin/workflows/review')
    const body = JSON.parse(String(init.body))
    expect(body.definition.nodes.later.seconds).toBe(75)
    return Response.json({ revision: 2, definition: body.definition, published: 0 })
  }, '/crm/workflows/review')
  await screen.findByLabelText('Seconds')
  const publish = screen.getByRole('button', { name: 'Publish' })
  fill('Seconds', '75')
  expect(screen.getByText('Unsaved')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(publish).toHaveAccessibleDescription('Changes awaiting publication')
  await click('Publish')
  expect(await screen.findByRole('alert')).toHaveTextContent(/Overnight.*next step/i)
  expect(requests).toEqual(['GET admin/workflows/review', 'PUT admin/workflows/review'])
  expect(publish).toHaveAccessibleDescription(/Validation failed.*Overnight.*next step/i)
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fill('Seconds', '90')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(publish).toHaveAccessibleDescription('Changes awaiting publication')
})

it('creates an automation, saves a connected graph and publishes only the saved revision', async () => {
  const connected = { ...definition, placements: undefined, actionKey: 'review', start: 'wait', nodes: { wait: definition.nodes.later, end: definition.nodes.end } }
  const calls: string[] = []
  mount(true, (path, init) => {
    calls.push(path)
    if (path === 'GET admin/workflows') return Response.json({ items: [] })
    if (path === 'GET admin/workflow-actions') return Response.json({ items: [{
      key: 'review', revision: 1, published: 0, settings: { label: action.label, scope: action.scope, object: 'Album', placements: ['button'] },
    }] })
    if (path === 'PUT admin/workflows/review') {
      expect(JSON.parse(String(init.body))).toEqual({ revision: 0, definition: connected })
      return Response.json({ revision: 1, published: 0, definition: connected })
    }
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 0, definition: connected })
    expect(path).toBe('POST admin/workflows/review/publish')
    const body = JSON.parse(String(init.body))
    expect(body.revision).toBe(1)
    return Response.json({ revision: body.active ? 1 : 2, published: body.active ? 1 : 0, definition })
  })
  await click('New automation')
  fireEvent.click(screen.getByText('For integrations'))
  fill('Process key', 'review')
  fill('Process name', action.label)
  await click('Action', 'combobox')
  await click('Review album · review', 'option')
  await click('Finish')
  expect(screen.queryByLabelText('Step key')).toBeNull()
  await click('Wait')
  expect(screen.getByLabelText('Seconds')).toHaveValue('60')
  expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled()
  await click('Save')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled())
  await click('Publish')
  await screen.findByText('Version published and activated')
  expect(screen.getByRole('button', { name: 'Unpublish' })).toBeEnabled()
  await click('Unpublish')
  await click('Confirm')
  await screen.findByText(/New runs disabled/)
  expect(calls.filter(call => call.startsWith('POST'))).toHaveLength(2)
})

it('lets the keyboard add unique steps on a chosen branch and preserves a manually named step', async () => {
  const branch = { ...definition, start: 'decide', nodes: { ...definition.nodes,
    decide: { kind: 'approval', next: 'later', else: 'end', assignee: { ref: 'context.actor' } } } }
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, definition: branch, published: 0 })
    if (path === 'GET records/Album/schema') return Response.json({ object: 'Album', fields: {}, revision: 'v1', maxHops: 1 })
    expect(path).toBe('PUT admin/workflows/review')
    const { definition: saved } = JSON.parse(String(init.body))
    expect(saved.nodes.decide).toMatchObject({ next: 'later', else: 'wait' })
    expect(saved.nodes.wait).toMatchObject({ next: 'wait2', seconds: 60 })
    expect(saved.nodes.wait2).toMatchObject({ next: 'compoundCommand', seconds: 60 })
    expect(saved.nodes.compoundCommand).toMatchObject({ next: 'end', label: 'Custom step', kind: 'compound-command' })
    return Response.json({ revision: 2, published: 0, definition: saved })
  }, '/crm/workflows/review')
  const palette = within(await screen.findByRole('region', { name: 'Add step' }))
  const wait = palette.getByRole('button', { name: 'Wait' })
  expect(palette.queryByLabelText('Step key')).toBeNull()
  await click('Insert into branch', 'combobox')
  await click('No', 'option')
  wait.focus()
  await userEvent.keyboard('{Enter}')
  await userEvent.click(wait)
  await click('Atomic action group')
  fill('Step name', 'Custom step')
  await click('Save')
  await screen.findByText('Draft saved')
})

it('binds only eligible public integration IDs to a webhook trigger and an HTTP step', async () => {
  const hookId = 'c41dac6a-45b0-4b88-bf68-f1c7d27f00cf'
  const key = { id, userId: record, name: 'Dispatch', createdAt: run.createdAt, scopes: ['records:read', 'records:write'] }
  const draft = { ...definition, start: 'send', nodes: { send: { kind: 'http', next: 'end' }, end: { kind: 'end' } } }
  const fetch = mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, definition: draft, published: 0 })
    if (path === 'GET admin/workflows') return Response.json({ items: [] })
    if (path === 'GET admin/api-keys?limit=50&offset=0') return Response.json({ items: [
      key, { ...key, id: record, name: 'Reports', scopes: ['records:read'] },
      { ...key, id: hookId, name: 'Legacy', revokedAt: run.createdAt },
    ], more: false })
    if (path === 'GET admin/webhooks?keyId=' + record) return Response.json({ items: [
      { id: hookId, keyId: record, object: 'Album', origin: 'https://receiver.example.org', actions: ['create'] },
    ] })
    expect(path).toBe('PUT admin/workflows/review')
    const body = JSON.parse(String(init.body))
    expect(body.definition.trigger).toEqual({ webhookKey: id })
    expect(body.definition.nodes.send.destination).toBe(hookId)
    expect(JSON.stringify(body)).not.toContain('receiver.example.org')
    return Response.json({ revision: 2, published: 0, definition: body.definition })
  }, '/crm/workflows/review')
  await screen.findByRole('tab', { name: 'Step settings' })
  expect(screen.queryByRole('tab', { name: 'Process settings' })).toBeNull()
  expect(screen.queryByRole('tab', { name: 'Trigger settings' })).toBeNull()
  fireEvent.click(await screen.findByLabelText('Trigger · Action'))
  await screen.findByRole('tab', { name: 'Trigger settings' })
  expect(screen.queryByRole('tab', { name: 'Step settings' })).toBeNull()
  await click('Trigger type', 'combobox')
  await click('Webhook', 'option')
  await screen.findByRole('button', { name: 'Choose incoming webhook' })
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/api-keys'))).toBe(false)
  await click('Choose incoming webhook')
  await screen.findByRole('button', { name: 'Dispatch' })
  expect(screen.queryByRole('button', { name: 'Reports' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Legacy' })).toBeNull()
  await click('Dispatch')
  fireEvent.click(await screen.findByLabelText('HTTP request', { selector: '.react-flow__node' }))
  await click('Choose subscription')
  await click('Reports')
  await click('https://receiver.example.org · Albums')
  await click('Save')
  await screen.findByText('Draft saved')
})

it('a template keeps data references but clears inbound and nested outbound integration settings', async () => {
  const trigger = { webhookKey: id }
  const load = { kind: 'read', object: 'Album', fields: ['owner'], next: 'split', query: { limit: 10 } }
  const source = { label: 'Dispatch', object: 'Album', scope: 'record', trigger, start: 'load', nodes: {
    load,
    split: { kind: 'parallel', branches: [
      { start: 'each', nodes: { each: { kind: 'foreach', items: { ref: 'load.items' }, limit: 10,
        body: { start: 'send', nodes: { send: { kind: 'http', label: 'Notify', destination: record,
          with: { album: { ref: 'loop.item.id' }, owner: { ref: 'loop.item.owner.id' }, text: { expression: '"private"' } },
          http: { timeoutSeconds: 4, headers: { 'X-Request-ID': { literal: 'private' } } },
        } } },
      } } },
      { start: 'direct', nodes: { direct: { kind: 'http', label: 'Dispatch by API', http: {
        method: 'PATCH', origin: 'https://receiver.example.org', url: { literal: '/private' }, timeoutSeconds: 9, rateLimit: { requests: 6, period: 'minute' },
        headerEntries: [{ key: { literal: 'X-Workflow-Private' }, value: { literal: 'private' } }],
        bodyEntries: [{ key: { literal: 'actor' }, value: { ref: 'context.actor' } }],
      } } } },
      { start: 'selected', nodes: { selected: { kind: 'http', label: 'Export owner', http: {
        method: 'POST', origin: 'https://receiver.example.org', url: { literal: '/private' }, timeoutSeconds: 7,
        bodyMode: 'fields', bodyFields: ['owner'], batchSize: 12,
      } } } },
      { start: 'custom', nodes: { custom: { kind: 'http', label: 'Send text', destination: record,
        http: { bodyMode: 'raw', rawBody: 'private {{context.id}}', timeoutSeconds: 6 },
      } } },
    ] },
  } }
  const writes: unknown[] = []
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows') return Response.json({ items: [] })
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 7, definition: source,
      published: 4, publishedWebhook: true, integrationLabels: { [id]: 'Private account', [record]: 'Private server' } })
    if (path === 'GET records/Album/schema') return Response.json({ revision: 'v1', object: 'Album', maxHops: 1, fields: {
      owner: { relation: 'one', type: 'relation_one', targets: ['User'], attributes: [], multiple: false, create: false, update: false },
    } })
    if (path === 'GET admin/workflow-fields?object=Album') return Response.json({ revision: 'v1', fields: {}, add: false })
    expect(path).toBe('PUT admin/workflows/sendCopy')
    const body = JSON.parse(String(init.body))
    writes.push(body)
    return Response.json({ revision: 1, published: 0, definition: body.definition })
  }, '/crm/workflows?new=1&template=review')
  await screen.findByRole('button', { name: 'Choose incoming webhook' })
  expect(screen.getByRole('button', { name: 'Send text · Choose subscription · Request body' })).toBeEnabled()
  expect(screen.getByRole('button', { name: /^Export owner · Approved origin.*URL/ })).not.toHaveTextContent('Request body')
  expect(screen.queryByText('Private account')).toBeNull()
  await userEvent.click(screen.getByText('For integrations'))
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Process key' }).value).toMatch(/^wf[a-z0-9]+$/)
  fill('Process key', 'review')
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fill('Process key', 'sendCopy')
  await click('Save')
  await waitFor(() => expect(writes).toHaveLength(1))
  const missing = { draft: { kind: 'json', source: '' } }
  expect(writes).toEqual([{ revision: 0, definition: {
    label: 'Copy of Dispatch', object: 'Album', scope: 'record', draftTrigger: 'webhook', trigger: {},
    start: 'load', nodes: { load, split: { kind: 'parallel', branches: [
      { start: 'each', nodes: { each: { kind: 'foreach', items: { ref: 'load.items' }, limit: 10,
        body: { start: 'send', nodes: { send: { kind: 'http', label: 'Notify',
          with: { album: { ref: 'loop.item.id' }, owner: { ref: 'loop.item.owner.id' }, text: missing },
          http: { timeoutSeconds: 4, headers: { 'X-Request-ID': missing } },
        } } },
      } } },
      { start: 'direct', nodes: { direct: { kind: 'http', label: 'Dispatch by API', http: {
        method: 'PATCH', timeoutSeconds: 9, rateLimit: { requests: 6, period: 'minute' }, headerEntries: [{ key: missing, value: missing }],
        bodyEntries: [{ key: missing, value: { ref: 'context.actor' } }],
      } } } },
      { start: 'selected', nodes: { selected: { kind: 'http', label: 'Export owner', http: {
        method: 'POST', timeoutSeconds: 7, bodyMode: 'fields', bodyFields: ['owner'], batchSize: 12,
      } } } },
      { start: 'custom', nodes: { custom: { kind: 'http', label: 'Send text',
        http: { bodyMode: 'raw', timeoutSeconds: 6 },
      } } },
    ] } },
  } }])
})

it('keeps unsaved input on conflict and shows server node errors on publication', async () => {
  mount(true, path => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 0, definition })
    if (path === 'POST admin/workflows/review/publish') return Response.json({
      error: 'invalid_record', issue: { node: 'later', input: 'seconds' },
    }, { status: 400 })
    expect(path).toBe('PUT admin/workflows/review')
    return Response.json({ error: 'conflict' }, { status: 409 })
  }, '/crm/workflows/review')
  await click('Publish')
  expect(await screen.findByRole('alert')).toHaveTextContent('Wait · Seconds')
  const publish = screen.getByRole('button', { name: 'Publish' })
  expect(publish).toHaveAccessibleDescription(/Validation failed.*Wait · Seconds/)
  fill('Seconds', '90')
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(/data has changed/)
  expect(publish).toHaveAccessibleDescription('Changes awaiting publication')
  expect(screen.getByLabelText('Seconds')).toHaveValue('90')
})

it('keeps the rejected revision and points to the exact step when a server check fails', async () => {
  const draft = { ...definition, nodes: {
    ...definition.nodes, later: { ...definition.nodes.later, next: 'send' },
    send: { kind: 'http', label: 'Dispatch', next: 'end', destination: id, http: { bodyMode: 'fields' } },
  } }
  const writes: string[] = []
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 3, published: 0, definition: draft })
    if (init.method === 'GET') return Response.json({ items: [] })
    writes.push(path)
    const body = JSON.parse(String(init.body))
    if (init.method === 'PUT') return Response.json({ revision: 4, published: 0, definition: body.definition })
    expect(body).toEqual({ revision: 4, published: 0, active: true })
    return Response.json({ error: 'invalid_record', issue: { node: 'send', input: 'http.bodyMode' } }, { status: 400 })
  }, '/crm/workflows/review')
  await screen.findByLabelText('Seconds')
  fill('Seconds', '80')
  const publish = screen.getByRole('button', { name: 'Publish' })
  await userEvent.click(publish)
  await waitFor(() => expect(publish).toHaveAccessibleDescription(/Validation failed.*Dispatch · Request body/))
  expect(screen.getByRole('combobox', { name: 'Request body' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  await userEvent.click(publish)
  await waitFor(() => expect(writes).toEqual([
    'PUT admin/workflows/review', 'POST admin/workflows/review/publish', 'POST admin/workflows/review/publish',
  ]))
})

it('offers trigger settings to a creator of a new automation and its button without update or read grants', async () => {
  const fetch = mount(false, () => Response.error(), '/crm/workflows?new=1', { canCreate: true, canAddAction: true })
  expect(await screen.findByRole('combobox', { name: 'Trigger type' })).toBeEnabled()
  expect(screen.getByRole('combobox', { name: 'Object' })).toBeEnabled()
  expect(fetch).not.toHaveBeenCalled()
})

it('denies a template link without graph read access before fetching the source', async () => {
  const fetch = mount(false, () => Response.error(), '/crm/workflows?new=1&template=review', { canCreate: true })
  expect(await screen.findByRole('alert')).toHaveTextContent('Access denied')
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

it('hides a manual launch for automatic publications even if the draft has a button', async () => {
  mount(true, path => {
    if (path === 'GET actions') return Response.json({ items: [{ ...action, placements: ['api'] }] })
    return Response.json({ revision: 3, published: 1, definition })
  }, '/crm/workflows/review')
  await screen.findByLabelText('Seconds')
  expect(screen.queryByRole('button', { name: 'Run active version' })).toBeNull()
})

it('presents the graph read-only to an automation reader without management controls', async () => {
  mount(false, () => Response.json({ revision: 1, published: 0, definition }), '/crm/workflows/review', { canRead: true })
  expect(await screen.findByLabelText('Seconds')).toBeDisabled()
  for (const name of ['Publish', 'Save', 'Unpublish']) expect(screen.queryByRole('button', { name })).toBeNull()
})

it('allows a delegated graph edit while preserving an active publication', async () => {
  let saved = false
  mount(false, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 1, definition })
    expect(path).toBe('PUT admin/workflows/review')
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ revision: 1, published: 1 })
    expect(body.definition.nodes.later.seconds).toBe(91)
    expect(body.definition.placements).toEqual(['button'])
    saved = true
    return Response.json({ revision: 2, published: 1, definition: body.definition })
  }, '/crm/workflows/review', { canRead: true, canUpdate: true })
  await screen.findByLabelText('Seconds')
  fill('Seconds', '91')
  await click('Save')
  await screen.findByText('Draft saved')
  expect(saved).toBe(true)
  expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull()
})

it('blocks publication and saving after a failed withdrawal without dropping the edit', async () => {
  const writes: unknown[] = []
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 5, published: 4, definition })
    if (path === 'GET actions') return Response.json({ items: [] })
    expect(path).toBe('POST admin/workflows/review/publish')
    writes.push(JSON.parse(String(init.body)))
    if (writes.length === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
    return Response.json({ revision: 6, published: 0, definition })
  }, '/crm/workflows/review')
  const publish = await screen.findByRole('button', { name: 'Publish' })
  expect(publish).toHaveAccessibleDescription('Changes awaiting publication')
  expect(publish).toBeEnabled()
  fill('Seconds', '89')
  await screen.findByRole('alert')
  const save = screen.getByRole('button', { name: 'Save' })
  expect(save).toBeDisabled()
  expect(publish).toBeDisabled()
  await click('Unpublish')
  await waitFor(() => expect(save).toBeEnabled())
  expect(publish).toBeEnabled()
  expect(screen.getByLabelText('Seconds')).toHaveValue('89')
  expect(writes).toEqual([{ revision: 5, published: 4, active: false }, { revision: 5, published: 4, active: false }])
})

it('resumes only the last publication from the list', async () => {
  const path = '/crm/workflows'
  let state: { revision: number; published: number; previousVersion?: number } = { revision: 5, published: 0, previousVersion: 2 }
  mount(false, (request, init) => {
    if (request === 'GET admin/workflows') return Response.json({ items: [{ ...action, ...state }] })
    if (request === 'GET admin/workflows/review') return Response.json({ definition, ...state })
    expect(request).toBe('POST admin/workflows/review/publish')
    expect(JSON.parse(String(init.body))).toEqual({ revision: 5, published: 0, active: true, resumeVersion: 2 })
    state = { revision: 6, published: 5 }
    return Response.json({ definition, ...state })
  }, path, { canRead: true, canUpdate: true, canPublish: true })
  const toggle = await screen.findByRole('switch', { name: 'Resume published version' })
  expect(toggle).not.toHaveTextContent('Resume published version')
  await userEvent.click(toggle)
  expect(await screen.findByRole('switch', { name: 'Unpublish' })).toBeChecked()
  expect(state.published).toBe(5)
})

it('requires webhook control for an existing published binding on the drafts tab', async () => {
  mount(false, () => Response.json({ items: [
    { ...action, revision: 2, published: 1, publishedWebhook: true },
    { ...action, key: 'previous', revision: 3, published: 0, previousVersion: 1, previousWebhook: true },
    { ...action, key: 'other', label: 'Other', revision: 1, published: 0 },
  ] }), '/crm/workflows', { canRead: true, canUpdate: true, canPublish: true })
  expect(await screen.findByRole('switch', { name: 'Publish' })).toBeEnabled()
  expect(screen.queryByRole('switch', { name: 'Unpublish' })).toBeNull()
  expect(screen.queryByRole('switch', { name: 'Resume published version' })).toBeNull()
  const menus = screen.getAllByRole('button', { name: /Actions ·/ })
  expect(menus).toHaveLength(3)
  for (const menu of menus) {
    await userEvent.click(menu)
    await screen.findByRole('menuitem', { name: 'Run history' })
    expect(screen.queryByRole('menuitem', { name: 'Delete automation' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Create from template' })).toBeNull()
    await userEvent.keyboard('{Escape}')
  }
  expect(screen.queryByRole('button', { name: 'New automation' })).toBeNull()
})

it('stops new runs from the list and asks before deleting the refreshed revision', async () => {
  let state = { revision: 3, published: 1, previousVersion: undefined as number | undefined }
  let deleted = false
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows') return Response.json({ items: deleted ? [] : [{ ...action, ...state }] })
    if (path === 'POST admin/workflows/review/publish') {
      expect(JSON.parse(String(init.body))).toEqual({ revision: 3, published: 1, active: false })
      state = { revision: 4, published: 0, previousVersion: 1 }
      return Response.json({ definition, ...state })
    }
    expect(path).toBe('DELETE admin/workflows/review')
    expect(JSON.parse(String(init.body))).toEqual({ revision: 4, published: 0 })
    deleted = true
    return new Response(null, { status: 204 })
  })
  await click('Unpublish', 'switch')
  expect(await screen.findByRole('switch', { name: 'Resume published version' })).not.toBeChecked()
  await click('Actions · Review album')
  await click('Delete automation', 'menuitem')
  await click('Cancel')
  expect(deleted).toBe(false)
  await click('Actions · Review album')
  await click('Delete automation', 'menuitem')
  await click('Delete automation')
  await waitFor(() => expect(screen.queryByRole('link', { name: action.label })).toBeNull())
  expect(deleted).toBe(true)
})

it('keeps a referenced process visible and explains why deletion was refused', async () => {
  mount(true, path => {
    if (path === 'GET admin/workflows') return Response.json({ items: [{ ...action, revision: 1, published: 1 }] })
    expect(path).toBe('DELETE admin/workflows/review')
    return Response.json({ error: 'record_in_use' }, { status: 409 })
  })
  await click('Actions · Review album')
  await click('Delete automation', 'menuitem')
  await click('Delete automation')
  expect(await screen.findByRole('alert')).toHaveTextContent('Another automation or a pipeline')
  expect(screen.getByRole('link', { name: action.label })).toBeVisible()
})

it('lets a delegate read action settings without draft, launch or publication controls', async () => {
  const settings = { label: 'Review', scope: 'object', object: 'Album', placements: ['button'], button: { label: 'Review items' } }
  const row = { key: 'review', process: 'approve', revision: 1, published: 1, settings }
  mount(false, path => {
    if (path === 'GET admin/workflow-actions') return Response.json({ items: [row] })
    expect(path).toBe('GET admin/workflow-actions/review')
    return Response.json(row)
  }, '/crm/workflow-actions', { canRead: true })
  await screen.findByRole('link', { name: 'Review' })
  for (const name of ['Add action', 'Unpublish']) expect(screen.queryByRole('button', { name })).toBeNull()
  await click('Review', 'link')
  expect(await screen.findByLabelText('Button text')).toHaveValue('Review items')
  for (const name of ['Save', 'Publish', 'Unpublish', 'Run history', 'Launch']) {
    expect(screen.queryByRole('button', { name })).toBeNull()
  }
  expect(screen.queryByRole('link')).toBeNull()
})

it('allows creation of an action without listing or reading other drafts', async () => {
  const fetch = mount(false, () => Response.error(), '/crm/workflow-actions', { canCreate: true })
  await click('Add action')
  await screen.findByRole('button', { name: 'Save' })
  expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

it('lets an action editor save a standalone global command without a graph read or object', async () => {
  const settings = { label: 'Refresh', object: '', scope: 'global', placements: ['button'] }
  const row = { key: 'refresh', revision: 1, published: 0, settings }
  let saved = false
  const fetch = mount(false, (path, init) => {
    if (path === 'GET admin/workflow-actions') return Response.json({ items: saved ? [row] : [] })
    if (path === 'GET admin/workflow-actions/refresh') return Response.json(row)
    expect(path).toBe('PUT admin/workflow-actions/refresh')
    expect(JSON.parse(String(init.body))).toEqual({ revision: 0, settings })
    saved = true
    return Response.json(row)
  }, '/crm/workflow-actions?new=1', { canRead: true, canCreate: true })
  await click('Global action', 'switch')
  for (const name of ['Object', 'Run for']) expect(screen.queryByRole('combobox', { name })).toBeNull()
  fill('Name', 'Refresh')
  fill('Key', 'refresh')
  expect(screen.queryByLabelText('Process key')).toBeNull()
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await click('Refresh', 'link')
  const toggle = await screen.findByRole('switch', { name: 'Global action' })
  expect(toggle).toBeChecked()
  expect(toggle).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(fetch.mock.calls.every(([url]) => url.startsWith('/api/web/admin/workflow-actions'))).toBe(true)
})

it('retries a failed action read inside the dialog opened by the edit URL', async () => {
  let reads = 0
  const row = { key: 'review', process: 'approve', revision: 1, published: 0,
    settings: { object: 'Album', scope: 'object', label: action.label, placements: ['button'] } }
  mount(false, path => {
    if (path === 'GET admin/workflow-actions') return Response.json({ items: [row] })
    expect(path).toBe('GET admin/workflow-actions/review')
    if (++reads === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
    return Response.json(row)
  }, '/crm/workflow-actions?edit=review', { canRead: true })
  const alert = await screen.findByRole('alert')
  expect(screen.getByRole('dialog')).toContainElement(alert)
  await click('Retry')
  const dialog = await screen.findByRole('dialog', { name: action.label })
  expect(within(dialog).getByLabelText('Name')).toBeDisabled()
  await click('Close')
  expect(await screen.findByRole('link', { name: action.label })).toBeVisible()
})

it('applies action settings independently of the active workflow and sibling actions', async () => {
  const settings = { label: 'Review', object: 'Album', scope: 'object', placements: ['button', 'api'], button: { label: 'Review items' } }
  let row = { key: 'review', process: 'process', revision: 1, published: 3, settings }
  const sibling = { ...row, key: 'archive', settings: { ...settings, label: 'Archive', button: { label: 'Archive items' } } }
  const fetch = mount(true, (path, init) => {
    if (path === 'GET admin/workflow-actions') return Response.json({ items: [row, sibling] })
    if (path === 'GET admin/workflow-actions/review') return Response.json(row)
    expect(path).toBe('PUT admin/workflow-actions/review')
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({ revision: 1, process: 'process', settings: { ...settings, button: { label: 'Check items' } } })
    row = { ...row, revision: 2, settings: body.settings }
    return Response.json(row)
  }, '/crm/workflow-actions')
  await click('Review', 'link')
  expect(await screen.findByLabelText('Button text')).toHaveValue('Review items')
  expect(screen.queryByLabelText('Process key')).toBeNull()
  expect(screen.queryByLabelText('Step key')).toBeNull()
  fill('Button text', 'Check items')
  for (const name of ['Publish', 'Unpublish']) expect(screen.queryByRole('button', { name })).toBeNull()
  await click('Save')
  // The editor and the list can both show the save result during navigation.
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await screen.findByText('Action saved')).toBeVisible()
  await screen.findByRole('link', { name: 'Archive' })
  await click('Review', 'link')
  expect(await screen.findByLabelText('Button text')).toHaveValue('Check items')
  expect(fetch.mock.calls.every(([url]) => url.startsWith('/api/web/admin/workflow-actions'))).toBe(true)
})

it('edits the button of an inactive copy without reading or replacing its unfinished trigger', async () => {
  const settings = { label: action.label, scope: 'object', object: 'Album', placements: ['button'] }
  const row = { key: 'review', process: 'review', revision: 1, published: 0, settings }
  const writes: unknown[] = []
  const fetch = mount(true, (path, init) => {
    if (path === 'GET admin/workflow-actions') return Response.json({ items: [row] })
    if (path === 'GET admin/workflow-actions/review') return Response.json(row)
    expect(path).toBe('PUT admin/workflow-actions/review')
    const body = JSON.parse(String(init.body))
    writes.push(body)
    return Response.json({ ...row, settings: body.settings, revision: 2 })
  }, '/crm/workflow-actions?edit=review')
  await screen.findByLabelText('Button text')
  fill('Button text', 'Check items')
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await screen.findByText('Action saved')).toBeVisible()
  expect(writes).toEqual([{ revision: 1, process: 'review', settings: { ...settings, button: { label: 'Check items' } } }])
  expect(fetch.mock.calls.every(([url]) => url.startsWith('/api/web/admin/workflow-actions'))).toBe(true)
})

it('launches an object action in one click without requesting the admin catalog', async () => {
  const fetch = mount(false, (path, init) => {
    if (path === 'GET actions') return Response.json({ items: [action, { ...action, key: 'hidden', label: 'API', placements: ['api'] }] })
    expect(path).toBe('POST actions/review/run')
    expect(new Headers(init.headers).get('Idempotency-Key')).toBeTruthy()
    expect(JSON.parse(String(init.body))).toEqual({})
    return Response.json({ id, version: 1 }, { status: 202 })
  }, '/crm/Album')
  await screen.findByText(action.label)
  expect(screen.queryByText('API')).toBeNull()
  expect(screen.queryByRole('tab', { name: 'Automations' })).toBeNull()
  await click(action.label)
  await screen.findByText('Process started')
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/web/actions', '/api/web/actions/review/run',
  ])
})

it('edits typed workflow collections and distinguishes missing inputs from an explicit empty collection', async () => {
  const fetch = mount(false, (path, init) => {
    if (path === 'GET actions') return Response.json({ items: [{ ...action, parameters: {
      count: { kind: 'integer[]', label: 'Count', required: true },
      notes: { kind: 'text[]', label: 'Notes' }, missing: { kind: 'boolean[]', label: 'Optional' },
    } }] })
    expect(path).toBe('POST actions/review/run')
    expect(JSON.parse(String(init.body))).toEqual({ values: { count: [2, 4], notes: [] } })
    return Response.json({ id, version: 1 })
  }, '/crm/Album')
  await click(action.label)
  fill('Count', '2')
  await click('Add · Count')
  fill('Count', 'bad')
  await click('Run')
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(0)
  fill('Count', '4')
  await click('Send empty collection · Notes', 'checkbox')
  await click('Run')
  await screen.findByText('Process started')
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(1)
})

it('uses the shared currency choices for a manually launched workflow', async () => {
  mount(false, (path, init) => {
    if (path === 'GET actions') return Response.json({ items: [{ ...action, parameters: {
      price: { kind: 'json', component: 'currency', label: 'Price' },
    } }] })
    expect(path).toBe('POST actions/review/run')
    expect(JSON.parse(String(init.body))).toEqual({ values: { price: { value: '12.34', currency: 'EUR' } } })
    return Response.json({ id, version: 1 })
  }, '/crm/Album', {}, { availableCurrencies: ['USD', 'EUR'], defaultCurrency: 'EUR' })
  await click(action.label)
  const unit = await screen.findByRole('combobox', { name: 'Currency' })
  expect(unit).toHaveTextContent('€')
  await userEvent.click(unit)
  expect(screen.getAllByRole('option')).toHaveLength(2)
  await userEvent.keyboard('{Escape}')
  fill('Price', '12.34')
  await click('Run')
  await screen.findByText('Process started')
})

it('uses the workspace time zone for workflow prompts and rejects a missing daylight-saving hour', async () => {
  const fetch = mount(false, (path, init) => {
    if (path === 'GET actions') return Response.json({ items: [{ ...action, parameters: {
      when: { kind: 'datetime', label: 'When', required: true },
    } }] })
    expect(path).toBe('POST actions/review/run')
    expect(JSON.parse(String(init.body))).toEqual({ values: { when: '2027-03-28T01:30:00.000Z' } })
    return Response.json({ id, version: 1 })
  }, '/crm/Album')
  await click(action.label)
  const field = await screen.findByRole('textbox', { name: /^When/ })
  await userEvent.type(field, '032820270230')
  await click('Run')
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(0)
  await userEvent.clear(field)
  await userEvent.type(field, '032820270330')
  await click('Run')
  await screen.findByText('Process started')
})

it('uses a published button and the selected record rather than a draft definition', async () => {
  const fetch = mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 2, published: 1, definition })
    if (path === 'GET actions') return Response.json({ items: [{
      ...action, scope: 'record', button: { label: 'Check album', color: 'teal', variant: 'solid', icon: 'check', iconOnly: true },
    }] })
    if (path === 'GET records/Album/schema') return Response.json({ object: 'Album', revision: 'r', maxHops: 1,
      titleField: 'albumTitle', fields: { albumTitle: { type: 'short_text', create: true, update: true,
        multiple: false, attributes: [{ key: 'albumTitle', kind: 'text', role: 'value', sortable: true }] } } })
    if (path === 'POST records/Album/query') return Response.json({ items: [{ id: record, version: 1, values: { albumTitle: 'Spring' } }] })
    expect(path).toBe('POST actions/review/run')
    expect(JSON.parse(String(init.body))).toEqual({ id: record })
    return Response.json({ id, version: 1 })
  }, '/crm/workflows/review')
  await click('Run active version')
  expect(await screen.findByRole('dialog', { name: action.label })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
  await userEvent.click(screen.getByRole('combobox', { name: 'Record' }))
  await click('Spring', 'option')
  await click('Run')
  await screen.findByText('Process started')
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(1)
})

it('saves references and native literals from the shared expression fields on an update command', async () => {
  const command = {
    op: 'update', object: 'Album', id: { ref: 'context.id' }, version: { literal: 1 },
    values: { name: { literal: 'Old' }, price: { literal: 2 }, active: { literal: false }, kind: { literal: 'album' } },
  }
  const body = { ...definition, scope: 'record', start: 'update', nodes: { update: { kind: 'command', commands: [command] } } }
  const field = (key: string, label: string, type: string, kind: string, options?: string[]) => ({
    type, create: true, update: true, multiple: false, settings: { label, options },
    attributes: [{ key, role: 'value', kind, sortable: true }],
  })
  const saved: object[] = []
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 0, definition: body })
    if (path === 'GET records/Album/schema') return Response.json({ object: 'Album', revision: 'v1', maxHops: 1,
      fields: { name: field('name', 'Album name', 'short_text', 'text'), price: field('price', 'Price', 'decimal', 'decimal'),
        active: field('active', 'Available', 'boolean', 'boolean'), kind: field('kind', 'Format', 'enum', 'text', ['album', 'single']) } })
    expect(path).toBe('PUT admin/workflows/review')
    const { definition: draft } = JSON.parse(String(init.body))
    saved.push(draft.nodes.update.commands)
    return Response.json({ revision: 2, published: 0, definition: draft })
  }, '/crm/workflows/review')
  await screen.findByRole('textbox', { name: 'Album name' })
  expect(screen.getByRole('combobox', { name: 'Record' })).toHaveValue('Record ID')
  fill('Version', '3')
  fill('Album name', '0001')
  fill('Price', '4.5')
  await click('Available', 'combobox')
  await click('Yes', 'option')
  await click('Format', 'combobox')
  await click('single', 'option')
  await click('Save')
  await screen.findByText('Draft saved')
  expect(saved).toEqual([[{ ...command, version: { literal: 3 }, values: {
    name: { literal: '0001' }, price: { literal: 4.5 }, active: { literal: true }, kind: { literal: 'single' },
  } }]])
})

it('saves action appearance and human step instructions with the selected user ID', async () => {
  let saved = false
  const body = { ...definition, start: 'decide', nodes: { end: definition.nodes.end,
    decide: { kind: 'approval', next: 'end', else: 'end', assignee: { ref: 'context.actor' } } } }
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, published: 0, definition: body })
    if (path === 'GET records/Task/schema') return Response.json({ object: 'Task', revision: 'r', maxHops: 1, fields: {} })
    if (path === 'GET expressions/functions') return Response.json({ functions: [] })
    if (path === 'GET records/User/schema') return Response.json({ object: 'User', revision: 'r', maxHops: 1,
      titleField: 'name', fields: { name: { type: 'short_text', create: true, update: true,
        multiple: false, attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] } } })
    if (path === 'POST records/User/query') return Response.json({ items: [{ id: record, version: 1, values: { name: 'Alex' } }] })
    expect(path).toBe('PUT admin/workflows/review')
    const data = JSON.parse(String(init.body))
    expect(data.revision).toBe(1)
    expect(data.definition.button).toMatchObject({ label: 'Check', position: -3, variant: 'solid' })
    expect(data.definition.nodes.decide).toMatchObject({
      assignee: { literal: record }, task: { title: 'Review', description: 'Review terms', approve: 'Accept', reject: 'Return' },
    })
    saved = true
    return Response.json({ revision: 2, published: 0, definition: data.definition })
  }, '/crm/workflows/review')
  await screen.findByRole('tab', { name: 'Step settings' })
  expect(screen.queryByRole('tab', { name: 'Process settings' })).toBeNull()
  expect(screen.queryByRole('tab', { name: 'Trigger settings' })).toBeNull()
  fireEvent.click(await screen.findByLabelText('Trigger · Action'))
  await screen.findByRole('tab', { name: 'Trigger settings' })
  expect(screen.queryByRole('tab', { name: 'Step settings' })).toBeNull()
  const appearance = await screen.findByRole('button', { name: 'Action button' })
  expect(appearance).toHaveAttribute('aria-expanded', 'false')
  await userEvent.click(appearance)
  fill('Button text', 'Check')
  fill('Position', '-3')
  await click('Button appearance', 'combobox')
  await click('Solid', 'option')
  await userEvent.click(appearance)
  await userEvent.click(appearance)
  expect(screen.getByLabelText('Button text')).toHaveValue('Check')
  fireEvent.click(await screen.findByLabelText('Approval', { selector: '.react-flow__node' }))
  await click('Task template')
  await screen.findByRole('dialog', { name: 'Task template' })
  fill('Task title', 'Review')
  fill('Action text', 'Review terms')
  fill('Approve label', 'Accept')
  fill('Reject label', 'Return')
  expect(screen.getByRole('combobox', { name: 'Assigned user' })).toHaveValue('Run initiator')
  await click('Clear')
  await userEvent.click(screen.getByRole('combobox', { name: 'Assigned user' }))
  await click('Alex', 'option')
  await click('Apply')
  await click('Task template')
  expect(await screen.findByLabelText('Task title')).toHaveValue('Review')
  await click('Apply')
  await click('Save')
  await screen.findByText('Draft saved')
  expect(saved).toBe(true)
})

it('shows the initiator in administrator history but offers no controls for another account’s failed run', async () => {
  const { canControl: _, ...foreign } = run
  const failed = { ...foreign, actorLabel: 'Order import', status: 'failed', nodeLabel: 'Post invoice' }
  mount(true, path => {
    if (path === 'GET admin/workflows') return Response.json({ items: [] })
    if (path === 'GET workflow-runs') return Response.json({ items: [failed] })
    expect(path).toBe('GET workflow-runs/' + run.id)
    return Response.json({ ...failed, history: [{ node: 'post', nodeLabel: 'Post invoice', iteration: 1, at: run.createdAt, status: 'failed' }] })
  })
  await click('Run history', 'tab')
  expect(await screen.findByText('Run initiator · Order import')).toBeVisible()
  await click('Details')
  expect(await screen.findByText('Post invoice · Iteration 1')).toBeVisible()
  expect(screen.getByText('Run initiator · Order import')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Retry failed step' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Cancel process' })).toBeNull()
})

it('filters personal history by a retired process across pages without requesting the draft catalog', async () => {
  const retired = { ...run, process: 'retired', processLabel: 'Former process', nodeLabel: 'Review' }
  const other = { ...run, id: record, processLabel: 'Other process' }
  const fetch = mount(false, path => {
    if (path === 'GET workflow-runs') return Response.json({ items: [retired, other] })
    if (path === 'GET workflow-runs?process=retired') return Response.json({ items: [retired], nextCursor: id })
    expect(path).toBe('GET workflow-runs?process=retired&cursor=' + id)
    return Response.json({ items: [{ ...retired, id: record, version: 2 }] })
  }, '/crm/workflows?tab=history')
  await screen.findByText(/Other process ·/)
  await click('Automation', 'combobox')
  await click('Former process', 'option')
  await click('Load more')
  await screen.findByText('Former process · Version 2 · Review')
  expect(screen.queryByText(/Other process ·/)).toBeNull()
  await click('Automation', 'combobox')
  await click('All automations', 'option')
  await screen.findByText(/Other process ·/)
  expect(fetch.mock.calls.every(([url]) => url.startsWith('/api/web/workflow-runs'))).toBe(true)
})

it('pages personal history, distinguishes uncertain delivery and retries the failed run', async () => {
  let retried = false
  const retired = { ...run, id: record, process: 'unlisted', processLabel: 'Previous automation', nodeLabel: 'Confirm delivery' }
  mount(false, path => {
    if (path === 'GET workflow-runs') return Response.json({ items: [run], nextCursor: id })
    if (path === 'GET workflow-runs?cursor=' + id) return Response.json({ items: [retired] })
    if (path === 'GET workflow-runs/' + record) return Response.json({
      ...retired, status: retried ? 'running' : 'failed',
      history: [{ node: 'send', nodeLabel: 'Send to courier', iteration: 2, status: 'unknown', delivery: 'delivery-3', at: run.createdAt }],
    })
    expect(path).toBe('POST workflow-runs/' + record + '/retry')
    retried = true
    return new Response(null, { status: 204 })
  })
  await click('Run history', 'tab')
  await click('Load more')
  const row = await screen.findByText('Previous automation · Version 1 · Confirm delivery')
  expect(screen.queryByText(/unlisted/)).toBeNull()
  await userEvent.click(within(row.parentElement!).getByRole('button', { name: 'Details' }))
  expect(await screen.findByText('Delivery unconfirmed')).toBeVisible()
  expect(screen.getByText('Send to courier · Iteration 2')).toBeVisible()
  const technical = screen.getByRole('button', { name: 'Technical details' })
  expect(technical).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByText(/delivery-3/)).not.toBeVisible()
  await userEvent.click(technical)
  expect(screen.getByText(/delivery-3/)).toBeVisible()
  await userEvent.click(technical)
  expect(screen.getByText(/delivery-3/)).not.toBeVisible()
  await click('Retry failed step')
  await screen.findByText(/Running/)
  expect(retried).toBe(true)
})

it('cancels the root run only after confirmation and preserves the history of completed steps', async () => {
  let cancelled = false
  mount(false, (path, init) => {
    if (path === 'GET workflow-runs') return Response.json({ items: [run] })
    if (path === 'GET workflow-runs/' + id) return Response.json({
      ...run, status: cancelled ? 'cancelled' : 'waiting', recordId: record, recordLabel: 'Spring release',
      history: [
        ...Array.from({ length: 50 }, (_, index) => ({ node: 'step' + index, nodeLabel: 'Review ' + index, iteration: index, status: 'completed', at: run.createdAt })),
        { node: 'nested', child: record, iteration: 2, status: 'waiting', at: run.createdAt },
      ],
    })
    if (path === 'GET workflow-runs/' + record) return Response.json({ ...run, id: record, parent: id, history: [] })
    expect(path).toBe('POST workflow-runs/' + id + '/cancel')
    expect(init.body).toBeUndefined()
    cancelled = true
    return new Response(null, { status: 204 })
  })
  await click('Run history', 'tab')
  await click('Details')
  await click('Open child process')
  await screen.findByRole('button', { name: 'Parent process' })
  expect(screen.queryByRole('button', { name: 'Cancel process' })).toBeNull()
  await click('Parent process')
  await screen.findByRole('button', { name: 'Open child process' })
  await click('Cancel process')
  expect(cancelled).toBe(false)
  await click('Cancel')
  expect(cancelled).toBe(false)
  await click('Cancel process')
  await click('Confirm')
  await screen.findByText(/Canceled/)
  expect(screen.queryByRole('button', { name: 'Cancel process' })).toBeNull()
  expect(screen.getByRole('link', { name: 'Spring release' })).toHaveAttribute('href', '/crm/Album/record/' + record)
  expect(screen.queryByText(/^Review 0 ·/)).toBeNull()
  await click('Earlier steps')
  expect(screen.getByText(/^Review 0 ·/)).toBeVisible()
})

it('preserves the history on a refused cancellation and waits for refresh before offering controls again', async () => {
  let attempts = 0
  mount(false, path => {
    if (path === 'GET workflow-runs') return Response.json({ items: [run] })
    if (path === 'GET workflow-runs/' + id) return Response.json({ ...run, status: 'waiting',
      history: [{ node: 'dispatch', nodeKind: 'command', iteration: 2, at: run.createdAt, status: 'completed' }] })
    expect(path).toBe('POST workflow-runs/' + id + '/cancel')
    attempts++
    return Response.json({ error: 'forbidden' }, { status: 403 })
  })
  await click('Run history', 'tab')
  await click('Details')
  await click('Cancel process')
  await click('Confirm')
  await screen.findByRole('alert')
  expect(screen.getByText(/^Record action ·/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Cancel process' })).toBeNull()
  expect(attempts).toBe(1)
})

it('keeps the pending steps of other people out of delegated automation settings, including direct links', async () => {
  const fetch = mount(false, path => {
    expect(path).toBe('GET admin/workflows')
    return Response.json({ items: [{ ...action, revision: 1, published: 1 }] })
  }, '/crm/workflows?tab=pending', { canRead: true })
  await screen.findByRole('link', { name: action.label })
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Automations', 'Run history'])
  expect(screen.getByRole('tab', { name: 'Automations' })).toHaveAttribute('aria-selected', 'true')
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/admin/workflows'])
})

it('lists assigned steps with their pinned version and loads further assignees without opening any forms', async () => {
  const approval = { id, process: 'quote', processLabel: 'Release quote', version: 1, node: 'confirm', nodeKind: 'approval',
    nodeLabel: 'Check price', assigneeLabel: 'Ira' }
  const fetch = mount(true, path => {
    if (path === 'GET admin/workflow-assignments') return Response.json({ items: [approval], nextCursor: 'next' })
    expect(path).toBe('GET admin/workflow-assignments?cursor=next')
    return Response.json({ items: [{ ...approval, id: record, node: 'details', nodeKind: 'form', nodeLabel: undefined, assigneeLabel: 'Max' }] })
  }, '/crm/workflows?tab=pending')
  const table = within(await screen.findByRole('table', { name: 'Awaiting responses' }))
  expect(table.getByRole('row', { name: /Check price/ })).toHaveTextContent(/Release quote · Version 1.*Ira/)
  const pages = screen.getByRole('navigation', { name: 'Record pages' })
  expect(pages).not.toHaveTextContent('Total records')
  await click('Load more')
  expect(await table.findByRole('row', { name: /Max/ })).toHaveTextContent('Request input')
  expect(pages).toHaveTextContent('Total records 2')
  expect(table.getAllByRole('row')).toHaveLength(3)
  expect(table.queryByRole('button')).toBeNull()
  expect(fetch.mock.calls).toHaveLength(2)
})

it('extends an existing event with an independent condition and hides change settings on a button', async () => {
  const trigger = { events: ['update'], fields: ['name'], filter: { field: 'name', op: 'eq', value: 'Paid' } }
  const draft = { label: 'Payment', scope: 'record', object: 'Album', trigger, start: '', nodes: {} }
  let stored: unknown
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json({ revision: 1, definition: draft, published: 0 })
    if (path === 'GET admin/workflows') return Response.json({ items: [] })
    if (path === 'GET records/Album/schema') return Response.json({ object: 'Album', revision: 'r1', maxHops: 1,
      assigneeField: 'owner', fields: {
        name: { type: 'short_text', create: true, update: true, multiple: false,
          attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true, operators: ['eq'] }] },
        owner: { type: 'relation', create: true, update: true, multiple: false, targets: ['User'], attributes: [] },
      } })
    expect(path).toBe('PUT admin/workflows/review')
    const next = JSON.parse(String(init.body)).definition
    stored = next.trigger
    return Response.json({ revision: 2, published: 0, definition: next })
  }, '/crm/workflows/review')
  await click('Trigger type', 'combobox')
  await click('Record conditions', 'option')
  expect(screen.getByRole('button', { name: 'After change' })).toHaveAttribute('aria-pressed', 'true')
  await click('Add condition')
  await userEvent.click(within(screen.getByRole('region', { name: 'Condition 2' })).getByRole('combobox', { name: 'Record event' }))
  await click('Responsible user assigned', 'option')
  await click('Save')
  await screen.findByText('Draft saved')
  expect(stored).toEqual({ conditions: [trigger, { events: ['assigned'] }] })
  await click('Trigger type', 'combobox')
  await click('Action', 'option')
  expect(screen.queryByText('Tracked fields')).toBeNull()
  expect(screen.queryByText('Before change')).toBeNull()
  expect(screen.queryByText('Add condition')).toBeNull()
})

it('publishes a historical copy atomically without withdrawing the current version', async () => {
  const writes: unknown[] = []
  const current = { revision: 4, published: 4, workingVersion: 2, activeVersion: 2, versions: [2, 1], definition }
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json(current)
    if (path === 'GET admin/workflows/review?version=1') return Response.json({ ...current, definition: { ...definition, label: 'Original' } })
    if (init.method === 'GET') return Response.json({ items: [] })
    writes.push([path, JSON.parse(String(init.body))])
    return new Response(null, { status: 409 })
  }, '/crm/workflows/review')
  await click('Versions', 'tab')
  await click('Version 1')
  await screen.findByRole('heading', { name: 'Original' })
  fill('Seconds', '75')
  await click('Publish')
  await waitFor(() => expect(writes).toEqual([['POST admin/workflows/review/publish', {
    revision: 4, published: 4, active: true, fromVersion: 1,
    definition: { ...definition, label: 'Original', nodes: { ...definition.nodes, later: { ...definition.nodes.later, seconds: 75 } } },
  }]]))
  expect(screen.getByRole('heading', { name: 'Original' })).toBeVisible()
})

it('reconciles explicit withdrawal after a lost response and saves the confirmed revision', async () => {
  let stopped = false
  const saves: number[] = []
  mount(true, (path, init) => {
    if (path === 'GET admin/workflows/review') return Response.json(stopped
      ? { revision: 6, published: 0, previousVersion: 4, workingVersion: 3, definition }
      : { revision: 5, published: 4, workingVersion: 3, definition })
    if (path === 'GET actions') return Response.json({ items: [] })
    if (path === 'POST admin/workflows/review/publish') {
      stopped = true
      throw new TypeError('lost')
    }
    if (path === 'PUT admin/workflows/review') {
      const body = JSON.parse(String(init.body))
      saves.push(body.revision)
      return Response.json({ revision: 7, published: 0, definition: body.definition })
    }
    throw new Error(path)
  }, '/crm/workflows/review')
  await click('Unpublish')
  await click('Confirm')
  await screen.findByText(/New runs disabled/)
  fill('Seconds', '89')
  await click('Save')
  await waitFor(() => expect(saves).toEqual([6]))
})
