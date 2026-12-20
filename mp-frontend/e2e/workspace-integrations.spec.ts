import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('an administrator issues an integration and can return to it without redisplaying the key', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const item = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', userId: '09d8cc4f-db6e-498f-a4ba-07086045fecc',
    name: 'Reports', scopes: ['records:read'], createdAt: '2026-03-20T08:30:00Z' }
  let issued = false
  let revoked = false
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/admin/api-keys**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: issued ? [{ ...item, revokedAt: revoked ? item.createdAt : undefined }] : [], more: false,
    } })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.method() === 'POST') {
      expect(req.postDataJSON()).toEqual({ name: item.name, scopes: item.scopes })
      issued = true
      return route.fulfill({ status: 201, json: { ...item, token: 'fixture-only' } })
    }
    expect(req.method()).toBe('DELETE')
    expect(req.url()).toContain('/api-keys/' + item.id)
    revoked = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/integrations')
  await expect(page.getByRole('region', { name: 'Integrations' })).toHaveCSS('padding', '5px 10px')
  await page.getByRole('button', { name: 'New integration' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: /Integration name/ }).fill(item.name)
  await dialog.getByRole('checkbox', { name: 'Read records' }).click()
  await dialog.getByRole('button', { name: 'Issue API key' }).click()
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-only')
  await page.mouse.click(12, 12)
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-only')
  await dialog.getByRole('contentinfo').getByRole('button', { name: 'Close' }).click()
  await page.reload()
  const entry = page.getByRole('article').filter({ hasText: item.name })
  await expect(entry.getByRole('button', { name: 'Rotate key' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'API key' })).toHaveCount(0)
  await entry.getByRole('button', { name: 'Revoke key' }).click()
  expect(revoked).toBe(false)
  await dialog.getByRole('button', { name: 'Revoke key' }).click()
  await expect(entry).toContainText('Revoked')
  await expect(entry.getByRole('button', { name: 'Rotate key' })).toHaveCount(0)
})

test('a delegated API key creator can reopen Integrations without access to other administration screens', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { apiKeys: ['create'] },
  } }))
  await page.goto('/crm/integrations')
  const administration = page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })
  await expect(administration.getByRole('button')).toHaveText(['Integrations'])
  const create = page.getByRole('button', { name: 'New integration' })
  await expect(create).toBeVisible()
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
  await page.goBack()
  await expect(create).toBeVisible()
  await page.goForward()
  await expect(page).toHaveURL('/crm/profile')
  await administration.getByRole('button', { name: 'Integrations' }).click()
  await expect(page).toHaveURL('/crm/integrations')
  await page.reload()
  await expect(create).toBeVisible()
  await page.goto('/crm/storage')
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  await expect(administration.getByRole('button')).toHaveText(['Integrations'])
})
