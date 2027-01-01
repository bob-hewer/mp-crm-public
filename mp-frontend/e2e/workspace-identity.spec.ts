import { routeLive, type LiveStream } from './live-route'
import type { Page } from '@playwright/test'
import type { WorkspaceSnapshot } from '../src/workspace/preferences'
import { expect, registration, test } from './iam'

test.use({ locale: 'en-US' })

async function assignRoleMember(page: Page) {
  const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
  const userId = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
  const revision = '4'.repeat(64)
  const studio = '39b872e7-9ef8-4a8f-a6cc-1bf43b3db027'
  const actions = ['read', 'update']
  const definition = {
    settings: {
      schema: { read: true, update: false }, automation: { read: false, update: false },
      access: { read: false, update: false }, integrations: { read: true, update: true },
      system: { read: false, update: false },
    },
    objects: { ownerField: 'createdBy', actions: {
      create: 'none', read: 'all', update: 'own', delete: 'none', assign: 'all', relate: 'all',
      read_feed: 'own', comment: 'all', attach: 'all', protected_fields: 'none',
    } },
    admin: { metadata: { read: true, update: false }, crm: { read: true }, tasks: { read: true } }, files: { logs: { read: false, delete: false } },
  }
  const text = (key: string) => ({
    type: 'short_text', create: true, update: key === 'name', multiple: false,
    attributes: [{ key, role: 'value', kind: 'text', sortable: true }],
  })
  const schema = {
    object: 'Role', titleField: 'name', revision, maxHops: 1,
    fields: {
      name: text('name'), key: text('key'),
      users: { type: 'relation_many', relation: 'many', multiple: true, targets: ['User'], create: true, update: true, attributes: [] },
    },
  }
  let assigned = false
  let published = false
  const role = () => ({ id, version: assigned ? 5 : 4, values: { name: 'Report editors', key: 'report_editor',
    users: assigned ? [{ id: userId, canOpen: true, name: 'Jordan' }] : [] } })
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(() => ws.send(JSON.stringify({
      type: selection === 0 ? 'ready' : 'update', cursor: ++selection, selection,
      page: { items: [role()], order: [id], total: 1, nextCursor: '' },
    })))
  })
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route(/\/api\/web\/records(\/.*)?$/, route => {
    const req = route.request()
    const { pathname, searchParams } = new URL(req.url())
    const path = pathname.slice('/api/web/records'.length)
    if (req.method() !== 'GET') expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    switch (req.method() + ' ' + path) {
      case 'GET ': return route.fulfill({ json: {
        revision, items: ['Role', 'User'].map(object => ({ object, navigation: false, actions })),
      } })
      case 'GET /Role/schema': return route.fulfill({ json: schema })
      case 'GET /Role/views': return route.fulfill({ json: { items: [], preferences: { version: 0, favorites: [] },
        canCreatePersonal: false, canCreateShared: false } })
      case 'POST /Role/capabilities': return route.fulfill({ json: { revision, items: [{ id, version: role().version, actions }] } })
      case 'GET /Role/' + id + '/pipeline':
      case 'GET /Role/layouts/compact': return route.fulfill({ status: 404 })
      case 'GET /Role/' + id + '/relations/users': return route.fulfill({ json: role() })
      case 'POST /User/query': {
        expect(req.postDataJSON()).toMatchObject({ source: { object: 'Role', id }, candidateField: 'users' })
        return route.fulfill({ json: { items: [{ id: userId, version: 1, values: { name: 'Jordan' } }] } })
      }
      case 'PUT /Role/' + id + '/relations/users/User/' + userId:
        expect(searchParams.get('version')).toBe('4')
        expect(req.postData()).toBeNull()
        assigned = true
        return route.fulfill({ json: role() })
      default: return route.fallback()
    }
  })
  await page.route('**/api/web/records/PlanningResource/query', route => route.fulfill({ json: {
    items: [{ id: studio, version: 1, values: { name: 'Studio' } }],
  } }))
  const read = { roleId: id, action: 'read', scope: 'group' }
  const managed = ['read', 'create', 'update', 'delete', 'relate'].map(action => ({ roleId: id, action, scope: 'all' }))
  const objects = ['User', 'Invoice', 'Delivery', 'Task', 'TaskList', 'TaskFolder', 'TaskBoard', 'TaskStage', 'TaskType',
    'PlanningResource', 'ResourceSection', 'ResourceWorkingHours', 'Booking', 'Occupancy', ...Array.from({ length: 10 }, (_, index) => 'Note' + index)]
  const defaults = { ownerField: 'createdBy', availableScopes: ['all', 'own'], grants: [] }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [],
    objects: objects.map(key => ({ key, open: true, addFields: true, addRelations: true,
      fields: key === 'Task' ? [
        { key: 'assignee', open: false, grantActions: ['read', 'assign'] },
        { key: 'deadline', open: false, grantActions: ['read', 'create', 'update', 'read_feed'] },
      ] : key === 'Delivery' ? [
        { key: 'fee', open: true, grantActions: ['read', 'create', 'update', 'read_feed'], properties: [{ path: '/settings/label', editable: true, value: 'Shipping fee' }] },
        { key: 'tracking', open: false, grantActions: ['read'] },
      ] : [],
    })),
  } }))
  await page.route('**/api/web/admin/acl/roles/report_editor', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { revision, definition, roleId: id, policies: {
      ...Object.fromEntries(objects.map(key => [key, defaults])),
      Invoice: { ...defaults, grants: [read] },
      Task: { ...defaults, ownerField: 'assignee', grants: [{ roleId: id, action: 'read', scope: 'all' }] },
      Delivery: { ...defaults, availableScopes: ['all', 'own', 'group'], groupField: 'team' },
    } } })
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.postDataJSON()).toEqual({ revision, definition: { ...definition,
      admin: { ...definition.admin, crm: { read: false }, tasks: { read: false } },
      settings: { ...definition.settings, integrations: { read: true, update: true, denyUpdate: ['apiKeys'] } },
      files: { logs: { read: true, delete: false } }, deniedBookingResources: [studio] },
      policies: {
        Task: [{ roleId: id, action: 'read', scope: 'all', fieldAccess: { deadline: 'none' } }],
        TaskBoard: managed, Booking: managed, Occupancy: managed, PlanningResource: [managed[0]], ResourceSection: [managed[0]],
        Invoice: [read, { roleId: id, action: 'comment', scope: 'own' }],
        Delivery: [{ roleId: id, action: 'read', scope: 'group', fieldAccess: { fee: 'own' } }, { roleId: id, action: 'create', scope: 'all' }],
      } })
    published = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Role/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Members and groups' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Assign · Jordan' }).click()
  await expect(dialog.getByRole('button', { name: 'Remove · Jordan' })).toBeVisible()
  expect(assigned).toBe(true)
  await dialog.getByRole('button', { name: 'Close' }).click()
  const permissions = card.getByRole('button', { name: 'Configure', exact: true })
  await expect(permissions).toHaveText('Configure')
  await expect(permissions.locator('svg')).toBeVisible()
  const more = card.getByRole('button', { name: 'Record actions', exact: true })
  return { id, card, dialog, permissions, more, published: () => published }
}

test('a role card assigns a member and keeps Configure visible when the member group collapses', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { id, card, dialog, permissions, more, published } = await assignRoleMember(page)
  await permissions.click()
  await expect(dialog.getByRole('tab')).toHaveText(['Settings', 'CRM', 'Tasks'])
  await page.setViewportSize({ width: 2048, height: 990 })
  for (const [tab, counts] of [['Settings', [3, 3, 3]], ['CRM', [11]], ['Tasks', [11, 2]]] as const) {
    await dialog.getByRole('tab', { name: tab, exact: true }).click()
    const tables = dialog.getByRole('table')
    await expect(tables).toHaveCount(counts.length)
    for (const [index, count] of counts.entries()) {
      const widths = await tables.nth(index).getByRole('columnheader').evaluateAll(headers =>
        headers.map(header => header.getBoundingClientRect().width))
      expect(widths).toEqual([224, ...Array(count - 1).fill(176)])
      await expect(tables.nth(index).getByRole('cell').first()).toHaveCSS('border-bottom-width', '0px')
      await expect(tables.nth(index).getByRole('rowheader').first()).toHaveCSS('border-right-width', '0px')
      if (index === 0 && tab === 'Settings') {
        await expect(tables.first().getByRole('combobox').first()).toHaveCSS('padding-inline-start', '14px')
      }
    }
  }
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(page.viewportSize()!.width)
  await dialog.getByRole('button', { name: 'Back' }).click()
  await expect(card).toBeVisible()
  await expect(page).toHaveURL('/crm/Role/record/' + id)
  await page.setViewportSize({ width: 440, height: 420 })
  await expect(card.getByRole('button', { name: 'Members and groups' })).toBeHidden()
  await expect(more).toBeInViewport({ ratio: 1 })
  await expect(permissions).toBeInViewport({ ratio: 1 })
  await permissions.click()
  await expect(dialog.getByRole('tab')).toHaveText(['Settings', 'CRM', 'Tasks'])
  expect(published()).toBe(false)
})

test('a narrow role card publishes revision-bound permissions through the action menu', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { card, dialog, permissions, more, published } = await assignRoleMember(page)
  await page.setViewportSize({ width: 390, height: 420 })
  // The inline button stays mounted for measurement after moving into the menu.
  await expect(permissions).toBeHidden()
  await expect(more).toBeInViewport({ ratio: 1 })
  await more.click()
  await page.getByRole('menuitem', { name: 'Configure', exact: true }).click()
  const matrix = dialog.getByRole('table', { name: 'Settings' })
  await expect(matrix.getByRole('columnheader')).toHaveText(['Section', 'View', 'Edit'])
  await matrix.getByRole('rowheader', { name: 'Integrations' }).click()
  const api = matrix.getByRole('combobox', { name: 'Edit · API' })
  await api.click()
  await expect(page.getByRole('option')).toHaveText(['Same as section', 'No'])
  await page.getByRole('option', { name: 'No' }).click()
  await expect(api).toHaveText('No')
  const parent = matrix.getByRole('combobox', { name: 'Edit · Integrations' })
  await parent.click()
  await page.getByRole('option', { name: 'No' }).click()
  await expect(api).toHaveCount(0)
  await parent.click()
  await page.getByRole('option', { name: 'Yes' }).click()
  await expect(api).toHaveText('No')
  await expect(matrix.getByRole('combobox', { name: 'Edit · Outgoing webhooks' })).toHaveText('Same as section')
  const transfers = dialog.getByRole('table', { name: 'File transfers via API' })
  await transfers.getByRole('combobox', { name: 'Download · Logs' }).click()
  await page.getByRole('option', { name: 'Yes' }).click()
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  const prompt = page.getByRole('alertdialog', { name: 'Save changes?' })
  await expect(prompt).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  await expect(transfers.getByRole('combobox', { name: 'Download · Logs' })).toHaveText('Yes')
  for (const tab of ['CRM', 'Tasks']) {
    await dialog.getByRole('tab', { name: tab }).click()
    if (tab === 'CRM') {
      const table = dialog.getByRole('table')
      const header = table.getByRole('columnheader', { name: 'Object' })
      await expect(header).toBeVisible()
      const before = await header.boundingBox()
      await table.evaluate(node => node.parentElement!.scrollTo(500, 120))
      await expect.poll(() => header.boundingBox()).toEqual(before)
      const search = dialog.getByRole('textbox', { name: 'Find by name' })
      await search.fill('invo')
      await expect(table.getByRole('rowheader')).toHaveText(['Invoice'])
      await expect(table.getByRole('combobox', { name: 'Read · Invoice' })).toHaveText('Own')
      await expect(table.getByRole('combobox', { name: /Assign/ })).toHaveCount(0)
      await table.getByRole('combobox', { name: 'Comments · Invoice' }).click()
      await expect(page.getByRole('option')).toHaveText(['No', 'Own'])
      await page.getByRole('option', { name: 'Own' }).click()
      await search.fill('Delivery')
      await expect(table.getByRole('combobox')).toHaveCount(1)
      const readAccess = table.getByRole('combobox', { name: 'Read · Delivery' })
      const color = () => readAccess.getByText(/No|Group/).evaluate(node => getComputedStyle(node).color)
      const denied = await color()
      await readAccess.click()
      await expect(page.getByRole('option')).toHaveText(['No', 'Own', 'Group', 'All'])
      await page.getByRole('option', { name: 'Group' }).click()
      expect(await color()).not.toBe(denied)
      await expect(table.getByRole('combobox', { name: 'Assign · Delivery' })).toBeVisible()
      await table.getByRole('combobox', { name: 'Create · Delivery' }).click()
      await expect(page.getByRole('option')).toHaveText(['No', 'Yes'])
      await page.getByRole('option', { name: 'Yes' }).click()
      const toggle = table.getByRole('button', { name: 'Delivery' })
      await toggle.click()
      await expect(table.getByRole('rowheader')).toHaveText(['Delivery', 'Shipping fee', 'tracking'])
      await toggle.click()
      await expect(table.getByRole('rowheader')).toHaveText(['Delivery'])
      await search.fill('shipping')
      await expect(table.getByRole('rowheader')).toHaveText(['Delivery', 'Shipping fee'])
      const fee = table.getByRole('combobox', { name: 'Read · Delivery · Shipping fee' })
      await expect(fee).toHaveText('Same as object')
      await fee.hover()
      await expect(page.getByRole('tooltip')).toHaveText('Group')
      await search.hover()
      await expect(page.getByRole('tooltip')).toHaveCount(0)
      await page.keyboard.press('Tab')
      await fee.focus()
      await expect(page.getByRole('tooltip')).toHaveText('Group')
      await fee.click()
      await expect(page.getByRole('option')).toHaveText(['Same as object', 'Own', 'No'])
      await page.getByRole('option', { name: 'Own' }).click()
      await search.clear()
      await toggle.click()
      await expect(fee).toHaveText('Own')
      await search.fill('Task')
      await expect(table).toHaveCount(0)
    } else {
      const table = dialog.getByRole('table', { name: 'Role permissions' })
      await expect(table.getByRole('rowheader')).toHaveText(['Task'])
      const task = table.getByRole('rowheader', { name: 'Task', exact: true })
      await task.click({ position: { x: (await task.boundingBox())!.width - 5, y: 5 } })
      await expect(task.getByRole('button')).toHaveAttribute('aria-expanded', 'true')
      await task.getByRole('button').press('Space')
      await expect(task.getByRole('button')).toHaveAttribute('aria-expanded', 'false')
      await task.getByRole('button').press('Enter')
      await expect(table.getByRole('rowheader')).toHaveText(['Task', 'Deadline'])
      await expect(table.getByRole('combobox', { name: 'Assign · Task', exact: true })).toBeVisible()
      await table.getByRole('combobox', { name: 'Read · Task · Deadline' }).click()
      await page.getByRole('option', { name: 'No' }).click()
      await expect(table.getByRole('combobox', { name: 'Edit · Task · Deadline' })).toHaveCount(0)
      const services = dialog.getByRole('table', { name: 'Management' })
      await expect(services.getByRole('rowheader')).toHaveText([
        'Shared lists', 'Shared folders', 'Boards', 'Board columns', 'Task types', 'Resources', 'Booking',
      ])
      const boards = services.getByRole('combobox', { name: 'Management · Boards' })
      await boards.click()
      await expect(page.getByRole('option')).toHaveText(['No', 'Yes'])
      await page.getByRole('option', { name: 'Yes' }).click()
      await expect(boards).toHaveText('Yes')
      await services.getByRole('rowheader', { name: 'Booking', exact: true }).click()
      await expect(services.getByText('Studio')).toBeVisible()
      const exception = services.getByRole('combobox', { name: 'Management · Studio' })
      await expect(exception).toHaveCount(0)
      await services.getByRole('combobox', { name: 'Management · Booking' }).click()
      await page.getByRole('option', { name: 'Yes' }).click()
      await exception.click()
      await expect(page.getByRole('option')).toHaveText(['Same as section', 'No'])
      await page.getByRole('option', { name: 'No' }).click()
      await expect(exception).toHaveText('No')
      await expect(services.getByRole('combobox', { name: 'Management · Resources' })).toHaveText('No')
    }
    await dialog.getByRole('switch').click()
    await expect(dialog.getByRole('switch')).not.toBeChecked()
  }
  await dialog.getByRole('button', { name: 'Back' }).click()
  await expect(prompt).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  await expect(dialog.getByRole('switch')).not.toBeChecked()
  expect(published()).toBe(false)
  await save.click()
  await expect(dialog).toHaveCount(0)
  await expect(card).toBeVisible()
  expect(published()).toBe(true)
})

async function grantReadAccess(page: Page, grant: keyof NonNullable<WorkspaceSnapshot['adminActions']>) {
  const revision = '4'.repeat(64)
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: ['Role', 'User', 'Group'].map(object => ({ object, navigation: false, actions: ['read'] })),
  } }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { [grant]: ['read'] },
  } }))
  await page.route('**/api/web/records/*/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.route('**/api/web/records/*/schema', route => route.fulfill({ json: {
    revision, maxHops: 1, object: new URL(route.request().url()).pathname.split('/').at(-2),
    titleField: 'name', fields: { name: { type: 'short_text', create: false, update: false, multiple: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] } },
  } }))
  const row = { id: personId, version: 1, values: { name: 'Jordan Riley' } }
  await page.route('**/api/web/records/User/capabilities', route => route.fulfill({ json: {
    revision, items: [{ id: personId, version: 1, actions: ['read'] }],
  } }))
  await routeLive(page, ws => {
    const items = grant === 'users' ? [row] : []
    ws.onMessage(() => ws.send(JSON.stringify({
      type: 'ready', cursor: 1, selection: 1, page: { items, order: items.map(item => item.id), total: items.length, nextCursor: '' },
    })))
  })
}

for (const grant of [
  { resource: 'users', menu: 'Users and access', path: '/crm/User', tab: 'Users' },
  { resource: 'roles', menu: 'Users and access', path: '/crm/Role', tab: 'Roles' },
  { resource: 'groups', menu: 'Users and access', path: '/crm/Group', tab: 'Groups' },
  { resource: 'metadata', menu: 'Objects' },
  { resource: 'catalogs', menu: 'Catalogs' },
  { resource: 'localization', menu: 'Translations' },
] as const) {
  test(`read access to ${grant.resource} shows only ${grant.menu} without administrator controls`, async ({ page, iam }) => {
    iam.state = 'authenticated'
    await grantReadAccess(page, grant.resource)
    const menu = page.locator('[data-shell=menu]')
    const entry = (name: string) => menu.getByRole('button', { name, exact: true })
    await page.goto('/crm/profile')
    await expect(entry(grant.menu)).toBeVisible()
    for (const name of ['Users and access', 'Objects', 'Catalogs', 'Translations', 'Metadata', 'System', 'Data transfer']) {
      if (name !== grant.menu) await expect(entry(name)).toHaveCount(0)
    }
    if (grant.menu === 'Users and access') {
      await entry(grant.menu).click()
      await expect(page).toHaveURL(grant.path)
      const tabs = page.getByRole('tablist', { name: 'Users and access' })
      await expect(tabs.getByRole('tab')).toHaveText([grant.tab])
      await expect(page.getByRole('button', { name: /Accounts|Invitation/ })).toHaveCount(0)
      if (grant.resource === 'users') {
        await page.getByRole('button', { name: 'Record actions · Jordan Riley' }).click()
        await expect(page.getByRole('menuitem')).toHaveText(['Open card'])
        await page.keyboard.press('Escape')
      }
    }
    await page.goto(grant.resource === 'users' ? '/crm/Role' : '/crm/User')
    await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  })
}

const personId = '61bad58f-2947-42d2-978b-33470faff244'
const selfId = '452c4412-bc39-4321-885f-805a74ba8fd1'
const groupId = '14aa0023-3b4d-46c0-90bb-005a25065ec3'
const roleId = '78db8740-e59d-477d-870c-03a574281976'

async function directories(page: Page, live = false, cardWidth = 640) {
  let revision = '4'.repeat(64)
  const sockets = new Set<LiveStream>()
  const actions = ['read']
  const rows = {
    User: [
      { id: personId, version: 1, values: { name: 'Jordan Riley', login: 'jordan.riley', userType: 'user', roles: [], groups: [] } },
      { id: selfId, version: 1, values: { name: 'Alex Doe', login: 'alex.doe', userType: 'user', roles: [], groups: [] } },
    ],
    Group: [{ id: groupId, version: 1, values: { name: 'Design team' } }],
    Role: [{ id: roleId, version: 1, values: { name: 'Report editor', key: 'report_editor' } }],
  }
  await page.route('**/api/web/admin/iam/accounts/*/administrator', route => route.fulfill({ json: {
    administrator: route.request().url().endsWith(selfId + '/administrator'), aclRevision: 1,
  } }))
  const saved = { id: 'e11fa976-f780-45da-870c-f644accc84a8', scope: 'personal', name: 'Old view', version: 1, editable: true }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {
      'recordOpening.Group': { table: { view: 'dialog' }, direct: { view: 'dialog' } },
      'recordViews.User': { tabs: { table: { sort: [{ field: 'login', desc: true }] } } },
    } }, canManage: true, aclRevision: live ? Number(revision[0]) : undefined,
    personal: { revision: 1, values: { cardWidth, 'recordViews.User': { tabs: { [saved.id]: { mode: 'gallery' } } } } },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: Object.keys(rows).map(object => ({ object, navigation: false, actions })),
  } }))
  const filter = { ...saved, id: 'af3b4b05-dd9e-46cc-8936-f524f2ca35fc', name: 'Only Jordan', smartFilter: true,
    filter: { field: 'name', op: 'eq', value: 'Jordan Riley' } }
  await page.route('**/api/web/records/*/views', route => route.fulfill({ json: {
    items: [saved, filter], preferences: { version: 1, favorites: [filter.id], defaultId: saved.id }, canCreatePersonal: true, canCreateShared: true,
  } }))
  await page.route('**/api/web/records/*/schema', route => {
    const object = new URL(route.request().url()).pathname.split('/').at(-2) as keyof typeof rows
    const fields = Object.fromEntries(Object.keys(rows[object][0].values).map(key => [key, key === 'roles' || key === 'groups' ? {
      type: 'relation_many', relation: 'many', multiple: true, targets: [key === 'roles' ? 'Role' : 'Group'],
      create: false, update: false, attributes: [],
    } : {
      type: 'short_text', create: false, update: false, multiple: false,
      attributes: [{ key, role: 'value', kind: 'text', sortable: true }],
    }]))
    return route.fulfill({ json: { revision, object, maxHops: 1, titleField: 'name', fields } })
  })
  await page.route('**/api/web/records/*/capabilities', route => {
    const req = route.request()
    const object = new URL(req.url()).pathname.split('/').at(-2) as keyof typeof rows
    const items = rows[object].filter(row => req.postDataJSON().ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions }))
    return route.fulfill({ json: { revision, items } })
  })
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/*/layouts/compact', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/*/*/pipeline', route => route.fulfill({ status: 404 }))
  await routeLive(page, ws => {
    let selection = 0
    let object: keyof typeof rows
    let id: string | undefined
    sockets.add(ws)
    ws.onClose(() => sockets.delete(ws))
    ws.onMessage(message => {
      const request = JSON.parse(String(message))
      if (request.field) return
      object = request.object ?? object
      id = request.id ?? id
      if (!object) return ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))
      const items = rows[object].filter(row => id ? row.id === id : row.values.name.includes(request.query.search ?? '') &&
        (!request.query.filter || row.values.name === request.query.filter.value))
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  return (next: string) => {
    revision = next
    sockets.forEach(ws => ws.send(JSON.stringify({ type: 'resync', cursor: 1 })))
  }
}

for (const source of ['table', 'card']) {
  test('a role draft opened from the ' + source + ' survives catalog replacement', async ({ page, iam }) => {
    iam.state = 'authenticated'
    const publish = await directories(page, true)
    let revision = '4'.repeat(64)
    const definition = {
      settings: Object.fromEntries(['schema', 'automation', 'access', 'integrations', 'system']
        .map(section => [section, { read: false, update: false }])),
      objects: { ownerField: 'createdBy', actions: Object.fromEntries(['create', 'read', 'update', 'delete',
        'assign', 'relate', 'read_feed', 'comment', 'attach', 'protected_fields'].map(action => [action, 'none'])) },
      admin: { crm: { read: true }, tasks: { read: false } }, files: {},
    }
    const writes: unknown[] = []
    const grant = { roleId, action: 'read', scope: 'all' }
    await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
      revision, relationTargets: [], fieldTypes: [], objects: [{ key: 'Invoice', open: true, addFields: true, addRelations: true }],
    } }))
    await page.route('**/api/web/admin/acl/roles/report_editor', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: {
        revision, definition, roleId, policies: { Invoice: { availableScopes: ['own', 'all'], grants: grant.scope ? [grant] : [] } },
      } })
      const body = route.request().postDataJSON()
      if (body.revision !== revision) return route.fulfill({ status: 409, json: { error: 'acl_conflict' } })
      writes.push(body)
      return route.fulfill({ status: 204 })
    })
    await page.goto('/crm/Role')
    const link = page.getByRole('link', { name: 'Report editor', exact: true })
    if (source === 'table') {
      await link.hover()
      await page.getByRole('button', { name: 'Record actions · Report editor' }).click()
      await page.getByRole('menuitem', { name: 'Role permissions' }).click()
    } else {
      await link.click()
      await page.getByRole('button', { name: 'Configure', exact: true }).click()
    }
    const editor = page.getByRole('dialog', { name: 'Role permissions · Report editor' })
    await editor.getByRole('tab', { name: 'CRM' }).click()
    const toggle = editor.getByRole('switch', { name: 'CRM access' })
    await toggle.click()
    await editor.getByRole('combobox', { name: 'Read · Invoice' }).click()
    await page.getByRole('option', { name: 'Own' }).click()
    revision = '5'.repeat(64)
    grant.scope = ''
    definition.admin.tasks.read = true
    publish(revision)
    await expect(editor.getByRole('alert')).toContainText('The data has changed')
    await expect(toggle).not.toBeChecked()
    await editor.getByRole('button', { name: 'Save' }).click()
    const review = page.getByRole('dialog', { name: /Read/ })
    await expect(review).toContainText('Own')
    await expect(review).toContainText('No')
    if (source === 'card') {
      revision = '6'.repeat(64)
      grant.scope = 'all'
      await review.getByRole('button', { name: 'Replace with mine' }).click()
      await expect(review).toContainText('All')
    }
    await review.getByRole('button', { name: 'Keep current' }).click()
    await expect(editor).toBeHidden()
    expect(writes).toEqual([{ revision, definition: { ...definition, admin: { crm: { read: false }, tasks: { read: true } } } }])
  })
}

test('directory tabs own a single table toolbar even with a saved view selected by default', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await directories(page)
  await page.goto('/crm/profile')
  await page.getByRole('button', { name: 'Users and access' }).click()
  const area = page.getByTestId('work-area')
  const tabs = area.getByRole('tablist', { name: 'Users and access' })
  await expect(tabs.getByRole('tab')).toHaveText(['Users', 'Groups', 'Roles'])
  await expect(tabs.getByRole('tab', { selected: true })).toHaveText('Users')
  for (const [tab, name] of [['Users', 'Jordan Riley'], ['Groups', 'Design team'], ['Roles', 'Report editor']]) {
    await tabs.getByRole('tab', { name: tab }).click()
    await expect(area.getByRole('button', { name: 'View options' })).toBeVisible()
    await expect(area.getByRole('tablist')).toHaveCount(1)
    await expect(area.getByRole('row', { name: new RegExp(name) })).toBeVisible()
    await expect(area.getByRole('button', { name: 'Search', exact: true })).toBeVisible()
    await area.getByRole('button', { name: 'View options' }).click()
    await expect(page.getByRole('menuitem', { name: 'Visible fields' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Table colors' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /Add|Rename|Save view|Delete view|Gallery|Kanban/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
})

test('temporary filters and sorting stay with their directory across tab changes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await directories(page)
  await page.goto('/crm/User')
  const area = page.getByTestId('work-area')
  const header = area.getByRole('columnheader', { name: /name/i })
  const login = area.getByRole('columnheader', { name: /login/i })
  const alex = area.getByRole('link', { name: 'Alex Doe' })
  await expect(alex).toBeVisible()
  await expect(login).toHaveAttribute('aria-sort', 'descending')
  await header.getByRole('button', { name: /name$/i }).click()
  await expect(header).toHaveAttribute('aria-sort', 'ascending')
  await area.getByRole('button', { name: 'Only Jordan' }).click()
  await expect(alex).toHaveCount(0)
  await area.getByRole('tab', { name: 'Groups' }).click()
  await expect(area.getByRole('link', { name: 'Design team' })).toBeVisible()
  await expect(header).not.toHaveAttribute('aria-sort')
  await area.getByRole('tab', { name: 'Users' }).click()
  await expect(area.getByRole('link', { name: 'Jordan Riley' })).toBeVisible()
  await expect(header).toHaveAttribute('aria-sort', 'ascending')
  await expect(alex).toHaveCount(0)
  await area.getByRole('button', { name: 'Only Jordan' }).click()
  await expect(alex).toBeVisible()
  expect(iam.requests.filter(request => request.url().endsWith('/workspace/preferences'))).toHaveLength(0)
  await page.reload()
  await expect(login).toHaveAttribute('aria-sort', 'descending')
  await expect(header).not.toHaveAttribute('aria-sort')
})

test('directory row menus open the corresponding side card and return to that directory', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await directories(page)
  await page.goto('/crm/Group')
  const area = page.getByTestId('work-area')
  const card = page.getByRole('region', { name: 'Record' })
  for (const [object, id, name, action] of [
    ['Group', groupId, 'Design team', 'Members and roles'],
    ['Role', roleId, 'Report editor', 'Role permissions'],
    ['User', personId, 'Jordan Riley', 'Roles and groups'],
  ]) {
    const tab = area.getByRole('tab', { name: object + 's' })
    await tab.click()
    const link = area.getByRole('link', { name, exact: true })
    await link.hover()
    await area.getByRole('button', { name: 'Record actions · ' + name }).click()
    await expect(page.getByRole('menuitem', { name: action })).toBeVisible()
    await page.getByRole('menuitem', { name: 'Open card' }).click()
    await expect(page).toHaveURL('/crm/' + object + '/record/' + id)
    await expect(card.locator('[data-card-title]')).toContainText(name)
    if (object === 'Group') {
      await page.reload()
      await expect(card.locator('[data-card-title]')).toContainText(name)
    }
    await expect(card.getByRole('button', { name: object === 'Role' ? 'Configure' : action })).toBeVisible()
    if (object === 'Role') await expect(card.getByRole('button', { name: 'Copy role' })).toBeVisible()
    await card.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page).toHaveURL('/crm/' + object)
    await expect(card).toHaveCount(0)
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(link).toBeVisible()
  }
})

test('an administrator copies a role from its row and edits the copy after a key conflict', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await directories(page)
  const revision = '5'.repeat(64)
  const id = '04bf837b-a616-4f7f-a002-6cdbde835dea'
  const definition = {
    settings: {
      schema: { read: true, update: false }, automation: { read: false, update: false },
      access: { read: false, update: false }, integrations: { read: true, update: true },
      system: { read: false, update: false },
    },
    objects: { ownerField: 'createdBy', actions: Object.fromEntries(['create', 'read', 'update', 'delete',
      'assign', 'relate', 'read_feed', 'comment', 'attach', 'protected_fields'].map(action => [action, 'none'])) },
    admin: { crm: { read: true }, tasks: { read: false } }, files: {},
  }
  let saved = false
  await page.route('**/api/web/admin/acl/roles/report_editor/copy', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    expect(body).toEqual({ revision: '4'.repeat(64), key: expect.stringMatching(/^editor[12]$/), name: 'New editor' })
    return body.key === 'editor1' ? route.fulfill({ status: 409, json: { error: 'role_key_taken' } }) :
      route.fulfill({ status: 201, json: { id } })
  })
  await page.route('**/api/web/admin/acl/roles/editor2', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: { revision, definition, roleId: id, policies: {} } })
    expect(request.method()).toBe('PUT')
    expect(request.postDataJSON()).toEqual({ revision, definition: { ...definition,
      admin: { crm: { read: true }, tasks: { read: true } } } })
    saved = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Role')
  const source = page.getByRole('link', { name: 'Report editor', exact: true })
  await source.hover()
  await page.getByRole('button', { name: 'Record actions · Report editor' }).click()
  await page.getByRole('menuitem', { name: 'Copy role' }).click()
  const dialog = page.getByRole('dialog', { name: 'Copy role · Report editor' })
  const name = dialog.getByRole('textbox', { name: 'Name' })
  const key = dialog.getByRole('textbox', { name: 'Role key' })
  const create = dialog.getByRole('button', { name: 'Create copy' })
  await expect(create).toBeDisabled()
  await name.fill('New editor')
  await key.fill('editor1')
  await create.click()
  await expect(dialog.getByText('This role key is already in use.')).toBeVisible()
  await expect(name).toHaveValue('New editor')
  await key.fill('editor2')
  await create.click()
  const editor = page.getByRole('dialog', { name: 'Role permissions · New editor' })
  await editor.getByRole('tab', { name: 'Tasks' }).click()
  const tasks = editor.getByRole('switch', { name: 'Task workspace access' })
  await expect(tasks).not.toBeChecked()
  await tasks.click()
  await editor.getByRole('button', { name: 'Back' }).click()
  await page.getByRole('alertdialog', { name: 'Save changes?' }).getByRole('button', { name: 'Yes' }).click()
  await expect(editor).toHaveCount(0)
  expect(saved).toBe(true)
  await expect(source).toBeVisible()
})

test('user card groups authorized commands and restores keyboard launches after a resize', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = selfId
  await directories(page, false, 880)
  const action = { object: 'User', scope: 'record', placements: ['button'], version: 1 }
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { ...action, key: 'check', label: 'Validate user details', button: { position: -100 } },
    { ...action, key: 'send', label: 'Send a welcome message', button: { position: 100 },
      parameters: { message: { kind: 'text', label: 'Message' } } },
  ] } }))
  await page.goto('/crm/User/record/' + personId)
  const card = page.getByRole('region', { name: 'Record' })
  const header = card.locator('[data-card-canvas] > header')
  const row = header.getByRole('group', { name: 'Record actions' })
  const send = row.getByRole('button', { name: 'Send a welcome message' })
  const more = row.getByRole('button', { name: 'Record actions' })
  async function checkHeader() {
    const buttons = await header.getByRole('button').evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect()
      return { center: Math.round(box.top + box.height / 2), height: box.height }
    }))
    expect(new Set(buttons.map(button => button.center)).size).toBe(1)
    expect(new Set(buttons.map(button => button.height))).toEqual(new Set([32]))
  }
  async function checkWide() {
    await expect(send).toBeVisible()
    await expect(more).toHaveCount(0)
    const group = row.getByRole('group')
    await expect(group.getByRole('button', { name: 'Roles and groups' })).toBeVisible()
    await expect(group.getByRole('button', { name: 'Accounts' })).toBeVisible()
    expect(await row.getByRole('button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))))
      .toEqual(['Validate user details', 'Roles and groups', 'Accounts', 'Favorite', 'Send a welcome message'])
    await checkHeader()
  }
  await checkWide()
  await page.setViewportSize({ width: 360, height: 740 })
  await expect(more).toBeVisible()
  await expect(send).toBeHidden()
  await expect(more).toBeInViewport({ ratio: 1 })
  await checkHeader()
  await expect(more).toHaveCSS('width', '32px')
  await more.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Roles and groups' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Accounts' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /Delete|Open card/ })).toHaveCount(0)
  await page.keyboard.press('End')
  await expect(page.getByRole('menuitem', { name: 'Send a welcome message' })).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Send a welcome message' })
  await expect(dialog.getByRole('textbox', { name: 'Message' })).toBeVisible()
  await expect(dialog.getByRole('combobox')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await page.setViewportSize({ width: 1300, height: 800 })
  await checkWide()
  await page.goto('/crm/User/record/' + selfId)
  await expect(send).toBeVisible()
  await expect(row.getByRole('button', { name: 'Accounts' })).toHaveCount(0)
})

test('a directory reader only sees granted user commands and loses a withdrawn launch', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = selfId
  await directories(page)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { users: ['read'] },
  } }))
  let allowed = true
  const action = { object: 'User', scope: 'record', placements: ['button'], version: 1, key: 'review', label: 'Review user' }
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: allowed ? [action] : [] } }))
  await page.goto('/crm/User/record/' + personId)
  const card = page.getByRole('region', { name: 'Record' })
  const row = card.getByRole('group', { name: 'Record actions' })
  const review = row.getByRole('button', { name: 'Review user' })
  await expect(review).toBeEnabled()
  await expect(row.getByRole('button', { name: /Roles and groups|Accounts|Record actions/ })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Reset password' })).toHaveCount(0)
  allowed = false
  await page.reload()
  await expect(row.getByRole('button', { name: 'Favorite' })).toBeEnabled()
  await expect(review).toHaveCount(0)
})

test('a user card saves direct role and group tags and confirms administrator changes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = selfId
  await directories(page)
  let administrator = false
  let aclRevision = 1
  await page.route('**/api/web/admin/iam/accounts/' + personId + '/administrator', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: { administrator, aclRevision } })
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ administrator: !administrator, aclRevision })
    administrator = !administrator
    aclRevision++
    return route.fulfill({ status: 204 })
  })
  let version = 1
  const values: Record<string, unknown> = { name: 'Jordan Riley', login: 'jordan.riley', userType: 'user', roles: [], groups: [] }
  for (const [object, field, id, name] of [
    ['Role', 'roles', roleId, 'Report editor'], ['Group', 'groups', groupId, 'Design team'],
  ]) {
    await page.route('**/api/web/records/' + object + '/query', route => route.fulfill({ json: {
      items: [{ id, version: 1, values: { name } }],
    } }))
    await page.route('**/api/web/records/User/' + personId + '/relations/' + field + '/delta', route => {
      const request = route.request()
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const add = version < 3
      const links = [{ object, id }]
      expect(request.postDataJSON()).toEqual({ version, add: add ? links : [], remove: add ? [] : links })
      values[field] = add ? [{ id, name, canOpen: true }] : []
      return route.fulfill({ json: { id: personId, version: ++version, values } })
    })
  }
  await page.goto('/crm/User/record/' + personId)
  const card = page.getByRole('region', { name: 'Record' })
  const toggle = card.getByRole('switch', { name: 'Administrator' })
  const dialog = page.getByRole('dialog')
  for (const add of [true, false]) {
    for (const [label, name] of [['Roles', 'Report editor'], ['Groups', 'Design team']]) {
      const before = version
      if (add) {
        await card.getByRole('combobox', { name: label }).click()
        await page.getByRole('option', { name }).click()
        await page.keyboard.press('Tab')
      } else {
        await card.getByRole('link', { name }).hover()
        await card.getByRole('button', { name: 'Remove ' + name }).click()
      }
      await toggle.focus()
      await expect.poll(() => version).toBe(before + 1)
    }
  }
  await toggle.click()
  const confirmation = page.getByRole('alertdialog')
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  await expect(toggle).not.toBeChecked()
  expect(aclRevision).toBe(1)
  for (const action of ['Make administrator', 'Remove administrator']) {
    await toggle.click()
    await confirmation.getByRole('button', { name: action }).click()
    await expect(toggle).toBeChecked({ checked: action === 'Make administrator' })
  }
  expect(aclRevision).toBe(3)
  await card.getByRole('button', { name: 'Reset password' }).click()
  await expect(dialog.getByRole('button', { name: 'Create reset link' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.goto('/crm/User/record/' + selfId)
  await expect(card.getByRole('button', { name: 'Reset password' })).toHaveCount(0)
  await card.getByRole('button', { name: 'Change password' }).click()
  const passwords = { currentPassword: registration.password, newPassword: registration.password + 'New' }
  await page.route('**/api/web/iam/password/change', route => {
    expect(route.request().postDataJSON()).toEqual(passwords)
    iam.state = 'login_required'
    return route.fulfill({ status: 204 })
  })
  await dialog.locator('input[name="currentPassword"]').fill(passwords.currentPassword)
  await dialog.locator('input[name="newPassword"]').fill(passwords.newPassword)
  await dialog.getByRole('button', { name: 'Save password' }).click()
  await expect(page).toHaveURL('/login')
})

test('an administrator invites from Users and manages another account from its row and card', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = selfId
  await directories(page)
  const changes: string[] = []
  await page.route('**/api/web/admin/iam/accounts/' + personId + '/*', route => {
    const req = route.request()
    if (req.url().endsWith('/administrator')) return route.fallback()
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.url().endsWith('/password-reset')) {
      expect(req.postData()).toBeNull()
      changes.push('reset')
      return route.fulfill({ status: 201, json: {
        expiresAt: '2099-12-01T10:35:12Z', url: new URL(req.url()).origin + '/reset-password#resetKey=fixture',
      } })
    }
    expect(req.url()).toMatch(/\/block$/)
    expect(req.postDataJSON()).toEqual({ blocked: true })
    changes.push('block')
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/User')
  const area = page.getByTestId('work-area')
  const invite = area.getByRole('button', { name: 'Invitation', exact: true })
  await invite.click()
  const dialog = page.getByRole('dialog', { name: 'Accounts' })
  await expect(dialog.getByRole('button', { name: 'Create invitation' })).toBeVisible()
  const close = dialog.getByRole('button', { name: 'Close' })
  await close.click()
  await area.getByRole('button', { name: 'Record actions · Alex Doe' }).click()
  await expect(page.getByRole('menuitem', { name: 'Open card' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Accounts' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await area.getByRole('button', { name: 'Record actions · Jordan Riley' }).click()
  await page.getByRole('menuitem', { name: 'Accounts' }).click()
  await expect(dialog).toContainText('jordan.riley')
  expect(changes).toEqual([])
  await dialog.getByRole('button', { name: 'Create reset link' }).click()
  await expect(dialog.getByRole('textbox', { name: 'One-time link' })).toHaveValue(/resetKey=fixture$/)
  await close.click()
  await area.getByRole('link', { name: 'Jordan Riley' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Accounts' }).click()
  await dialog.getByRole('combobox', { name: 'Action' }).click()
  await expect(page.getByRole('option', { name: 'Invitation' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Block account' }).click()
  expect(changes).toEqual(['reset'])
  await dialog.getByRole('button', { name: 'Confirm block' }).click()
  await expect(dialog).toContainText('Account blocked')
  await close.click()
  expect(changes).toEqual(['reset', 'block'])
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await area.getByRole('tab', { name: 'Roles' }).click()
  await expect(area.getByRole('link', { name: 'Report editor' })).toBeVisible()
  await expect(invite).toHaveCount(0)
})

test('looking up the current administrator points to Profile instead of confirming a reset', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = selfId
  await directories(page)
  await page.route('**/api/web/records/User/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'login', op: 'eq', value: 'alex.doe' })
    return route.fulfill({ json: { items: [{ id: selfId, version: 1, values: { name: 'Alex Doe', login: 'alex.doe' } }] } })
  })
  await page.setViewportSize({ width: 390, height: 720 })
  await page.goto('/crm/User')
  const invite = page.getByRole('button', { name: 'Invitation' })
  await expect(invite).toBeInViewport({ ratio: 1 })
  await invite.click()
  const dialog = page.getByRole('dialog', { name: 'Accounts' })
  await dialog.getByRole('combobox', { name: 'Action' }).click()
  await page.getByRole('option', { name: 'Password reset' }).click()
  await dialog.getByRole('textbox', { name: 'Login' }).fill('alex.doe')
  await dialog.getByRole('button', { name: 'Find account' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Profile')
  await expect(dialog.getByRole('button', { name: 'Create reset link' })).toHaveCount(0)
  await expect(dialog.getByRole('textbox', { name: 'Login' })).toHaveValue('alex.doe')
})
