import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('a shared menu publishes folders, keeps new objects and remembers a personal collapse', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const record = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', version: 1, values: { name: 'One' } }
  const snapshot = {
    workspace: { revision: 1, formatVersion: 1, values: { defaultCountry: 'RU' } as Record<string, unknown> },
    personal: { revision: 2, values: { accentColor: 'blue' } as Record<string, unknown> }, canManage: true,
  }
  const writes: string[] = []
  let published = false
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route(/\/api\/web\/(admin\/)?workspace(\/preferences)?$/, route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: snapshot })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const data = req.postDataJSON()
    const path = new URL(req.url()).pathname
    writes.push(path)
    if (path === '/api/web/admin/workspace') {
      expect(data).toMatchObject({ formatVersion: 1, revision: 1, values: { defaultCountry: 'RU' } })
      const folder = data.values.navigation.find((row: { kind: string }) => row.kind === 'folder')
      expect(folder).toMatchObject({ label: 'Sales', parentId: null })
      expect(data.values.navigation).toContainEqual({ kind: 'object', id: 'object-Order', objectKey: 'Order', parentId: folder.id })
      expect(data.values.navigation).toHaveLength(2)
      snapshot.workspace = { ...data, revision: 2 }
      published = true
    } else {
      expect(data).toMatchObject({ workspaceRevision: 2, revision: 2, values: { accentColor: 'blue' } })
      expect(Object.values(data.values.sidebarFolders)).toEqual([false])
      snapshot.personal = { revision: 3, values: data.values }
    }
    return route.fulfill({ json: snapshot })
  })
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(() => ws.send(JSON.stringify({
      type: selection === 0 ? 'ready' : 'update', cursor: ++selection, selection,
      page: { items: [record], order: [record.id], total: 1, nextCursor: '' },
    })))
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/web/records') return route.fulfill({ json: { revision: 'r',
      items: [...(published ? ['Invoice'] : []), 'Order', 'User'].map(object => ({
        object, actions: ['read'], navigation: object !== 'User',
      })),
    } })
    if (path.endsWith('/views')) return route.fulfill({ json: { items: [], preferences: { version: 0, favorites: [] },
      canCreatePersonal: false, canCreateShared: false } })
    if (path.endsWith('/schema')) return route.fulfill({ json: {
      object: path.split('/').at(-2), revision: 'r', maxHops: 1, titleField: 'name', fields: {
        name: { type: 'short_text', create: false, update: false, multiple: false,
          attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] },
      },
    } })
    return route.fallback()
  })
  await page.goto('/crm/navigation')
  await page.getByRole('button', { name: 'Add folder', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: /Menu label/ }).fill('Sales')
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await page.getByRole('button', { name: 'Edit · Order' }).click()
  await dialog.getByRole('combobox', { name: 'Folder' }).click()
  await page.getByRole('option', { name: 'Sales' }).click()
  await dialog.getByRole('button', { name: 'Apply' }).click()
  expect(writes).toEqual([])
  await page.getByRole('button', { name: 'Save menu' }).click()
  await expect(page.getByText('Menu saved')).toBeVisible()
  await page.goto('/crm/Order')
  const menu = page.locator('[data-shell=menu]')
  const folder = menu.getByRole('button', { name: 'Sales' })
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  await expect(menu.getByRole('button', { name: 'Invoice' })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'User', exact: true })).toHaveCount(0)
  await folder.click()
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
  await page.reload()
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
  await expect(menu.getByRole('button', { name: 'Order', exact: true })).toHaveCount(0)
  expect(writes).toEqual(['/api/web/admin/workspace', '/api/web/workspace/preferences'])
})
