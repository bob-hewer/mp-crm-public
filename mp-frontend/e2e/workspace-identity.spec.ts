import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('a role card assigns a specific member and publishes a revision-bound resource permission', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
  const userId = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
  const revision = '4'.repeat(64)
  const actions = ['read', 'update']
  const definition = {
    objects: { ownerField: 'createdBy', actions: {
      create: 'none', read: 'all', update: 'own', delete: 'none', assign: 'all', relate: 'all',
      archive: 'none', restore: 'none', read_feed: 'own', comment: 'all', attach: 'all', protected_fields: 'none',
    } },
    admin: { metadata: { read: true, update: false } }, files: { logs: { read: false, delete: false } },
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
  await page.routeWebSocket('**/api/web/live', ws => {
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
  await page.route('**/api/web/admin/acl/roles/report_editor', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { revision, definition } })
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.postDataJSON()).toEqual({ revision, definition: { ...definition, files: { logs: { read: true, delete: false } } } })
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
  await card.getByRole('button', { name: 'Role permissions' }).click()
  await page.setViewportSize({ width: 390, height: 420 })
  await dialog.getByRole('checkbox', { name: 'Read · Logs' }).click()
  const save = dialog.getByRole('button', { name: 'Save permissions' })
  await expect(save).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('checkbox', { name: 'Read · Logs' })).toBeChecked()
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(published).toBe(true)
})

test('directory and settings grants open only the permitted tabs without administrator controls', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const revision = '4'.repeat(64)
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: ['Role', 'User', 'Group'].map(object => ({ object, navigation: false, actions: ['read'] })),
  } }))
  let grant = 'users'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { [grant]: ['read'] },
  } }))
  const menu = page.locator('[data-shell=menu]')
  const entry = (name: string) => menu.getByRole('button', { name, exact: true })
  await page.route('**/api/web/records/*/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.route('**/api/web/records/*/schema', route => route.fulfill({ json: {
    revision, maxHops: 1, object: new URL(route.request().url()).pathname.split('/').at(-2),
    titleField: 'name', fields: { name: { type: 'short_text', create: false, update: false, multiple: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] } },
  } }))
  await page.routeWebSocket('**/api/web/live', ws => {
    ws.onMessage(() => ws.send(JSON.stringify({
      type: 'ready', cursor: 1, selection: 1, page: { items: [], order: [], total: 0, nextCursor: '' },
    })))
  })
  for (const [resource, visible] of Object.entries({ users: ['Users and access'], roles: ['Users and access'], metadata: ['Objects', 'Catalogs', 'Translations'] })) {
    grant = resource
    await page.goto('/crm/profile')
    for (const name of visible) await expect(entry(name)).toBeVisible()
    for (const name of ['Users and access', 'Objects', 'Catalogs', 'Translations', 'Metadata', 'System', 'Data transfer']) {
      if (!visible.includes(name)) await expect(entry(name)).toHaveCount(0)
    }
    if (resource !== 'metadata') {
      await entry('Users and access').click()
      await expect(page).toHaveURL(resource === 'users' ? '/crm/User' : '/crm/Group')
      const tabs = page.getByRole('tablist', { name: 'Users and access' })
      await expect(tabs.getByRole('tab')).toHaveText(resource === 'users' ? ['Users'] : ['Groups', 'Roles'])
      await expect(page.getByRole('button', { name: 'Accounts' })).toHaveCount(0)
    }
    await page.goto(resource === 'users' ? '/crm/Role' : '/crm/User')
    await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  }
})
