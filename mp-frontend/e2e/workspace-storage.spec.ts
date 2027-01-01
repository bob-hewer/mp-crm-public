import { expect, test } from './iam'
import { openLiveWorkspace, watchWorkspace } from './workspace-fixture'
import type { Page } from '@playwright/test'

test.use({ locale: 'en-US' })

test.beforeEach(async ({ page }) => {
  await page.route('**/api/web/admin/storage/oauth', route => route.fulfill({ json: [] }))
})

test('a delegated storage reader sees assignments without administration commands', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const id = '2e057f4e-27d2-4c1b-a741-65f997c0673c'
  await page.route('**/api/web/admin/storage/oauth', route => route.fulfill({ json: ['yandex_disk'] }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { storage: ['read'] },
  } }))
  await page.route('**/api/web/admin/storage/connections', route =>
    route.fulfill({ json: [
      { id: 'local', name: 'Local', type: 'local' },
      { id, name: 'Office', type: 'yandex_disk', oauth: true },
    ] }))
  await page.route('**/api/web/admin/storage/assignments', route =>
    route.fulfill({ json: [{ purpose: 'backups', primaryId: 'local', replicaId: null }] }))
  let probes = 0
  await page.route('**/api/web/admin/storage/connections/*/status', route => {
    expect(route.request().method()).toBe('GET')
    if (route.request().url().endsWith('/connections/local/status')) return route.fulfill({ json: { id: 'local', reachable: true } })
    expect(route.request().url()).toContain('/connections/' + id + '/status')
    probes++
    return probes === 1 ? route.fulfill({ json: { id, reachable: true } })
      : route.fulfill({ status: 403, json: { error: 'storage_forbidden' } })
  })
  await page.goto('/crm/general')
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'System', exact: true }).click()
  await expect(page.getByRole('group', { name: 'Backup archives' })).toContainText('Local')
  await expect(page.getByRole('button', { name: 'Test connections' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'New connection' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add local folder' })).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Replica' })).toHaveCount(0)
  const local = page.getByRole('list', { name: 'Local folders' }).getByRole('listitem')
  await expect(local).toHaveCount(1)
  await expect(local).toContainText('Local disk')
  await expect(local).toContainText('Backup archives · Primary')
  await expect(local).toContainText('Not checked')
  await local.getByRole('button', { name: 'Check' }).click()
  await expect(local).toContainText('Folder or parent can be listed')
  await expect(menu.getByRole('button', { name: 'Users and access', exact: true })).toHaveCount(0)
  await menu.getByRole('button', { name: 'Integrations', exact: true }).click()
  await expect(page.getByRole('tablist', { name: 'Integrations' }).getByRole('tab')).toHaveText(['Storage'])
  await expect(page).toHaveURL('/crm/storage-connections')
  const list = page.getByRole('list', { name: 'Connections' })
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(page.getByRole('heading', { name: /^Connections\s*1$/ })).toBeVisible()
  await expect(list).not.toContainText('Local disk')
  await expect(local).toHaveCount(0)
  await expect(list).toContainText('Office')
  await expect(list).toContainText('Yandex Disk')
  await expect(page.getByRole('region', { name: 'Catalog' })).toContainText('Yandex Disk')
  expect(probes).toBe(0)
  const office = list.getByRole('listitem').filter({ hasText: 'Office' })
  await expect(office).toContainText('Not assigned')
  await expect(office).toContainText('Not checked')
  await office.getByRole('button', { name: 'Check' }).click()
  await expect(office).toContainText('Folder or parent metadata is readable')
  await expect(page.getByText('Write access and free space are not checked.')).toBeVisible()
  await office.getByRole('button', { name: 'Check' }).click()
  await expect(office).toContainText('You do not have permission to check this connection.')
  await expect(office).not.toContainText('readable')
  expect(probes).toBe(2)
  await expect(page.getByRole('button', { name: /Connect |Add another|Replace credentials|Remove|Add local/ })).toHaveCount(0)
})

test('a failed probe and credential recovery affect only the selected account with the same name', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const first = crypto.randomUUID()
  const second = crypto.randomUUID()
  const probes: string[] = []
  const writes: unknown[] = []
  let release!: () => void
  const response = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/admin/storage/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/storage/')[1]
    if (path === 'oauth') return route.fulfill({ json: [] })
    if (req.method() === 'PUT') {
      expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      writes.push({ path, data: req.postDataJSON() })
      return route.fulfill({ status: 204 })
    }
    expect(req.method()).toBe('GET')
    if (path === 'connections') return route.fulfill({ json: [first, second].map(id => ({ id, name: 'Office', type: 'webdav' })) })
    if (path === 'assignments') return route.fulfill({ json: [
      { purpose: 'files', primaryId: first, replicaId: second },
      { purpose: 'logs', primaryId: second, replicaId: null },
    ] })
    const id = path.split('/')[1]
    expect(path).toBe('connections/' + id + '/status')
    probes.push(id)
    if (id === second) await response
    return route.fulfill({ json: { id, reachable: id === first || !!writes.length } })
  })
  await page.goto('/crm/storage-connections')
  const rows = page.getByRole('list', { name: 'Connections' }).getByRole('listitem')
  const primary = rows.filter({ hasText: first })
  const replica = rows.filter({ hasText: second })
  const button = replica.getByRole('button', { name: 'Check' })
  await expect(replica).toContainText('Files · Replica')
  await expect(replica).toContainText('Logs · Primary')
  await button.click()
  await expect(button).toBeDisabled()
  await expect(replica.getByRole('status')).toContainText('Checking…')
  await primary.getByRole('button', { name: 'Check' }).click()
  await expect(primary.getByRole('status')).toContainText('Collection can be listed')
  release()
  await expect(replica.getByRole('status')).toContainText('Read access failed')
  await expect(primary.getByRole('status')).toContainText('Collection can be listed')
  await replica.getByRole('button', { name: 'Replace credentials' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(second)
  await expect(dialog.getByLabel('Password')).toHaveValue('')
  await dialog.getByLabel('Collection URL').fill('https://dav.example.test/collection')
  await dialog.getByLabel('Username').fill('team')
  await dialog.getByLabel('Password').fill('replacement')
  await dialog.getByLabel('Folder path').fill('archive')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([{ path: 'connections/' + second + '/credentials', data: {
    type: 'webdav', root: 'archive',
    options: { url: 'https://dav.example.test/collection', user: 'team', password: 'replacement' },
  } }])
  await expect(replica.getByRole('status')).toHaveText('Not checked')
  await expect(primary.getByRole('status')).toContainText('Collection can be listed')
  await button.click()
  await expect(replica.getByRole('status')).toContainText('Collection can be listed')
  await expect(replica).not.toContainText('replacement')
  await expect(replica).toContainText('Files · Replica')
  await page.reload()
  await expect(replica.getByRole('status')).toHaveText('Not checked')
  expect(probes).toEqual([second, first, second])
})

test('storage assignment changes only the chosen purpose and probes on request', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const calls: unknown[] = []
  let probes = 0
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/admin/storage/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/storage/')[1]
    if (path === 'oauth') return route.fulfill({ json: [] })
    if (path === 'connections') return route.fulfill({ json: [
      { id: 'local', name: 'Local', type: 'local' }, { id, name: 'Reserve', type: 's3' },
    ] })
    if (path === 'assignments') return route.fulfill({ json: ['files', 'backups', 'logs'].map(purpose => ({
      purpose, primaryId: 'local', replicaId: purpose === 'backups' && calls.length ? id : null,
    })) })
    if (path === 'status') {
      probes++
      return route.fulfill({ json: [{ purpose: 'backups', replica: null,
        primary: { id: 'local', type: 'local', health: 'healthy', reachable: true, pendingCopies: 0 } }] })
    }
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.method()).toBe('PUT')
    calls.push({ path, data: req.postDataJSON() })
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/storage-connections')
  const list = page.getByRole('list', { name: 'Connections' })
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).toContainText('Reserve')
  await expect(page.getByRole('button', { name: 'Add local folder' })).toHaveCount(0)
  const remove = list.getByRole('button', { name: 'Remove', exact: true })
  await remove.click()
  const confirmation = page.getByRole('alertdialog', { name: /Remove connection/ })
  await expect(confirmation.getByRole('button', { name: 'Remove' })).toHaveCSS('height', '36px')
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirmation).toBeHidden()
  expect(calls).toEqual([])
  await page.getByRole('button', { name: 'Storage assignments' }).click()
  await expect(page).toHaveURL('/crm/storage')
  await expect(list).toHaveCount(0)
  const disk = page.getByRole('list', { name: 'Local folders' }).getByRole('listitem')
  await expect(disk).toHaveCount(1)
  await expect(disk).toContainText('Local disk')
  await expect(disk.getByRole('button')).toHaveCount(1)
  await expect(disk.getByRole('button', { name: 'Check', exact: true })).toBeVisible()
  const backup = page.getByRole('group', { name: 'Backup archives' })
  await backup.getByRole('combobox', { name: 'Replica' }).click()
  await page.getByRole('option', { name: 'Reserve' }).click()
  await backup.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => calls).toEqual([{ path: 'assignments/backups', data: { primaryId: 'local', replicaId: id } }])
  await expect(backup.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(probes).toBe(0)
  await page.getByRole('button', { name: 'Test connections' }).click()
  await expect(backup).toContainText('Healthy')
  expect(probes).toBe(1)
  await page.getByRole('button', { name: 'Storage connections' }).click()
  await expect(remove).toBeDisabled()
})

test('canceling a new connection returns to the selected purpose with all choices intact', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const archive = { id: crypto.randomUUID(), name: 'Archive', type: 'webdav' }
  let reassigned = false
  await page.route('**/api/web/admin/storage/**', route => {
    expect(route.request().method()).toBe('GET')
    if (route.request().url().endsWith('/oauth')) return route.fulfill({ json: [] })
    if (route.request().url().endsWith('/connections')) return route.fulfill({ json: [
      { id: 'local', name: 'Local', type: 'local' }, archive,
    ] })
    return route.fulfill({ json: ['files', 'backups', 'logs'].map(purpose => ({
      purpose, primaryId: reassigned && purpose === 'files' ? archive.id : 'local', replicaId: null,
    })) })
  })
  await page.setViewportSize({ width: 390, height: 670 })
  await page.goto('/crm/storage')
  const files = page.getByRole('group', { name: 'Files' })
  const logs = page.getByRole('group', { name: 'Logs' })
  await files.getByRole('combobox', { name: 'Replica' }).click()
  await page.getByRole('option', { name: 'Archive' }).click()
  await logs.getByRole('combobox', { name: 'Primary' }).click()
  await page.getByRole('option', { name: 'Archive' }).click()
  const add = logs.getByRole('button', { name: 'New connection' })
  await expect(add).toBeVisible()
  await add.click()
  await expect(page).toHaveURL('/crm/storage-connections')
  await page.reload()
  await page.getByRole('button', { name: 'Connect S3' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL('/crm/storage')
  await expect(add).toBeFocused()
  await expect(add).toBeInViewport({ ratio: 1 })
  await expect(files.getByRole('combobox', { name: 'Replica' })).toContainText('Archive')
  await expect(logs.getByRole('combobox', { name: 'Primary' })).toContainText('Archive')
  await logs.getByRole('button', { name: 'Cancel' }).click()
  await expect(logs.getByRole('combobox', { name: 'Primary' })).toContainText('Local')
  await expect(files.getByRole('button', { name: 'Save' })).toBeEnabled()
  await page.getByRole('button', { name: 'Storage connections' }).click()
  const back = page.getByRole('button', { name: 'Storage assignments · Files' })
  await expect(back).toBeVisible()
  reassigned = true
  await back.click()
  await expect(files.getByRole('combobox', { name: 'Primary' })).toContainText('Archive')
  await expect(files.getByRole('combobox', { name: 'Replica' })).toContainText('No replica')
  await expect(files.getByRole('button', { name: 'Save' })).toBeDisabled()
})

test('a local folder added in System becomes a distinct choice without replacing the pending assignment', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { storage: ['read', 'update'] },
  } }))
  const first = { id: crypto.randomUUID(), name: 'Office', type: 'local' }
  const second = { ...first, id: crypto.randomUUID() }
  const available = [{ id: 'local', name: 'Local', type: 'local' }, first]
  const assignments = [
    { purpose: 'files', primaryId: first.id, replicaId: 'local' },
    { purpose: 'backups', primaryId: 'local', replicaId: null },
    { purpose: 'logs', primaryId: 'local', replicaId: null },
  ]
  const updates: unknown[] = []
  await page.route('**/api/web/admin/storage/**', route => {
    const req = route.request()
    if (req.url().endsWith('/oauth')) return route.fulfill({ json: [] })
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith('/connections') ? available : assignments })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.method() === 'POST') {
      expect(req.url()).toMatch(/\/connections$/)
      expect(req.postDataJSON()).toMatchObject({ type: 'local', root: 'office-2', name: 'Office' })
      available.push(second)
      return route.fulfill({ status: 201, json: second })
    }
    expect(req.method()).toBe('PUT')
    expect(req.url()).toMatch(/\/assignments\/backups$/)
    updates.push(req.postDataJSON())
    Object.assign(assignments[1], req.postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/storage')
  const backup = page.getByRole('group', { name: 'Backup archives' })
  const main = backup.getByRole('combobox', { name: 'Primary' })
  const copy = backup.getByRole('combobox', { name: 'Replica' })
  await main.click()
  await page.getByRole('option', { name: 'Office' }).click()
  await copy.click()
  await page.getByRole('option', { name: 'Local' }).click()
  const local = page.getByRole('list', { name: 'Local folders' })
  await expect(local.getByRole('listitem')).toHaveCount(2)
  await page.getByRole('button', { name: 'Add local folder' }).click()
  const dialog = page.getByRole('dialog', { name: 'New connection' })
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Office')
  await dialog.getByRole('textbox', { name: 'Folder path' }).fill('office-2')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL('/crm/storage')
  await expect(local.getByRole('listitem')).toHaveCount(3)
  await expect(local.getByRole('listitem').filter({ hasText: first.id }).getByRole('button', { name: 'Remove' })).toBeDisabled()
  await expect(local.getByRole('listitem').filter({ hasText: second.id }).getByRole('button', { name: 'Remove' })).toBeEnabled()
  await expect(main).toContainText(first.id)
  await expect(copy).toContainText('Local')
  expect(updates).toEqual([])
  await copy.click()
  await expect(page.getByRole('option', { name: new RegExp(first.id) })).toHaveCount(0)
  await page.getByRole('option', { name: new RegExp(second.id) }).click()
  await backup.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => updates).toEqual([{ primaryId: first.id, replicaId: second.id }])
  await page.reload()
  await expect(copy).toContainText(second.id)
  await expect(page.getByRole('group', { name: 'Files' }).getByRole('combobox', { name: 'Replica' })).toContainText('Local')
  await expect(page.getByRole('group', { name: 'Logs' }).getByRole('combobox', { name: 'Replica' })).toContainText('No replica')
})

test('removing a connection requires one explicit confirmation and allows retry after an error', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  let release!: () => void
  const response = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  await page.route('**/api/web/admin/storage/connections', route => route.fulfill({ json:
    requests < 2 ? [{ id, name: 'Reserve', type: 's3' }] : [],
  }))
  await page.route('**/api/web/admin/storage/assignments', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/storage/connections/' + id, async route => {
    expect(route.request().method()).toBe('DELETE')
    requests++
    await response
    await route.fulfill({ status: requests === 1 ? 503 : 204 })
  })
  await page.goto('/crm/storage-connections')
  const trigger = page.getByRole('button', { name: 'Remove', exact: true })
  await trigger.click()
  const dialog = page.getByRole('alertdialog', { name: /Remove connection/ })
  const remove = dialog.getByRole('button', { name: 'Remove' })
  await expect(dialog).toBeFocused()
  await page.keyboard.press('Enter')
  await page.mouse.click(12, 12)
  await expect(dialog).toBeVisible()
  expect(requests).toBe(0)
  await remove.click()
  await expect.poll(() => requests).toBe(1)
  await expect(remove).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.mouse.click(12, 12)
  await expect(dialog).toBeVisible()
  release()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await remove.click()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toHaveCount(0)
  expect(requests).toBe(2)
})

test('a local folder still used by older files stays in System after a removal conflict', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const item = { id: crypto.randomUUID(), name: 'Former archive', type: 'local' }
  await page.route('**/api/web/admin/storage/connections', route => route.fulfill({ json: [item] }))
  await page.route('**/api/web/admin/storage/assignments', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/storage/connections/' + item.id, route =>
    route.fulfill({ status: 409, json: { error: 'storage_conflict' } }))
  await page.goto('/crm/storage')
  await page.getByRole('button', { name: 'Remove' }).click()
  const dialog = page.getByRole('alertdialog', { name: /Remove connection/ })
  await dialog.getByRole('button', { name: 'Remove' }).click()
  await expect(dialog.getByRole('alert')).toContainText('This connection is still in use')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('list', { name: 'Local folders' })).toContainText(item.name)
})

test('connection editor keeps actions on screen and preserves the draft for a corrected submission', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const names: string[] = []
  let release!: () => void
  const response = new Promise<void>(resolve => { release = resolve })
  const saved = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', name: 'Corrected', type: 'local' }
  await page.route('**/api/web/admin/storage/assignments', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/storage/connections', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: names.length === 2 ? [saved] : [] })
    names.push(route.request().postDataJSON().name)
    await response
    if (names.length === 1) return route.fulfill({ status: 400 })
    await route.fulfill({ status: 201, json: saved })
  })
  await page.goto('/crm/storage')
  const trigger = page.getByRole('button', { name: 'Add local folder' })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'New connection' })
  const name = dialog.getByRole('textbox', { name: 'Name', exact: true })
  const save = dialog.getByRole('button', { name: 'Save' })
  await expect(dialog).toHaveCSS('width', '688px')
  await page.setViewportSize({ width: 390, height: 270 })
  await name.fill('Draft')
  await expect(save).toBeInViewport({ ratio: 1 })
  await dialog.getByRole('textbox', { name: 'Folder path' }).fill('backups')
  await expect(dialog.getByRole('heading', { name: 'New connection', level: 2 })).toBeInViewport({ ratio: 1 })
  await expect(save).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(name).toHaveValue('Draft')
  expect(names).toEqual([])
  await save.click()
  await expect(save).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  release()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(name).toHaveValue('Draft')
  await name.fill('Corrected')
  await expect(dialog.getByRole('textbox', { name: 'Folder path' })).toHaveValue('backups')
  await save.click()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(page.getByRole('list', { name: 'Local folders' })).toContainText(saved.name)
  expect(names).toEqual(['Draft', 'Corrected'])
})

test('system keeps the authorized tab on direct links, Back, Forward and reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/admin/storage/connections', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/storage/assignments', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/audit?*', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/audit')
  const menu = page.locator('[data-shell=menu]').getByRole('button', { name: 'System', exact: true })
  const tabs = page.getByRole('tablist', { name: 'System' })
  await expect(menu).toHaveAttribute('aria-current', 'page')
  await expect(tabs.getByRole('tab')).toHaveText(['Storage', 'Audit log', 'Background jobs', 'Environment variables'])
  const audit = tabs.getByRole('tab', { name: 'Audit log' })
  await expect(audit).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('table', { name: 'Audit log' })).toBeVisible()
  await expect(page.getByTestId('work-area').getByRole('heading', { level: 1 })).toHaveText(['System'])
  await tabs.getByRole('tab', { name: 'Storage' }).click()
  await expect(page).toHaveURL('/crm/storage')
  await page.goBack()
  await expect(audit).toHaveAttribute('aria-selected', 'true')
  await page.goForward()
  await expect(page).toHaveURL('/crm/storage')
  await page.reload()
  await expect(tabs.getByRole('tab', { name: 'Storage' })).toHaveAttribute('aria-selected', 'true')
})

test.describe('a jobs monitor', () => {
  const job = { id: '87581744-fc40-4e03-bc8e-dfd34f388f11', group: 'bulk', kind: 'record_export',
    state: 'running', attempts: 1, processed: 24, createdAt: '2026-04-03T08:00:00Z', canCancel: true }

  test.beforeEach(async ({ page, iam }) => {
    iam.state = 'authenticated'
    await page.route('**/api/web/workspace', route => route.fulfill({ json: {
      workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
      canManage: false, adminActions: { jobs: ['read'] },
    } }))
    await page.route('**/api/web/admin/jobs/groups', route => route.fulfill({ json: [] }))
    await page.route('**/api/web/admin/jobs/runs?*', route => route.fulfill({ json: [job,
      { ...job, id: '67581744-fc40-4e03-bc8e-dfd34f388f11', kind: 'record_import', canCancel: undefined },
    ] }))
  })

  test('finds status and authorized commands in System', async ({ page }) => {
    await openLiveWorkspace(page, '/crm/jobs')
    const menu = page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })
    await expect(menu.getByRole('button')).toHaveText(['System'])
    const tabs = page.getByRole('tablist', { name: 'System' })
    await expect(tabs.getByRole('tab')).toHaveText(['Background jobs'])
    const area = page.getByTestId('work-area')
    const run = area.getByRole('row', { name: /Record export/ })
    await expect(run).toContainText('Running')
    await expect(area.getByRole('heading', { level: 1 })).toHaveText(['System'])
    await area.getByRole('row', { name: /Record import/ }).getByRole('button', { name: /Record actions ·/ }).click()
    await expect(page.getByRole('menuitem', { name: 'Details' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Cancel job' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(area.getByRole('button', { name: 'Update one record' })).toHaveCount(0)
    await run.getByRole('button', { name: 'Record actions · ' + job.id }).click()
    await expect(page.getByRole('menuitem', { name: 'Cancel job' })).toBeVisible()
    await page.getByRole('menuitem', { name: 'Details' }).click()
    const details = page.getByRole('dialog', { name: 'Details' })
    await expect(details).toContainText(job.id)
    await page.keyboard.press('Escape')
    await expect(details).toHaveCount(0)
  })

  for (const screen of ['audit', 'storage', 'storage-connections', 'environment', 'integrations', 'webhooks']) {
    test(`cannot open /crm/${screen} directly and can return to jobs through System`, async ({ page }) => {
      await openLiveWorkspace(page, '/crm/' + screen)
      await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
      const menu = page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })
      await expect(menu.getByRole('button')).toHaveText(['System'])
      await menu.getByRole('button', { name: 'System' }).click()
      await expect(page).toHaveURL('/crm/jobs')
      await expect(page.getByTestId('work-area').getByRole('row', { name: /Record export/ })).toContainText('Running')
    })
  }
})

test('OAuth replacements survive a conflict and reset independently without a page reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  const id = 'YANDEX_OAUTH_CLIENT_ID'
  const secret = 'YANDEX_OAUTH_CLIENT_SECRET'
  const writes: unknown[] = []
  let reads = 0
  await page.route('**/api/web/admin/environment', route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      writes.push(request.postDataJSON())
      if (writes.length === 1) return route.fulfill({ status: 409, json: { error: 'environment_conflict' } })
    } else reads++
    const n = writes.length
    const configured = n === 2 || n === 3
    const status = { editable: true, apply: 'live', pending: null, oauthReady: configured }
    return route.fulfill({ headers: { ETag: '"v' + n + '"' }, json: [
      { ...status, name: id, source: n ? 'override' : 'default', default: '', value: n === 0 ? '' : n === 1 ? 'concurrent' : 'mine' },
      { ...status, name: secret, source: configured ? 'override' : 'default', configured },
    ] })
  })
  await page.goto('/crm/environment')
  const area = page.getByTestId('work-area')
  const save = area.getByRole('button', { name: 'Save', exact: true })
  const client = area.getByLabel(id, { exact: true })
  const control = area.getByLabel(secret, { exact: true })
  const secretRow = area.getByRole('row').filter({ has: page.getByText(secret, { exact: true }) })
  await client.pressSequentially('mine')
  const initialReads = reads
  await control.fill('synthetic')
  await save.click()
  await expect(area.getByRole('alert')).toContainText('The data has changed')
  await expect(save).toBeDisabled()
  await area.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(save).toBeEnabled()
  await client.hover()
  await expect(page.getByRole('tooltip')).toHaveText('concurrent')
  await expect(client).toHaveValue('mine')
  await expect(control).toHaveValue('synthetic')
  await save.click()
  await expect(client.locator('xpath=ancestor::tr')).toContainText(/OAuth configured/)
  await expect(client).toHaveValue('mine')
  await expect(control).toHaveValue('')
  await expect(control).toHaveAttribute('placeholder', 'Configured')
  await control.fill('rotated')
  await save.click()
  await expect(control).toHaveValue('')
  await page.setViewportSize({ width: 390, height: 760 })
  await secretRow.getByRole('button', { name: 'Use original source' }).click()
  await expect(secretRow.getByRole('button', { name: 'Undo change' })).toBeVisible()
  await expect(control).toHaveValue('')
  await expect(client).toHaveValue('mine')
  await save.click()
  await expect(client.locator('xpath=ancestor::tr')).toContainText(/OAuth not configured/)
  await expect(control).toHaveAttribute('placeholder', 'Not configured')
  await expect(save).toBeDisabled()
  expect(writes).toEqual([
    { revision: 'v0', changes: [{ name: id, value: 'mine' }, { name: secret, value: 'synthetic' }] },
    { revision: 'v1', changes: [{ name: id, value: 'mine' }, { name: secret, value: 'synthetic' }] },
    { revision: 'v2', changes: [{ name: secret, value: 'rotated' }] },
    { revision: 'v3', changes: [{ name: secret, reset: true }] },
  ])
  expect(reads).toBe(initialReads + 1)
})

test('only an administrator can open and search the installation variables in System', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  iam.preferences = { 'sizes.sideGutter': 16, 'sizes.gutter': 7 }
  await page.setViewportSize({ width: 1650, height: 900 })
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: iam.canManageTheme,
  } }))
  let reads = 0
  await page.route('**/api/web/admin/audit?*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/environment', route => {
    expect(route.request().method()).toBe('GET')
    reads++
    return route.fulfill({ json: [
      { name: 'DB_PASSWORD', configured: true, source: 'file', pending: null, editable: true, apply: 'restart' },
      { name: 'DB_USER', value: 'crm-user', default: '', source: 'process', pending: null, editable: true, apply: 'restart' },
      { name: 'WORKFLOW_HTTP_ORIGINS', value: '', default: '', source: 'default', pending: null, editable: true, apply: 'restart' },
    ] })
  })
  await page.goto('/crm/audit')
  const area = page.getByTestId('work-area')
  const tab = area.getByRole('tab', { name: 'Environment variables' })
  await expect(tab).toBeVisible()
  await tab.click()
  await expect(page).toHaveURL('/crm/environment')
  const table = area.getByRole('table', { name: 'Environment variables' })
  await expect(table.getByRole('columnheader')).toHaveText(['Variable', 'Value'])
  await expect(table.getByRole('cell')).toHaveText(['DB_PASSWORD', '', 'DB_USER', '', 'WORKFLOW_HTTP_ORIGINS', ''])
  const user = table.getByLabel('DB_USER', { exact: true })
  const password = table.getByLabel('DB_PASSWORD', { exact: true })
  await expect(user).toHaveValue('crm-user')
  await expect(user).not.toBeEditable()
  const panel = (await area.getByRole('tabpanel', { name: 'Environment variables' }).boundingBox())!
  expect(await table.boundingBox()).toMatchObject({ x: panel.x + 16, y: panel.y + 7, width: 640 })
  expect(await table.getByRole('columnheader').evaluateAll(headers =>
    headers.map(header => header.getBoundingClientRect().width))).toEqual([320, 320])
  await expect(password).toHaveAttribute('type', 'password')
  await expect(password).toHaveAttribute('placeholder', 'Configured')
  await expect(password).toHaveValue('')
  await expect(password).not.toBeEditable()
  await area.getByRole('button', { name: 'Search', exact: true }).click()
  await area.getByRole('textbox', { name: 'Search', exact: true }).fill('WORKFLOW_HTTP_ORIGINS')
  await expect(table.getByRole('row')).toHaveCount(2)
  await expect(table.getByLabel('WORKFLOW_HTTP_ORIGINS', { exact: true })).toHaveAttribute('placeholder', 'Disabled')
  await page.setViewportSize({ width: 390, height: 760 })
  await page.reload()
  await expect(user).toHaveValue('crm-user')
  await expect(table.getByRole('columnheader')).toHaveText(['Variable', 'Value'])
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const authorizedReads = reads

  iam.canManageTheme = false
  await page.reload()
  await expect(area.getByText('Access denied or the item is no longer available')).toBeVisible()
  await expect(tab).toHaveCount(0)
  await expect(table).toHaveCount(0)
  expect(reads).toBe(authorizedReads)
})

test('the empty storage catalog creates independent S3 connections without assigning them', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const saved: { name: string; id: string; type: string }[] = []
  const writes: unknown[] = []
  await page.route('**/api/web/admin/storage/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/storage/')[1]
    if (path === 'oauth') return route.fulfill({ json: [] })
    if (req.method() === 'GET') return route.fulfill({ json: path === 'connections' ? saved : [] })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.method()).toBe('POST')
    expect(path).toBe('connections')
    const data = req.postDataJSON()
    writes.push(data)
    const added = { id: crypto.randomUUID(), name: data.name, type: data.type }
    saved.push(added)
    return route.fulfill({ status: 201, json: added })
  })
  await page.goto('/crm/storage-connections')
  const tabs = page.getByRole('tablist', { name: 'Integrations' })
  await expect(tabs.getByRole('tab')).toHaveText(['API', 'Outgoing webhooks', 'Storage'])
  const catalog = page.getByRole('region', { name: 'Catalog' })
  const buttons = catalog.getByRole('button')
  await expect(buttons).toHaveCount(3)
  const rows = await buttons.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
  expect(new Set(rows).size).toBe(1)
  for (const name of ['First', 'Second']) {
    await catalog.getByRole('button', { name: name === 'First' ? 'Connect S3' : 'Add another account S3' }).click()
    const dialog = page.getByRole('dialog', { name: /S3/ })
    await expect(dialog.getByRole('combobox')).toHaveCount(0)
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
    await dialog.getByRole('textbox', { name: 'Bucket', exact: true }).fill(name.toLowerCase())
    await dialog.getByLabel('Access key ID').fill('access')
    const save = dialog.getByRole('button', { name: 'Save' })
    await expect(save).toBeDisabled()
    await dialog.getByLabel('Secret access key').fill('fixture')
    await save.click()
    const list = page.getByRole('list', { name: 'Connections' })
    await expect(list).toContainText(name)
    await expect(list).not.toContainText('fixture')
  }
  expect(writes).toEqual(['First', 'Second'].map(name => ({
    name, type: 's3', root: '', options: { bucket: name.toLowerCase(), access_key_id: 'access', secret_access_key: 'fixture' },
  })))
  await page.reload()
  await expect(page.getByRole('list', { name: 'Connections' }).getByRole('listitem')).toHaveCount(2)
})

async function yandexDisk(page: Page, baseURL: string | undefined, initial: 'new' | 'revoked') {
  const disk = { id: crypto.randomUUID(), name: 'Studio', type: 'yandex_disk', oauth: true }
  const callback = baseURL + '/api/web/admin/storage/oauth/yandex_disk/callback'
  let attempt = 0
  let saved = initial === 'revoked'
  let reachable = false
  let configured = true
  await page.route('https://oauth.yandex.ru/**', route => route.fulfill({ contentType: 'text/html',
    body: '<a href="' + callback + '?state=fixture&code=temporary">Return</a>' }))
  await page.route('**/api/web/admin/storage/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/storage/')[1]
    if (path === 'oauth') return route.fulfill({ json: configured ? ['yandex_disk'] : [] })
    if (path === 'assignments') return route.fulfill({ json: [] })
    if (path === 'connections') {
      expect(req.method()).toBe('GET')
      return route.fulfill({ json: saved ? [disk] : [] })
    }
    if (path === 'connections/' + disk.id + '/status') return route.fulfill({ json: { id: disk.id, reachable } })
    if (path === 'oauth/yandex_disk/callback') return route.fulfill({ status: 303,
      headers: { Location: '/crm/storage-connections#oauth=return-' + attempt } })
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = req.postDataJSON()
    const setup = { type: 'yandex_disk', name: 'Studio', ...(saved ? { connectionId: disk.id } : {}) }
    if (path === 'oauth/start') {
      expect(body).toEqual(setup)
      attempt++
      return route.fulfill({ json: { url: 'https://oauth.yandex.ru/authorize?state=fixture' } })
    }
    const draftId = 'draft-' + attempt
    if (path === 'oauth/resume') {
      expect(body).toEqual({ returnId: 'return-' + attempt })
      return route.fulfill({ json: { ...setup, result: 'ready', draftId } })
    }
    if (path === 'folders/list') {
      expect(body).toEqual(body.parent ? { draftId, parent: body.parent } : { draftId })
      return route.fulfill({ json: { folders: body.parent ? [] : [{ id: 'Office', name: 'Office' }] } })
    }
    if (path === 'folders/create') {
      expect(body).toEqual({ draftId, parent: 'Office', name: 'Archive' })
      return route.fulfill({ status: 201, json: { id: 'Office/Archive', name: 'Archive' } })
    }
    expect(path).toBe('oauth/save')
    if (saved) {
      expect(body).toEqual({ draftId })
      if (attempt === 1) return route.fulfill({ status: 409, json: { error: 'storage_conflict' } })
      reachable = true
    } else {
      expect(body).toEqual({ draftId, name: 'Studio', folder: 'Office/Archive' })
      saved = true
    }
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/storage-connections')
  const dialog = page.getByRole('dialog', { name: /Yandex Disk/ })
  const signIn = async () => {
    await expect(dialog.getByLabel('Access token')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Sign in with Yandex' }).click()
    const [resume] = await Promise.all([
      page.waitForResponse('**/api/web/admin/storage/oauth/resume'),
      page.getByRole('link', { name: 'Return' }).click(),
    ])
    expect(resume.ok()).toBe(true)
    await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Studio')
    await expect(page).toHaveURL('/crm/storage-connections')
  }
  const row = page.getByRole('listitem').filter({ hasText: 'Studio' })
  return { dialog, row, signIn, attempts: () => attempt, isSaved: () => saved, disableOAuth: () => { configured = false } }
}

test('Yandex Disk saves a new connection with a nested folder across reload', async ({ page, iam, baseURL }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const { dialog, row, signIn, attempts, isSaved } = await yandexDisk(page, baseURL, 'new')
  await page.getByRole('button', { name: 'Connect Yandex Disk' }).click()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Studio')
  await signIn()
  await dialog.getByRole('button', { name: 'Office' }).click()
  await dialog.getByRole('textbox', { name: 'New folder name' }).fill('Archive')
  await dialog.getByRole('button', { name: 'Create folder' }).click()
  await dialog.getByRole('button', { name: 'Archive' }).click()
  await dialog.getByRole('button', { name: 'Use this folder' }).click()
  await expect(dialog).toContainText('Office/Archive')
  expect(isSaved()).toBe(false)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(row).toHaveCount(1)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Add another account Yandex Disk' })).toBeVisible()
  await expect(row).toHaveCount(1)
  expect(attempts()).toBe(1)
})

test('Yandex Disk requires the original account after revocation', async ({ page, iam, baseURL }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const { dialog, row, signIn, attempts, disableOAuth } = await yandexDisk(page, baseURL, 'revoked')
  await row.getByRole('button', { name: 'Check' }).click()
  await expect(row).toContainText('expired or was revoked')
  await row.getByRole('button', { name: 'Replace credentials' }).click()
  await signIn()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toContainText('Use the original account')
  await signIn()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)
  await row.getByRole('button', { name: 'Check' }).click()
  await expect(row).toContainText('Check passed')
  disableOAuth()
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(row).toContainText('configure Yandex OAuth')
  await expect(row.getByRole('button', { name: 'Replace credentials' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /account Yandex Disk/ })).toHaveCount(0)
  expect(attempts()).toBe(2)
})

test('Google Drive returns to the same setup and needs a folder and explicit save', async ({ page, iam, baseURL }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const existing = { id: crypto.randomUUID(), name: 'NAS', type: 'webdav' }
  const saved = { id: crypto.randomUUID(), name: 'Studio', type: 'google_drive', oauth: true }
  const writes: unknown[] = []
  let starts = 0
  let resumes = 0
  const callback = baseURL + '/api/web/admin/storage/oauth/google_drive/callback'
  await page.context().addCookies([{ name: 'browser-session', value: 'same-tab', url: callback, sameSite: 'Lax', httpOnly: true }])
  await page.route('https://accounts.google.com/**', route => route.fulfill({ contentType: 'text/html',
    body: '<a href="' + callback + '?state=fake&' + (starts === 1 ? 'error=access_denied' : 'code=temporary') + '">Return</a>' }))
  await page.route('**/api/web/admin/storage/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/storage/')[1].split('?')[0]
    if (path === 'oauth') return route.fulfill({ json: ['google_drive'] })
    if (path === 'connections') return route.fulfill({ json: [
      { id: 'local', name: 'Local', type: 'local' }, existing, ...(writes.length ? [saved] : []),
    ] })
    if (path === 'assignments') return route.fulfill({ json: [{ purpose: 'files', primaryId: 'local', replicaId: null }] })
    if (path === 'oauth/google_drive/callback') {
      expect(await req.headerValue('cookie')).toContain('browser-session=same-tab')
      return route.fulfill({ status: 303,
        headers: { Location: '/crm/storage-connections#oauth=return-' + starts, 'Referrer-Policy': 'no-referrer' } })
    }
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = req.postDataJSON()
    if (path === 'oauth/start') {
      starts++
      expect(body).toEqual({ type: 'google_drive', name: 'Studio' })
      return route.fulfill({ json: { url: 'https://accounts.google.com/o/oauth2/v2/auth?state=fake' } })
    }
    if (path === 'oauth/resume') {
      resumes++
      expect(body).toEqual({ returnId: 'return-' + starts })
      return route.fulfill({ json: { name: 'Studio', type: 'google_drive',
        ...(starts === 1 ? { result: 'cancelled' } : { result: 'ready', draftId: 'pending' }) } })
    }
    if (path === 'folders/list') {
      expect(body).toEqual(body.parent ? { draftId: 'pending', parent: body.parent } : { draftId: 'pending' })
      if (body.parent === '@shared-with-me') return route.fulfill({ json: {
        readOnly: true, folders: [{ id: 'invited', name: 'Reports' }],
      } })
      if (body.parent === '@shared-drives') return route.fulfill({ json: {
        readOnly: true, folders: [{ id: 'team', name: 'Studio' }],
      } })
      if (body.parent === 'team') return route.fulfill({ json: {
        readOnly: true, folders: [{ id: 'nested', name: 'Reports' }],
      } })
      expect([undefined, 'chosen', 'invited', 'nested']).toContain(body.parent)
      return route.fulfill({ json: { folders: body.parent ? [] : [{ id: 'old', name: 'Reports' }] } })
    }
    if (path === 'folders/create') {
      expect(body).toEqual({ draftId: 'pending', name: 'Reports' })
      return route.fulfill({ json: { id: 'chosen', name: 'Reports' }, status: 201 })
    }
    expect(path).toBe('oauth/save')
    writes.push(body)
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/storage')
  await page.getByRole('combobox', { name: 'Replica' }).click()
  await page.getByRole('option', { name: 'NAS' }).click()
  await page.getByRole('button', { name: 'New connection' }).click()
  await page.getByRole('button', { name: 'Connect Google Drive' }).click()
  const dialog = page.getByRole('dialog', { name: /Google Drive/ })
  await expect(dialog).toContainText('full access to Google Drive')
  await expect(dialog.getByLabel('Service account key (JSON)')).toBeAttached()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Studio')
  const warning = page.getByRole('alertdialog', { name: 'Full access to Google Drive' })
  await dialog.getByRole('button', { name: 'Sign in with Google' }).click()
  await expect(warning).toContainText('outside the selected folder')
  await warning.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Studio')
  await expect(page).toHaveURL('/crm/storage-connections')
  expect(starts).toBe(0)
  for (let index = 0; index < 2; index++) {
    await dialog.getByRole('button', { name: 'Sign in with Google' }).click()
    await warning.getByRole('button', { name: 'Continue to Google' }).click()
    const [resume] = await Promise.all([
      page.waitForResponse('**/api/web/admin/storage/oauth/resume'),
      page.getByRole('link', { name: 'Return' }).click(),
    ])
    expect(resume.ok()).toBe(true)
    await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Studio')
    await expect(page).toHaveURL('/crm/storage-connections')
    if (!index) await expect(dialog).toContainText('Sign-in canceled')
    expect(writes).toHaveLength(0)
  }
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await expect(dialog.getByRole('tab', { name: 'My Drive' })).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('button', { name: /Reports.*old/ })).toBeVisible()
  await dialog.getByRole('tab', { name: 'Shared with me' }).click()
  await expect(dialog.getByRole('button', { name: /Reports.*invited/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Create folder' })).toHaveCount(0)
  await dialog.getByRole('button', { name: /Reports.*invited/ }).click()
  await expect(dialog).toContainText('No folders here')
  await expect(dialog.getByRole('button', { name: 'Use this folder' })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Back' }).click()
  await expect(dialog.getByRole('button', { name: /Reports.*invited/ })).toBeVisible()
  await dialog.getByRole('tab', { name: 'Shared drives' }).click()
  await dialog.getByRole('button', { name: /Studio.*team/ }).click()
  await expect(dialog).toContainText('This folder is read-only')
  await expect(dialog.getByRole('button', { name: 'Use this folder' })).toBeDisabled()
  await dialog.getByRole('button', { name: /Reports.*nested/ }).click()
  await dialog.getByRole('button', { name: 'Use this folder' }).click()
  await expect(dialog).toContainText('Reports · nested')
  await dialog.getByRole('button', { name: 'Browse folders' }).click()
  await dialog.getByRole('tab', { name: 'My Drive' }).click()
  await dialog.getByRole('textbox', { name: 'New folder name' }).fill('Reports')
  await dialog.getByRole('button', { name: 'Create folder' }).click()
  await dialog.getByRole('button', { name: /Reports.*chosen/ }).click()
  await dialog.getByRole('button', { name: 'Use this folder' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page).toHaveURL('/crm/storage')
  await expect(page.getByRole('combobox', { name: 'Replica' })).toContainText('NAS')
  expect(resumes).toBe(2)
  expect(writes).toEqual([{ draftId: 'pending', name: 'Studio', folder: 'chosen' }])
  await page.getByRole('button', { name: 'Storage connections' }).click()
  await expect(page).toHaveURL('/crm/storage-connections')
  const row = page.getByRole('listitem').filter({ hasText: 'Studio' })
  await row.getByRole('button', { name: 'Replace credentials' }).click()
  await dialog.getByRole('button', { name: 'Sign in with Google' }).click()
  await expect(warning).toContainText('view, create, edit and delete')
  await warning.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toContainText('The folder will stay the same')
  expect(starts).toBe(2)
})

test('Google Drive links the selected folder to the uploaded service account', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const options = { service_account_credentials: JSON.stringify({ type: 'service_account', client_email: 'crm@example.test' }) }
  const saved = { id: crypto.randomUUID(), name: 'Studio', type: 'google_drive' }
  const created: unknown[] = []
  await page.route('**/api/web/admin/storage/assignments', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/storage/connections', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: created.length ? [saved] : [] })
    created.push(route.request().postDataJSON())
    return route.fulfill({ status: 201, json: saved })
  })
  await page.route('**/api/web/admin/storage/folders/list', route => {
    const req = route.request()
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const { parent, ...body } = req.postDataJSON()
    expect(body).toEqual({ type: 'google_drive', options })
    const folders = !parent ? [{ id: 'drive', name: 'Shared drive' }] : parent === 'drive' ?
      [{ id: 'archive', name: 'Projects' }, { id: 'active', name: 'Projects' }] : []
    return route.fulfill({ json: { folders } })
  })
  await page.goto('/crm/storage-connections')
  await page.getByRole('button', { name: 'Connect Google Drive' }).click()
  const dialog = page.getByRole('dialog', { name: /Google Drive/ })
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(saved.name)
  await expect(dialog.getByRole('button', { name: 'Sign in with Google' })).toHaveCount(0)
  const upload = (value: string) => dialog.getByLabel('Service account key (JSON)').setInputFiles({
    name: 'key.json', mimeType: 'application/json', buffer: Buffer.from(value),
  })
  const browse = dialog.getByRole('button', { name: 'Browse folders' })
  const save = dialog.getByRole('button', { name: 'Save' })
  await upload('not json')
  await expect(dialog).toContainText('Choose a service account JSON file')
  await expect(browse).toBeDisabled()
  await upload(options.service_account_credentials)
  await browse.click()
  await dialog.getByRole('button', { name: 'Shared drive' }).click()
  await dialog.getByRole('button', { name: /Projects.*active/ }).click()
  await dialog.getByRole('button', { name: 'Use this folder' }).click()
  await expect(save).toBeEnabled()
  await upload(options.service_account_credentials)
  await expect(save).toBeDisabled()
  await browse.click()
  await dialog.getByRole('button', { name: 'Shared drive' }).click()
  await dialog.getByRole('button', { name: /Projects.*active/ }).click()
  await dialog.getByRole('button', { name: 'Use this folder' }).click()
  await save.click()
  await expect(page.getByRole('list', { name: 'Connections' })).toContainText('Studio')
  expect(created).toEqual([{ type: 'google_drive', name: 'Studio', root: '', options: { ...options, root_folder_id: 'active' } }])
})

test.describe('narrow storage catalog', () => {
  test.use({ locale: 'ru-RU' })
  test('WebDAV joins Yandex Disk in Integrations while local folders stay in System', async ({ page, iam }) => {
    iam.state = 'authenticated'
    iam.canManageTheme = true
    const list = [
      { id: 'local', name: 'Local', type: 'local' },
      { id: crypto.randomUUID(), name: 'Архив', type: 'local' },
      { id: crypto.randomUUID(), name: 'Рабочий диск', type: 'yandex_disk' },
    ]
    const writes: unknown[] = []
    await page.route('**/api/web/admin/storage/assignments', route => route.fulfill({ json: [
      { purpose: 'files', primaryId: list[2].id, replicaId: list[1].id },
    ] }))
    await page.route('**/api/web/admin/storage/connections', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: list })
      expect(route.request().method()).toBe('POST')
      writes.push(route.request().postDataJSON())
      const added = { id: crypto.randomUUID(), name: 'Документы', type: 'webdav' }
      list.push(added)
      return route.fulfill({ status: 201, json: added })
    })
    await page.goto('/crm/storage-connections')
    const rows = page.getByRole('list', { name: 'Подключения' }).getByRole('listitem')
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('Рабочий диск')
    await page.setViewportSize({ width: 360, height: 720 })
    await expect(page.getByRole('button', { name: 'Локальная папка' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Подключить WebDAV' }).click()
    const dialog = page.getByRole('dialog', { name: /WebDAV/ })
    await dialog.getByRole('textbox', { name: 'Название', exact: true }).fill('Документы')
    await dialog.getByLabel('Адрес коллекции').fill('https://dav.example.test/collection')
    await dialog.getByLabel('Пользователь').fill('crm')
    await dialog.getByLabel('Пароль').fill('example')
    await dialog.getByLabel('Путь к папке').fill('reports')
    await dialog.getByRole('button', { name: 'Сохранить' }).click()
    await expect(rows).toHaveCount(2)
    await expect(page.getByRole('heading', { name: /^Подключения\s*2$/ })).toBeVisible()
    expect(writes).toEqual([{ name: 'Документы', type: 'webdav', root: 'reports',
      options: { url: 'https://dav.example.test/collection', user: 'crm', password: 'example' } }])
    const previous = rows.filter({ hasText: 'Рабочий диск' })
    await expect(previous).toContainText('Яндекс Диск')
    await expect(previous.getByRole('button', { name: 'Удалить' })).toBeDisabled()
    await expect(rows.filter({ hasText: 'Архив' })).toHaveCount(0)
    await rows.last().scrollIntoViewIfNeeded()
    await expect(rows.last().getByRole('button', { name: 'Удалить' })).toBeInViewport({ ratio: 1 })
    await previous.getByRole('button', { name: 'Обновить доступ' }).click()
    await expect(page.getByRole('dialog', { name: /Яндекс Диск/ }).getByLabel('Название')).toHaveValue('Рабочий диск')
    await expect(page.getByLabel('Токен доступа')).toHaveValue('')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Назначение хранилищ' }).click()
    await expect(page).toHaveURL('/crm/storage')
    const folders = page.getByRole('list', { name: 'Локальные папки' }).getByRole('listitem')
    await expect(folders).toHaveCount(2)
    await expect(folders.filter({ hasText: 'Архив' }).getByRole('button', { name: 'Удалить' })).toBeDisabled()
    const add = page.getByRole('button', { name: 'Локальная папка' })
    await add.scrollIntoViewIfNeeded()
    await expect(add).toBeInViewport({ ratio: 1 })
  })
})

// The old document polls the same endpoint before triggering a full reload.
// Only the new document's settings read can precede its final status message.
async function waitForRestartedEnvironment(page: Page) {
  await page.waitForEvent('framenavigated', frame =>
    frame === page.mainFrame() && new URL(frame.url()).pathname === '/crm/environment')
  const snapshot = await page.waitForResponse(response =>
    response.url().endsWith('/api/web/admin/environment') && response.request().method() === 'GET' && response.ok())
  expect(snapshot.headers()['x-settings-restart']).toBeTruthy()
}

test('workflow origins wait through a restart and reload System once without repeating Save', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const { sessions } = await watchWorkspace(page)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true, aclRevision: 1,
  } }))
  const field = 'WORKFLOW_HTTP_ORIGINS'
  const original = 'https://original.example.org'
  const proposed = 'https://approved.example.org'
  let writes = 0
  let navigations = 0
  let ready = false
  page.on('request', request => { if (request.isNavigationRequest() && request.url().endsWith('/crm/environment')) navigations++ })
  // Draining the daemon closes the personal socket. Its session check can
  // hit the proxy before the initiating PUT has delivered its 202 response.
  await page.route('**/api/web/iam/auth', route => writes && !ready
    ? route.fulfill({ status: 502 }) : route.fallback())
  await page.route('**/api/web/admin/environment', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      writes++
      expect(request.postDataJSON()).toEqual({ revision: 'current', changes: [{ name: field, value: proposed }] })
      const unavailable = page.waitForResponse(r => r.url().endsWith('/api/web/iam/auth') && r.status() === 502)
      await sessions.at(-1)!.close()
      await unavailable
      return route.fulfill({ status: 202, json: { revision: 'trial' } })
    }
    if (writes && !ready) return route.abort('connectionrefused')
    return route.fulfill({
      headers: ready ? { ETag: '"trial"', 'X-Settings-Restart': 'trial' } : { ETag: '"current"' },
      json: [{ name: field, value: ready ? proposed : original, source: ready ? 'override' : 'process',
        original: ready ? { source: 'process', value: original } : undefined, default: '', pending: null, editable: true, apply: 'restart' }],
    })
  })
  await page.goto('/crm/environment')
  const area = page.getByTestId('work-area')
  const input = area.getByLabel(field, { exact: true })
  const save = area.getByRole('button', { name: 'Save', exact: true })
  await expect.poll(() => sessions.length).toBe(1)
  await input.fill(proposed)
  await save.click()
  await expect(area.getByRole('status')).toContainText('Waiting for CRM')
  await expect(input).toHaveValue(proposed)
  await expect(save).toBeDisabled()
  expect(navigations).toBe(1)
  const reloaded = waitForRestartedEnvironment(page)
  ready = true
  await reloaded
  await expect(area.getByText('Changes applied', { exact: true })).toBeVisible()
  await expect(input).toHaveValue(proposed)
  await area.getByRole('button', { name: 'Use original source' }).click()
  await expect(input).toHaveValue(original)
  await area.getByRole('button', { name: 'Undo change' }).click()
  await expect(input).toHaveValue(proposed)
  await expect(save).toBeDisabled()
  expect(navigations).toBe(2)
  expect(writes).toBe(1)
})

test('System keeps the Redis password edit across a lost save response until the restart is confirmed', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  const field = 'REDIS_PASSWORD'
  let writes = 0
  let ready = false
  await page.route('**/api/web/admin/environment', route => {
    if (route.request().method() === 'PUT') {
      writes++
      expect(route.request().postDataJSON()).toEqual({ revision: 'first', changes: [{ name: field, value: 'sample' }] })
      return route.fulfill({ status: 502 })
    }
    if (writes && !ready) return route.fulfill({ status: 502 })
    return route.fulfill({
      headers: ready ? { ETag: '"second"', 'X-Settings-Restart': 'second' } : { ETag: '"first"' },
      json: [{ name: field, configured: true, editable: true, apply: 'restart', pending: null, source: ready ? 'override' : 'process',
        original: ready ? { source: 'process', configured: true } : undefined }],
    })
  })
  await page.goto('/crm/environment')
  const area = page.getByTestId('work-area')
  const input = area.getByLabel(field, { exact: true })
  await expect(input).toHaveAttribute('type', 'password')
  await input.fill('sample')
  await area.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(area.getByRole('status')).toContainText('Waiting for CRM')
  await expect(input).toHaveValue('sample')
  await expect(input).toBeDisabled()
  const reloaded = waitForRestartedEnvironment(page)
  ready = true
  await reloaded
  await expect(area.getByText('Changes applied', { exact: true })).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(area.getByRole('button', { name: 'Use original source' })).toBeVisible()
  expect(writes).toBe(1)
})

test('System reads the rollback reason after losing the save response at the proxy', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  const field = 'WORKFLOW_HTTP_ORIGINS'
  let writes = 0
  await page.route('**/api/web/admin/environment', route => {
    if (route.request().method() === 'PUT') {
      writes++
      return route.fulfill({ status: 503, body: 'Service unavailable' })
    }
    return route.fulfill({
      headers: writes ? { ETag: '"current"', 'X-Settings-Restart': 'trial', 'X-Settings-Failure': 'interrupted' } : { ETag: '"current"' },
      json: [{ name: field, value: 'https://previous.example.org', source: 'process', default: '', pending: null, editable: true, apply: 'restart' }],
    })
  })
  await page.goto('/crm/environment')
  const area = page.getByTestId('work-area')
  const input = area.getByLabel(field, { exact: true })
  await input.fill('https://trial.example.org')
  await Promise.all([waitForRestartedEnvironment(page), area.getByRole('button', { name: 'Save', exact: true }).click()])
  await expect(area.getByRole('alert')).toContainText('CRM restored the previous settings. The restart was interrupted.')
  await expect(input).toHaveValue('https://previous.example.org')
  await expect(area.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  expect(writes).toBe(1)
})

for (const status of [401, 403, 'revoked'] as const) {
  test(`System stops waiting and removes the settings on restart access loss via ${status}`, async ({ page, iam }) => {
    iam.state = 'authenticated'
    iam.canManageTheme = true
    const { sessions } = await watchWorkspace(page)
    await page.route('**/api/web/workspace', route => route.fulfill({ json: {
      workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
      canManage: iam.canManageTheme, aclRevision: iam.canManageTheme ? 1 : 2,
    } }))
    const field = 'WORKFLOW_HTTP_ORIGINS'
    let writes = 0
    let denied = 0
    await page.route('**/api/web/admin/environment', route => {
      if (route.request().method() === 'PUT') {
        writes++
        return route.fulfill({ status: 202, json: { revision: 'trial' } })
      }
      if (writes) {
        denied++
        if (status === 403) iam.canManageTheme = false
        else iam.state = 'login_required'
        if (status === 'revoked') {
          sessions.at(-1)!.send(JSON.stringify({ type: 'revoked' }))
          return route.fulfill({ status: 502 })
        }
        return route.fulfill({ status })
      }
      return route.fulfill({
        headers: { ETag: '"current"' },
        json: [{ name: field, value: '', source: 'default', default: '', pending: null, editable: true, apply: 'restart' }],
      })
    })
    await page.goto('/crm/environment')
    const area = page.getByTestId('work-area')
    const input = area.getByLabel(field, { exact: true })
    await expect.poll(() => sessions.length).toBe(1)
    await input.fill('https://trial.example.org')
    await area.getByRole('button', { name: 'Save', exact: true }).click()
    if (status !== 403) await expect(page).toHaveURL('/login')
    else await expect(area.getByText('Access denied or the item is no longer available')).toBeVisible()
    await expect(input).toHaveCount(0)
    expect(writes).toBe(1)
    expect(denied).toBe(1)
  })
}

test('System recovers the prepared address after a lost save response and waits for sign-in', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  const field = 'HTTP_TRUSTED_ORIGIN'
  const origin = 'https://prepared.example.org'
  let writes = 0
  await page.route('**/api/web/admin/environment', route => {
    if (route.request().method() === 'PUT') {
      writes++
      expect(route.request().postDataJSON()).toEqual({ revision: 'current', changes: [{ name: field, reset: true }] })
      return route.abort('connectionclosed')
    }
    return route.fulfill({
      headers: writes ? { ETag: '"current"', 'X-Settings-Restart': 'trial', 'X-Settings-Login-Origin': origin } : { ETag: '"current"' },
      json: [{ name: field, value: 'https://previous.example.org', source: 'override',
        original: { source: 'process', value: 'https://PREPARED.example.org:443' }, default: '', pending: null, editable: true, apply: 'address' }],
    })
  })
  await page.goto('/crm/environment')
  const area = page.getByTestId('work-area')
  await area.getByRole('button', { name: 'Use original source' }).click()
  const save = area.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  const link = area.getByRole('link', { name: origin, exact: true })
  await expect(link).toHaveAttribute('href', origin + '/crm/environment')
  await expect(area.getByRole('status')).toContainText('Sign in as an administrator')
  await expect(save).toBeDisabled()
  await expect(area.getByText('Changes applied', { exact: true })).toHaveCount(0)
  await expect(page).toHaveURL('/crm/environment')
  expect(writes).toBe(1)
})

test('System keeps a mixed limit edit after rejection and resets it after a checked restart', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  const size = 'MAX_UPLOAD_SIZE_MIB'
  const lifetime = 'SESSION_TTL_MINUTES'
  const client = 'GOOGLE_OAUTH_CLIENT_ID'
  const writes: unknown[] = []
  await page.route('**/api/web/admin/environment', route => {
    if (route.request().method() === 'PUT') {
      writes.push(route.request().postDataJSON())
      if (writes.length === 1) return route.fulfill({ status: 400, json: {
        error: 'invalid_environment', issues: [{ field: size, code: 'invalid_upload_limit' }],
      } })
      return route.fulfill({ status: 202, json: { revision: 'v' + writes.length } })
    }
    const selected = writes.length === 2
    const revision = writes.length >= 2 ? 'v' + writes.length : 'v0'
    const row = (name: string, value: string, updated: string, fallback: string, unit?: string) => ({
      name, unit, default: fallback, editable: true, pending: null, apply: 'restart',
      source: selected ? 'override' : 'process', value: selected ? updated : value,
      original: selected ? { source: 'process', value } : undefined,
    })
    return route.fulfill({
      headers: { ETag: '"' + revision + '"', ...writes.length >= 2 ? { 'X-Settings-Restart': revision } : {} },
      json: [
        row(size, '2', '1', '200', 'MiB'),
        { ...row('MP_EXPRESSION_MAX_HOPS', '2', '2', '2', 'hops'), effective: 4 },
        row(lifetime, '37', '13', '1440', 'minutes'),
        { ...row(client, 'original', 'changed', ''), apply: 'live', oauthReady: false },
        { ...row('METADATA_DIR', '/metadata', '', '/metadata'), source: 'process', editable: false, original: undefined },
      ],
    })
  })
  await page.goto('/crm/environment')
  const area = page.getByTestId('work-area')
  const save = area.getByRole('button', { name: 'Save', exact: true })
  const field = (name: string) => area.getByLabel(name, { exact: true })
  const row = (name: string) => area.getByRole('row').filter({ has: page.getByText(name, { exact: true }) })
  await expect(field('METADATA_DIR')).toHaveValue('/metadata')
  await expect(field('METADATA_DIR')).not.toBeEditable()
  await expect(row('METADATA_DIR').getByRole('button')).toHaveCount(0)
  await expect(field(size)).toHaveValue('2')
  await expect(field('MP_EXPRESSION_MAX_HOPS')).toHaveValue('2')
  await expect(row('MP_EXPRESSION_MAX_HOPS')).toContainText('Effective depth is 4. Changes apply after restart.')
  await expect(field(lifetime)).toHaveValue('37')
  await expect(field(client)).toHaveValue('original')
  await field(client).fill('changed')
  await field(lifetime).fill('13')
  await field(size).fill('0')
  await save.click()
  await expect(area.getByRole('alert')).toContainText(size + ' · Enter a whole number')
  await expect(field(size)).toHaveAttribute('aria-invalid', 'true')
  await expect(field(lifetime)).toHaveValue('13')
  await expect(field(client)).toHaveValue('changed')
  await field(size).fill('1')
  await Promise.all([waitForRestartedEnvironment(page), save.click()])
  await expect(area.getByText('Changes applied', { exact: true })).toBeVisible()
  await expect(field(size)).toHaveValue('1')
  await expect(field(lifetime)).toHaveValue('13')
  await expect(field(client)).toHaveValue('changed')
  for (const name of [client, lifetime, size]) await row(name).getByRole('button', { name: 'Use original source' }).click()
  await expect(field(size)).toHaveValue('2')
  await expect(field('MP_EXPRESSION_MAX_HOPS')).toHaveValue('2')
  await expect(row('MP_EXPRESSION_MAX_HOPS')).toContainText('Effective depth is 4. Changes apply after restart.')
  await expect(field(lifetime)).toHaveValue('37')
  await expect(field(client)).toHaveValue('original')
  await Promise.all([waitForRestartedEnvironment(page), save.click()])
  await expect(area.getByText('Changes applied', { exact: true })).toBeVisible()
  await expect(field(size)).toHaveValue('2')
  await expect(field('MP_EXPRESSION_MAX_HOPS')).toHaveValue('2')
  await expect(row('MP_EXPRESSION_MAX_HOPS')).toContainText('Effective depth is 4. Changes apply after restart.')
  await expect(field(lifetime)).toHaveValue('37')
  await expect(field(client)).toHaveValue('original')
  await expect(area.getByRole('button', { name: 'Use original source' })).toHaveCount(0)
  expect(writes).toEqual([
    ...['0', '1'].map(value => ({ revision: 'v0', changes: [{ name: client, value: 'changed' }, { name: lifetime, value: '13' }, { name: size, value }] })),
    { revision: 'v2', changes: [client, lifetime, size].map(name => ({ name, reset: true })) },
  ])
})
