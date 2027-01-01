import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { useIdentitySlots } from './Identity'
import type { FieldSummary, Grant } from './builder-model'

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const userId = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
const roleId = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const revision = '4'.repeat(64)
const definition = {
  objects: { ownerField: 'createdBy', actions: {
    create: 'none', read: 'all', update: 'own', delete: 'none', assign: 'all', relate: 'all',
    read_feed: 'own', comment: 'all', attach: 'all', protected_fields: 'none',
  } },
  settings: {
    schema: { read: true, update: false }, automation: { read: true, update: false },
    integrations: { read: true, update: false, denyRead: ['outgoing'] },
    access: { read: true, update: false, denyRead: ['users'] }, system: { read: false, update: false },
  },
  admin: {
    users: { read: false }, roles: { read: true }, sharedFilters: { update: false },
    audit: { read: false }, automations: { read: true, create: false, update: false },
    webhooks: { update: false }, triggers: { update: false }, jobs: { create: false, update: false },
    metadata: { read: true, update: false }, crm: { read: true }, tasks: { read: true },
    actions: { read: true, create: false, update: false }, apiKeys: { read: true, create: false, update: false },
  }, files: { logs: { read: false, create: false, delete: false }, backups: { read: false, create: true, delete: false } },
}
const catalog = { revision, items: ['Role', 'User', 'Group'].map(object => ({
  object, navigation: false, actions: ['read', 'update'],
})) }
const members = { type: 'relation_many', create: true, update: true, multiple: true, attributes: [] }
const role = { id, version: 3, values: { name: 'Report editors', key: 'report_editor' } }
const user = { id: userId, version: 7, values: { name: 'Jordan', login: 'jordan' } }
const group = { id, version: 9, values: { name: 'Team' } }

afterEach(() => vi.unstubAllGlobals())

function mount(object: 'Role' | 'Group' | 'User', respond: (url: string, init: RequestInit) => Response,
  subject = 'admin', rights = { admin: true, canReadRoles: false }, selectedRole = role) {
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    if (url === '/api/web/records') return Response.json(catalog)
    if (url.endsWith('Group/schema')) return Response.json({ object: 'Group', revision, maxHops: 1, fields: {
      users: { ...members, targets: ['User'] }, roles: { ...members, targets: ['Role'] },
    } })
    return respond(url, init)
  })
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: subject })
  function IdentityActions() {
    const { dialog, slots } = useIdentitySlots({
      dark: false, csrfToken: 'csrf', disabled: false, ...rights,
      schema: { object, revision, fields: {}, maxHops: 1 }, row: object === 'Role' ? selectedRole : object === 'Group' ? group : user,
    })
    return <>{slots.map(slot => <div key={slot.commands[0].id}>{slot.control}</div>)}{dialog}</>
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <IdentityActions />
  </QueryClientProvider></I18nProvider>)
  return Object.assign(calls, { client })
}

const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))

it('holds settings and both module switches until one revision-bound save', async () => {
  const calls = mount('Role', (_url, init) => init.method === 'GET'
    ? Response.json({ revision, roleId: id, definition, policies: {} }) : new Response(null, { status: 204 }))
  await click('Configure')
  expect((await screen.findAllByRole('tab')).map(tab => tab.getAttribute('aria-label'))).toEqual(['Settings', 'CRM', 'Tasks'])
  expect(screen.queryByRole('switch')).toBeNull()
  const settings = screen.getByRole('table', { name: 'Settings' })
  expect(within(settings).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Section', 'View', 'Edit'])
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByText('Backups')).toBeNull()
  const choose = async (name: string, value: string) => {
    await userEvent.click(screen.getByRole('combobox', { name }))
    await userEvent.click(await screen.findByRole('option', { name: value }))
  }
  const transfers = screen.getByRole('table', { name: 'File transfers via API' })
  expect(within(transfers).getByRole('combobox', { name: 'Upload · Backup files' })).toHaveTextContent('Yes')
  await choose('Upload · Backup files', 'No')
  expect(within(transfers).getByRole('combobox', { name: 'Download · Backup files' })).toHaveTextContent('No')
  await click('Integrations')
  expect(screen.getByRole('combobox', { name: 'View · API' })).toHaveTextContent('Same as section')
  expect(screen.queryByRole('combobox', { name: 'Edit · API' })).toBeNull()
  await choose('Edit · Integrations', 'Yes')
  await choose('Edit · API', 'No')
  await choose('View · Integrations', 'No')
  expect(screen.queryByRole('combobox', { name: 'Edit · Integrations' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'View · API' })).toBeNull()
  await choose('View · Integrations', 'Yes')
  await choose('Edit · Integrations', 'Yes')
  expect(screen.getByRole('combobox', { name: 'Edit · API' })).toHaveTextContent('No')
  expect(screen.getByRole('combobox', { name: 'View · Outgoing webhooks' })).toHaveTextContent('No')
  expect(screen.queryByRole('combobox', { name: 'Edit · Outgoing webhooks' })).toBeNull()
  await choose('View · Outgoing webhooks', 'Same as section')
  await click('Users and access')
  expect(screen.queryByRole('combobox', { name: /^Edit · (Users|Groups|Roles)/ })).toBeNull()
  await choose('View · Users', 'Same as section')
  await choose('View · Roles', 'No')
  await choose('Edit · Shared filters', 'Yes')
  for (const tab of ['CRM', 'Tasks']) {
    await userEvent.click(screen.getByRole('tab', { name: tab }))
    const toggle = await screen.findByRole('switch', { name: tab === 'CRM' ? 'CRM access' : 'Task workspace access' })
    expect(toggle).toBeChecked()
    await userEvent.click(toggle)
  }
  await userEvent.click(screen.getByRole('tab', { name: 'CRM' }))
  expect(screen.getByRole('switch')).not.toBeChecked()
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(0)
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes).toHaveLength(1)
  const [url, init] = writes[0]
  expect(url).toBe('/api/web/admin/acl/roles/report_editor')
  expect(JSON.parse(String(init.body))).toEqual({ revision, definition: { ...definition,
    files: { ...definition.files, backups: { read: false, create: false, delete: false } },
    admin: { ...definition.admin, crm: { read: false }, tasks: { read: false }, sharedFilters: { update: true } },
    settings: { ...definition.settings, access: { read: true, update: false, denyRead: ['roles'] },
      integrations: { read: true, update: true, denyUpdate: ['apiKeys'] } } } })
})

it('refreshes a clean role and keeps an edited version separate after another publication', async () => {
  let current = { revision, definition }
  const { client } = mount('Role', (_, init) => {
    if (init.method === 'GET') return Response.json({ ...current, roleId: id, policies: {} })
    const body = JSON.parse(String(init.body))
    if (body.revision !== current.revision) return new Response(null, { status: 409 })
    current = body
    return new Response(null, { status: 204 })
  })
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'CRM' }))
  const toggle = await screen.findByRole('switch', { name: 'CRM access' })
  expect(toggle).toBeChecked()
  current = { revision: '5'.repeat(64), definition: { ...definition, admin: { ...definition.admin, crm: { read: false } } } }
  await client.invalidateQueries()
  await waitFor(() => expect(toggle).not.toBeChecked())
  await userEvent.click(toggle)
  current = { revision: '6'.repeat(64), definition: { ...current.definition, admin: { ...current.definition.admin, tasks: { read: false } } } }
  await client.invalidateQueries()
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(toggle).toBeChecked()
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(current.definition.admin).toEqual({ ...definition.admin, crm: { read: true }, tasks: { read: false } })
})

const reader = { admin: false, canReadRoles: true }

it('pairs directory visibility with record reading and leaves account changes to administrators', async () => {
  mount('Role', url => url.endsWith('/metadata') ? Response.json({
    revision, relationTargets: [], fieldTypes: [], objects: [],
  }) : Response.json({ revision, definition, roleId: id, policies: {
    User: { availableScopes: ['all', 'own'], grants: [{ roleId: id, action: 'read', scope: 'all' }] },
    Group: { availableScopes: ['all', 'own'], grants: [] },
  } }))
  await click('Configure')
  await click('Users and access')
  expect(screen.getByText(/To open a directory/)).toBeVisible()
  const table = await screen.findByRole('table', { name: 'Role permissions' })
  expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Object', 'Read', 'Private fields'])
  expect(within(table).getAllByRole('combobox', { name: /^Read · / })).toHaveLength(2)
})

it('reads the selected role only without requesting the metadata manager or editable object policies', async () => {
  const calls = mount('Role', () => Response.json({
    revision, definition, roleId: id, policies: {
      Invoice: { ownerField: 'assignedUser', availableScopes: ['all', 'own'], grants: [
        { roleId: id, action: 'read', scope: 'all', fields: ['name'], fieldAccess: { cost: 'group' },
          attributeAccess: { costCurrency: 'none' } },
        { roleId: id, action: 'read', scope: 'group', fields: [] },
      ] },
      Task: { availableScopes: ['all', 'own'], grants: [] },
    },
  }), userId, reader)
  expect(screen.queryByRole('button', { name: 'Copy role' })).toBeNull()
  await click('Configure')
  await click('Users and access')
  expect(screen.getByRole('row', { name: /^Roles/ })).toHaveTextContent('Yes')
  expect(screen.getByRole('row', { name: /^Users No/ })).toHaveTextContent('No')
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'CRM' }))
  expect(screen.getByRole('switch')).toBeChecked()
  expect(screen.getByRole('rowheader', { name: /Invoice/ })).toBeVisible()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.getByText(/Field access · name.*cost · Own records.*costCurrency · No access/)).toHaveTextContent(
    /Own records.*Field access · No access/)
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
  expect(screen.queryByText(/costCurrency/)).toBeNull()
  expect(calls.mock.calls.map(([url, init]) => [url, init.method])).toEqual([['/api/web/admin/acl/roles/report_editor', 'GET']])
})

it('copies General without submitting its members and opens the new editable permissions', async () => {
  const general = { ...role, values: { key: 'general', name: 'General', users: [{ id: userId }] } }
  const calls = mount('Role', (_url, init) => init.method === 'POST'
    ? Response.json({ id: roleId }, { status: 201 })
    : Response.json({ revision, definition, roleId, policies: {} }), 'admin', { admin: true, canReadRoles: true }, general)
  await click('Copy role')
  await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Reviewers')
  await userEvent.type(screen.getByRole('textbox', { name: 'Role key' }), 'reviewers')
  await click('Create copy')
  expect(await screen.findByRole('dialog', { name: 'Role permissions · Reviewers' })).toBeVisible()
  expect(await screen.findByRole('combobox', { name: 'Download · Logs' })).toBeEnabled()
  expect(calls.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ['/api/web/admin/acl/roles/general/copy', 'POST'], ['/api/web/admin/acl/roles/reviewers', 'GET'],
  ])
  expect(JSON.parse(String(calls.mock.calls[0][1].body))).toEqual({ revision, key: 'reviewers', name: 'Reviewers' })
})

it.each(['general', 'reserved'])('keeps protected role %s read-only for administrators', async key => {
  const general = { ...role, values: { key, name: 'General' } }
  mount('Role', url => url.endsWith('/metadata') ? Response.json({
    revision, relationTargets: [], fieldTypes: [], objects: [{
      key: 'Invoice', open: true, addFields: true, addRelations: true,
      properties: [{ path: '/settings/label', editable: true, value: 'Sales invoice' }],
    }],
  }) : Response.json({ revision, definition, roleId: id, protected: true, policies: {
    Invoice: { availableScopes: ['all', 'own'], grants: [{ roleId: id, action: 'read', scope: 'all' }] },
  } }), 'admin', { admin: true, canReadRoles: true }, general)
  await click('Configure')
  expect(await screen.findByRole('row', { name: /^Logs/ })).toHaveTextContent('No')
  expect(screen.queryByRole('combobox')).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'CRM' }))
  expect(await screen.findByRole('row', { name: /Sales invoice/ })).toHaveTextContent('All')
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
})

it('rejects delegated policies containing another role', async () => {
  mount('Role', () => Response.json({ revision, definition, roleId: id, policies: {
    Task: { availableScopes: ['all', 'own'], grants: [{ roleId, action: 'read', scope: 'all' }] },
  } }), userId, reader)
  await click('Configure')
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('shows existing members without candidate lookups or write actions for a role reader', async () => {
  const calls = mount('Group', () => Response.json({ ...group, values: { users: [
    { id: userId, name: 'Jordan', canOpen: true },
  ] } }), userId, reader)
  await click('Members and roles')
  expect(await screen.findByText('Jordan')).toBeVisible()
  expect(screen.queryByRole('button', { name: /Assign|Remove/ })).toBeNull()
  expect(calls.mock.calls.every(([url, init]) => init.method === 'GET' && !url.includes('capabilities'))).toBe(true)
})

it.each([true, false])('keeps account actions administrator-only and gates user memberships with roles.read = %s', canReadRoles => {
  mount('User', () => Response.json({}), roleId, { admin: false, canReadRoles })
  expect(screen.queryByRole('button', { name: 'Accounts' })).toBeNull()
  expect(!!screen.queryByRole('button', { name: 'Roles and groups' })).toBe(canReadRoles)
})

it.each([409, 503])('keeps permission edits on HTTP %s and asks before leaving', async status => {
  const calls = mount('Role', (_url, init) => init.method === 'GET'
    ? Response.json({ revision, definition, roleId: id, policies: {} }) : new Response(null, { status }))
  await click('Configure')
  await userEvent.click(await screen.findByRole('combobox', { name: 'Download · Logs' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Yes' }))
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(status === 409 ? /data has changed/ : /Service unavailable. Check the result when the service recovers./)
  const save = screen.getByRole('button', { name: 'Save' })
  if (status === 409) expect(save).toBeDisabled()
  else expect(save).toBeEnabled()
  expect(screen.getByRole('combobox', { name: 'Download · Logs' })).toHaveTextContent('Yes')
  await click('Back')
  await screen.findByRole('alertdialog', { name: status === 409 ? 'Discard changes?' : 'Save changes?' })
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('combobox', { name: 'Download · Logs' })).toHaveTextContent('Yes')
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
})

it('saves only edited objects for the selected role, keeping field exceptions and module edits across tabs', async () => {
  const other = { roleId: id, action: 'update', scope: 'all', fieldAccess: { cost: 'own' }, attributeAccess: { costCurrency: 'none' } }
  const dormant = { roleId: id, action: 'comment', scope: 'group' }
  const access = { availableScopes: ['all', 'own'], grants: [] }
  const calls = mount('Role', (url, init) => {
    if (url.endsWith('/metadata')) return Response.json({ revision, objects: ['Invoice', 'Task', 'Delivery'].map(key => ({
      key, open: true, addFields: true, addRelations: true,
    })), relationTargets: [], fieldTypes: [] })
    return init.method === 'GET' ? Response.json({ revision, definition, roleId: id, policies: {
      Invoice: { ...access, grants: [other, dormant] }, Task: access, Delivery: access,
    } }) : new Response(null, { status: 204 })
  })
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'CRM' }))
  await userEvent.click(screen.getByRole('switch'))
  const table = await screen.findByRole('table')
  expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual([
    'Object', 'Read', 'Create', 'Edit', 'Delete', 'Link', 'Assign', 'Feed', 'Comments', 'Attachments', 'Private fields',
  ])
  expect(within(table).getAllByRole('rowheader').map(header => header.textContent)).toEqual(['Delivery', 'Invoice'])
  const invoice = within(screen.getByRole('row', { name: /Invoice/ }))
  expect(invoice.queryByRole('combobox', { name: /Assign/ })).toBeNull()
  expect(invoice.getAllByRole('combobox')).toHaveLength(1)
  await userEvent.click(invoice.getByRole('combobox', { name: /Read/ }))
  expect(screen.queryByRole('option', { name: 'Group' })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'Own' }))
  expect(invoice.getByRole('combobox', { name: /Comments/ })).toHaveTextContent('Own')
  expect(invoice.getByRole('combobox', { name: /Edit/ })).toHaveTextContent('Own')
  await userEvent.click(invoice.getByRole('combobox', { name: /Create/ }))
  expect((await screen.findAllByRole('option')).map(item => item.textContent)).toEqual(['No', 'Yes'])
  await userEvent.click(screen.getByRole('option', { name: 'Yes' }))
  await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
  await userEvent.click(await screen.findByRole('combobox', { name: 'Read · Task' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Own' }))
  await userEvent.click(screen.getByRole('tab', { name: 'CRM' }))
  expect(await screen.findByRole('combobox', { name: 'Read · Invoice' })).toHaveTextContent('Own')
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(0)
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes).toHaveLength(1)
  const [url, init] = writes[0]
  expect(url).toBe('/api/web/admin/acl/roles/report_editor')
  const own = { roleId: id, action: 'read', scope: 'own' }
  expect(JSON.parse(String(init.body))).toEqual({ revision, policies: { Invoice: [other, dormant, own, { roleId: id, action: 'create', scope: 'all' }], Task: [own] },
    definition: { ...definition, admin: { ...definition.admin, crm: { read: false } } } })
  expect(calls.mock.calls.some(([url]) => url.endsWith('/Role/query'))).toBe(false)
})

it('edits task management separately from task fields, restores legacy restrictions and keeps bookings unchanged', async () => {
  const read = { roleId: id, action: 'read', scope: 'all' }
  const update = { roleId: id, action: 'update', scope: 'own', attributeAccess: { name: 'none' } }
  const objects = ['TaskList', 'TaskFolder', 'TaskBoard', 'TaskStage', 'TaskType', 'PlanningResource',
    'ResourceSection', 'ResourceWorkingHours', 'Booking', 'Occupancy']
  const policies = Object.fromEntries(objects.map(key => [key, { availableScopes: ['all', 'own'],
    grants: key === 'TaskBoard' ? [read, ...['create', 'update', 'delete', 'relate'].map(action => ({ roleId: id, action, scope: 'all' }))] :
      key === 'TaskList' || key === 'TaskStage' ? [read, update] : [read] }]))
  const calls = mount('Role', (url, init) => {
    if (url.endsWith('/metadata')) return Response.json({ revision, objects: [], relationTargets: [], fieldTypes: [] })
    return init.method === 'GET' ? Response.json({ revision, definition, roleId: id, policies }) :
      new Response(null, { status: 204 })
  })
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'Tasks' }))
  const table = within(await screen.findByRole('table', { name: 'Management' }))
  expect(table.getAllByRole('columnheader').map(th => th.textContent)).toEqual(['Object', 'Management'])
  expect(table.getAllByRole('rowheader').map(th => th.textContent)).toEqual([
    'Shared lists', 'Shared folders', 'Boards', 'Board columns', 'Task types', 'Resources', 'Booking',
  ])
  async function choose(item: string, value: string) {
    const selector = table.getByRole('combobox', { name: 'Management · ' + item })
    await userEvent.click(selector)
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['No', 'Yes'])
    await userEvent.click(screen.getByRole('option', { name: value }))
    expect(selector).toHaveTextContent(value)
  }
  await choose('Shared lists', 'No')
  await choose('Shared lists', 'Yes')
  // A saved management grant already includes explicit read. Disabling
  // management must retain it, even after closing and reopening the role.
  await choose('Boards', 'No')
  await choose('Board columns', 'No')
  await choose('Resources', 'Yes')
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(0)
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  expect(writes).toHaveLength(1)
  const managed = [read, ...['create', 'update', 'delete', 'relate'].map(action => ({ roleId: id, action, scope: 'all' }))]
  expect(JSON.parse(String(writes[0][1].body))).toEqual({ revision, definition, policies: {
    TaskBoard: [read], TaskStage: [read], PlanningResource: managed, ResourceSection: managed, ResourceWorkingHours: managed,
  } })
})

it('saves booking exceptions independently of resource management and restores them after a temporary ban', async () => {
  const empty = { availableScopes: ['all', 'own'], grants: [] }
  const policies = { Booking: empty, Occupancy: empty, PlanningResource: empty, ResourceSection: empty,
    TaskList: empty, TaskBoard: empty, Task: { ...empty, grants: [{ roleId: id, action: 'read', scope: 'all' }] } }
  const calls = mount('Role', (url, init) => {
    if (url.endsWith('/metadata')) return Response.json({ revision, objects: [], relationTargets: [], fieldTypes: [] })
    if (url.endsWith('/PlanningResource/query')) return Response.json({ items: [
      { id: userId, version: 1, values: { name: 'Studio' } }, { id: roleId, version: 2, values: { name: 'Office' } },
    ] })
    return init.method === 'GET' ? Response.json({ revision, definition, roleId: id, policies }) :
      new Response(null, { status: 204 })
  })
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'Tasks' }))
  await click('Booking')
  const choose = async (name: string, option: string) => {
    await userEvent.click(await screen.findByRole('combobox', { name: 'Management · ' + name }))
    await userEvent.click(await screen.findByRole('option', { name: option }))
  }
  await screen.findByText('Studio')
  expect(screen.queryByRole('combobox', { name: 'Management · Studio' })).toBeNull()
  await choose('Booking', 'Yes')
  // A temporary toggle on a blank role must leave no explicit board grant.
  await choose('Boards', 'Yes')
  await choose('Boards', 'No')
  expect(screen.getByRole('combobox', { name: 'Management · Shared lists' })).toHaveTextContent('No')
  await choose('Studio', 'No')
  await choose('Booking', 'No')
  await choose('Booking', 'Yes')
  expect(screen.getByRole('combobox', { name: 'Management · Studio' })).toHaveTextContent('No')
  expect(screen.getByRole('combobox', { name: 'Management · Office' })).toHaveTextContent('Same as section')
  expect(screen.getByRole('combobox', { name: 'Management · Resources' })).toHaveTextContent('No')
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const writes = calls.mock.calls.filter(([, init]) => init.method === 'PUT')
  const read = { roleId: id, action: 'read', scope: 'all' }
  const book = [read, ...['create', 'update', 'delete', 'relate'].map(action => ({ roleId: id, action, scope: 'all' }))]
  expect(JSON.parse(String(writes[0][1].body))).toEqual({ revision, definition: { ...definition, deniedBookingResources: [userId] },
    policies: { Booking: book, Occupancy: book, PlanningResource: [read], ResourceSection: [read] } })
})

it('keeps both field sets and attribute denials when two read scopes become one', async () => {
  const read = { roleId: id, action: 'read' }
  const grants = [{ ...read, scope: 'all', fields: ['name'] },
    { ...read, scope: 'own', fields: ['cost'], attributeAccess: { costCurrency: 'none' } }]
  const calls = mount('Role', (url, init) => {
    if (url.endsWith('/metadata')) return Response.json({
      revision, relationTargets: [], fieldTypes: [], objects: [{
        key: 'Invoice', open: true, addFields: true, addRelations: true,
        fields: [{ key: 'cost', open: true, attributes: [{ key: 'costCurrency', role: 'currency', open: true }] }],
      }],
    })
    return init.method === 'GET' ? Response.json({ revision, definition, roleId: id,
      policies: { Invoice: { availableScopes: ['all', 'own'], grants } },
    }) : new Response(null, { status: 204 })
  })
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'CRM' }))
  await userEvent.click(await screen.findByRole('combobox', { name: 'Read · Invoice' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Own' }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const saved = calls.mock.calls.find(([, init]) => init.method === 'PUT')!
  expect(JSON.parse(String(saved[1].body)).policies.Invoice).toEqual([{
    ...read, scope: 'own', fields: ['name', 'cost'], attributeAccess: { costCurrency: 'none' },
  }])
})

it('searches group candidates in relation context and writes one member at the reviewed source version', async () => {
  let assigned = false
  const calls = mount('Group', (url, init) => {
    const version = assigned ? 10 : 9
    if (url.endsWith('/capabilities')) return Response.json({ revision, items: [{ id, version, actions: ['update'] }] })
    if (url.endsWith('/User/query')) return Response.json({ items: JSON.parse(String(init.body)).search === 'Jord' ? [user] : [] })
    if (init.method === 'PUT') { assigned = true; return Response.json({ ...group, version: 10 }) }
    return Response.json({ ...group, version, values: { users: assigned ? [{ id: userId, name: 'Jordan', canOpen: true }] : [] } })
  })
  await click('Members and roles')
  await userEvent.type(await screen.findByRole('textbox', { name: /Find by name/ }), 'Jord')
  await click('Assign · Jordan')
  await screen.findByRole('button', { name: 'Remove · Jordan' })
  const query = calls.mock.calls.find(([url, init]) => url.endsWith('/User/query') && JSON.parse(String(init.body)).search)
  expect(JSON.parse(String(query?.[1].body))).toMatchObject({ candidateField: 'users', source: { object: 'Group', id }, search: 'Jord' })
  const [url, init] = calls.mock.calls.find(([, init]) => init.method === 'PUT')!
  expect(url).toBe('/api/web/records/Group/' + id + '/relations/users/User/' + userId + '?version=9')
  expect(init.body).toBeUndefined()
})

it('removes a group from the inverse side of a role through Group.roles and respects denied rows', async () => {
  const calls = mount('Role', (url, init) => {
    if (url.endsWith('/capabilities')) return Response.json({ revision, items: [
      { id: roleId, version: 7, actions: ['update'] }, { id: userId, version: 5, actions: ['read'] },
    ] })
    if (url.endsWith('/Group/query')) return Response.json({ items: [
      { id: roleId, version: 7, values: { name: 'Accounting', roles: [{ id, canOpen: true }] } },
      { id: userId, version: 5, values: { name: 'Training', roles: [] } },
    ] })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ object: 'Role', revision, maxHops: 1, fields: {} })
  })
  await click('Members and groups')
  await userEvent.click(await screen.findByRole('tab', { name: 'Groups' }))
  await click('Remove · Accounting')
  expect(screen.queryByRole('button', { name: 'Assign · Training' })).toBeNull()
  expect(calls.mock.calls.find(([, init]) => init.method === 'DELETE')?.[0])
    .toBe('/api/web/records/Group/' + roleId + '/relations/roles/Role/' + id + '?version=7')
})

it('asks for confirmation against the selected user without a second lookup by login', async () => {
  const calls = mount('User', () => new Response(null, { status: 204 }))
  await click('Accounts')
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Jordan')).toBeVisible()
  await userEvent.click(dialog.getByRole('combobox'))
  await userEvent.click(await screen.findByRole('option', { name: 'Block account' }))
  expect(calls).not.toHaveBeenCalled()
  await click('Confirm block')
  await screen.findByText('Account blocked')
  expect(calls).toHaveBeenCalledTimes(1)
  const [url, init] = calls.mock.calls[0]
  expect(url).toBe('/api/web/admin/iam/accounts/' + userId + '/block')
  expect(JSON.parse(String(init.body))).toEqual({ blocked: true })
})

it('does not offer account controls on the current administrator', () => {
  mount('User', () => new Response(null, { status: 204 }), userId)
  expect(screen.queryByRole('button', { name: 'Accounts' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Roles and groups' })).toBeEnabled()
})

const fieldActions = ['read', 'create', 'update', 'read_feed']
const amountField: FieldSummary = {
  grantActions: fieldActions, key: 'amount', open: true, attributes: [{ key: 'amountCurrency', role: 'currency', open: true }],
}

async function openInvoiceMatrix(grants: Grant[], fields: FieldSummary[] = [amountField], groupField?: string) {
  const availableScopes = groupField ? ['all', 'group', 'own'] : ['all', 'own']
  const calls = mount('Role', (url, init) => {
    if (url.endsWith('/metadata')) return Response.json({
      revision, relationTargets: [], fieldTypes: [],
      objects: [{ key: 'Invoice', open: true, addFields: true, addRelations: true, fields }],
    })
    return init.method === 'GET' ? Response.json({ revision, definition, roleId: id,
      policies: { Invoice: { availableScopes, groupField, grants } },
    }) : new Response(null, { status: 204 })
  })
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'CRM' }))
  return async () => {
    await click('Save')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const saved = calls.mock.calls.find(([, init]) => init.method === 'PUT')!
    return JSON.parse(String(saved[1].body)).policies.Invoice
  }
}

it('keeps assignment in its column and excludes only the configured assignee from field searches', async () => {
  const fields = ['assignedUser', 'createdBy', 'backup'].map(key => ({
    key, open: true, grantActions: fieldActions,
    properties: key === 'backup' ? [{ path: '/settings/label', editable: true, value: 'Assignee' }] : [],
  }))
  mount('Role', url => url.endsWith('/metadata') ? Response.json({
    revision, relationTargets: [], fieldTypes: [], objects: [{ key: 'Invoice', open: true, addFields: true, addRelations: true, fields }],
  }) : Response.json({ revision, definition, roleId: id, policies: {
    Invoice: { ownerField: 'assignedUser', availableScopes: ['all', 'own'], grants: [{ roleId: id, action: 'read', scope: 'all' }] },
  } }))
  await click('Configure')
  await userEvent.click(await screen.findByRole('tab', { name: 'CRM' }))
  await click('Invoice')
  expect(screen.getByRole('combobox', { name: 'Assign · Invoice' })).toBeVisible()
  expect(screen.getAllByRole('rowheader').map(header => header.textContent)).toEqual(['Invoice', 'Created by', 'Assignee'])
  await userEvent.type(screen.getByRole('textbox', { name: 'Find by name' }), 'assignedUser')
  expect(screen.queryByRole('rowheader')).toBeNull()
})

it('finds a field in the role field matrix and offers only narrower levels', async () => {
  const grants: Grant[] = ['read', 'create', 'update', 'read_feed'].map(action => ({ roleId: id, action, scope: 'all' }))
  grants[1].fieldAccess = { cost: 'none' }
  const save = await openInvoiceMatrix(grants, [
    { key: 'name', open: true, grantActions: fieldActions },
    { key: 'cost', open: true, grantActions: fieldActions, properties: [{ path: '/settings/label', editable: true, value: 'Invoice amount' }] },
  ], 'team')
  await userEvent.type(await screen.findByRole('textbox', { name: 'Find by name' }), 'aMouNt')
  expect(screen.getAllByRole('rowheader').map(header => header.textContent)).toEqual(['Invoice', 'Invoice amount'])
  await click('Invoice')
  expect(screen.queryByRole('row', { name: /Invoice amount/ })).toBeNull()
  await click('Invoice')
  const field = within(screen.getByRole('row', { name: /Invoice amount/ }))
  const select = async (action: string, options: string[], next: string) => {
    const input = field.getByRole('combobox', { name: new RegExp('^' + action) })
    expect(input).toHaveTextContent('Same as object')
    await userEvent.click(input)
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(options)
    await userEvent.click(screen.getByRole('option', { name: next }))
  }
  expect(field.getAllByRole('combobox')).toHaveLength(3)
  expect(field.queryByRole('combobox', { name: /^Create/ })).toBeNull()
  await select('Read', ['Same as object', 'Group', 'Own', 'No'], 'Group')
  await select('Feed', ['Same as object', 'Own', 'No'], 'No')
  await select('Edit', ['Same as object', 'Own', 'No'], 'Own')
  expect(await save()).toEqual([
    { ...grants[0], fieldAccess: { cost: 'group' } },
    grants[1],
    { ...grants[2], fieldAccess: { cost: 'own' } },
    { ...grants[3], fieldAccess: { cost: 'none' } },
  ])
})

it('keeps field matrix edits through changing and temporarily removing the object grant', async () => {
  const read: Grant = { roleId: id, action: 'read', scope: 'all', attributeAccess: { amountCurrency: 'none' } }
  const update: Grant = { roleId: id, action: 'update', scope: 'all' }
  const save = await openInvoiceMatrix([read, update])
  await click('Invoice')
  const select = async (name: string, value: string) => {
    await userEvent.click(screen.getByRole('combobox', { name }))
    await userEvent.click(await screen.findByRole('option', { name: value }))
  }
  await select('Read · Invoice · amount', 'Own')
  await select('Read · Invoice', 'Own')
  await select('Read · Invoice', 'No')
  expect(screen.queryByRole('combobox', { name: 'Read · Invoice · amount' })).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
  await userEvent.click(screen.getByRole('tab', { name: 'CRM' }))
  await click('Invoice')
  await select('Read · Invoice', 'All')
  expect(screen.getByRole('combobox', { name: 'Read · Invoice · amount' })).toHaveTextContent('Own')
  await select('Read · Invoice · amount', 'No')
  expect(screen.queryByRole('combobox', { name: 'Edit · Invoice · amount' })).toBeNull()
  expect(await save()).toEqual([
    { ...read, fieldAccess: { amount: 'none' } }, update,
  ])
})

it('restores inheritance in the field matrix without losing an attribute restriction from a narrower grant', async () => {
  const read = { roleId: id, action: 'read' }
  const currency = { amountCurrency: 'none' } as const
  const broad: Grant = { ...read, scope: 'all', fields: ['name'] }
  const own: Grant = { ...read, scope: 'own', fields: ['amount'], attributeAccess: currency }
  const save = await openInvoiceMatrix([broad, own])
  await click('Invoice')
  const amount = screen.getByRole('combobox', { name: 'Read · Invoice · amount' })
  expect(amount).toHaveTextContent('Own')
  await userEvent.click(amount)
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Same as object', 'Own', 'No'])
  await userEvent.click(screen.getByRole('option', { name: 'Same as object' }))
  expect(await save()).toEqual([
    { ...broad, fields: ['name', 'amount'], attributeAccess: currency }, own,
  ])
})

it('gates private fields in the field matrix and skips operations unavailable on computed and create-only fields', async () => {
  const grants: Grant[] = ['read', 'create', 'update', 'relate'].map(action => ({ roleId: id, action, scope: 'all' }))
  const property = (path: string, value: string | boolean) => ({ path, value, editable: false })
  await openInvoiceMatrix(grants, [
    { key: 'memo', open: true, grantActions: fieldActions, properties: [property('/settings/protected', true)] },
    { key: 'total', open: true, grantActions: ['read', 'read_feed'], properties: [property('/type', 'expression')] },
    { key: 'code', open: true, grantActions: ['read', 'create', 'read_feed'], properties: [property('/settings/editability', 'read_only_after_create')] },
    { key: 'customer', open: false, grantActions: [...fieldActions, 'relate'] },
    { key: 'disabled', open: true, properties: [property('/settings/hidden', true)] },
  ])
  await click('Invoice')
  const row = (name: RegExp) => within(screen.getByRole('row', { name }))
  expect(screen.queryByRole('row', { name: /disabled/ })).toBeNull()
  expect(row(/total/).getAllByRole('combobox')).toHaveLength(1)
  expect(row(/code/).getAllByRole('combobox')).toHaveLength(1)
  expect(row(/customer/).queryByRole('combobox', { name: /Link/ })).toBeNull()
  expect(screen.getByRole('combobox', { name: 'Link · Invoice' })).toBeVisible()
  expect(row(/memo/).getByText('Private field')).toBeVisible()
  expect(row(/memo/).queryByRole('combobox')).toBeNull()
  await userEvent.click(screen.getByRole('combobox', { name: 'Private fields · Invoice' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Yes' }))
  expect(row(/memo/).getAllByRole('combobox')).toHaveLength(2)
})
