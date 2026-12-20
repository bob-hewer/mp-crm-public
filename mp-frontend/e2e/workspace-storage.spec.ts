import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('a delegated storage reader sees assignments without administration commands', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { storage: ['read'] },
  } }))
  await page.route('**/api/web/admin/storage/connections', route =>
    route.fulfill({ json: [{ id: 'local', name: 'Local', type: 'local' }] }))
  await page.route('**/api/web/admin/storage/assignments', route =>
    route.fulfill({ json: [{ purpose: 'backups', primaryId: 'local', replicaId: null }] }))
  await page.goto('/crm/general')
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'System', exact: true }).click()
  await expect(page.getByRole('group', { name: 'Backup archives' })).toContainText('Local')
  await expect(page.getByRole('button', { name: 'Test connections' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'New connection' })).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Replica' })).toHaveCount(0)
  await expect(menu.getByRole('button', { name: 'Users and access', exact: true })).toHaveCount(0)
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
  await page.goto('/crm/storage')
  const backup = page.getByRole('group', { name: 'Backup archives' })
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: /Remove connection/ })
  await expect(confirmation.getByRole('button', { name: 'Remove' })).toHaveCSS('height', '32px')
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirmation).toBeHidden()
  expect(calls).toEqual([])
  await backup.getByRole('combobox', { name: 'Replica' }).click()
  await page.getByRole('option', { name: 'Reserve' }).click()
  await backup.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => calls).toEqual([{ path: 'assignments/backups', data: { primaryId: 'local', replicaId: id } }])
  await expect(backup.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(probes).toBe(0)
  await page.getByRole('button', { name: 'Test connections' }).click()
  await expect(backup).toContainText('Healthy')
  expect(probes).toBe(1)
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
  await expect(tabs.getByRole('tab')).toHaveText(['Storage', 'Audit log', 'Background jobs'])
  const audit = tabs.getByRole('tab', { name: 'Audit log' })
  await expect(audit).toHaveAttribute('aria-selected', 'true')
  await tabs.getByRole('tab', { name: 'Storage' }).click()
  await expect(page).toHaveURL('/crm/storage')
  await page.goBack()
  await expect(audit).toHaveAttribute('aria-selected', 'true')
  await page.goForward()
  await expect(page).toHaveURL('/crm/storage')
  await page.reload()
  await expect(tabs.getByRole('tab', { name: 'Storage' })).toHaveAttribute('aria-selected', 'true')
})
