import type { Page } from '@playwright/test'
import { expect, test } from './iam'
import { expectDanger } from './danger'

test.use({ locale: 'en-US' })

const item = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', userId: '09d8cc4f-db6e-498f-a4ba-07086045fecc',
  name: 'Reports', scopes: ['records:read'], createdAt: '2026-03-20T08:30:00Z' }
const subscription = { id: '4c05a852-167c-4dba-ad46-009222fbdf15', keyId: item.id,
  object: 'Order', actions: ['create'], origin: 'https://receiver.example.org' }

function delegate(page: Page, adminActions: { apiKeys?: string[]; webhooks?: string[]; outgoing?: string[] }) {
  return page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions,
  } }))
}

test('an administrator issues an integration and can return to it without redisplaying the key', async ({ page, iam }) => {
  iam.state = 'authenticated'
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
  await dialog.locator('[data-slot=dialog-footer]').getByRole('button', { name: 'Close' }).click()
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

test('opening a protected dialog cancels Back while a menu resize is still saving', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { apiKeys: ['read', 'create', 'update'] })
  await page.route('**/api/web/admin/api-keys?*', route => route.fulfill({ json: { items: [], more: false } }))
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/theme/preferences', async route => {
    await hold
    await route.fallback()
  })
  await page.goto('/crm/profile')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Integrations' }).click()
  const writing = page.waitForRequest('**/api/web/theme/preferences')
  await page.getByRole('separator', { name: 'Menu width' }).press('ArrowRight')
  await writing
  await page.goBack()
  await page.getByRole('button', { name: 'New integration' }).click()
  const name = page.getByRole('textbox', { name: /Integration name/ })
  await name.fill(item.name)
  release()
  await expect(page.getByText('Settings saved')).toBeVisible()
  await expect(name).toHaveValue(item.name)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('alertdialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Yes' }).click()
  await expect(name).toHaveCount(0)
  await expect(page).toHaveURL('/crm/integrations')
  await page.goBack()
  await expect(page).toHaveURL('/crm/profile')
})

test('browser history cannot dismiss integration input, an in-flight request or its one-time result', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { apiKeys: ['read', 'create', 'update'] })
  await page.route('**/api/web/admin/api-keys?*', route => route.fulfill({ json: { items: [], more: false } }))
  let finish!: () => void
  const issued = new Promise<void>(resolve => { finish = resolve })
  await page.route('**/api/web/admin/api-keys', async route => {
    await issued
    return route.fulfill({ status: 201, json: { ...item, token: 'fixture-only' } })
  })
  await page.goto('/crm/profile')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Integrations' }).click()
  await page.getByRole('button', { name: 'New integration' }).click()
  const dialog = page.getByRole('dialog', { name: 'New integration' })
  const name = dialog.getByRole('textbox', { name: /Integration name/ })
  await name.fill(item.name)
  await page.goBack()
  await expect(name).toHaveValue(item.name)
  await dialog.getByRole('button', { name: 'Issue API key' }).click()
  await expect(name).toBeDisabled()
  await page.goBack()
  await expect(name).toHaveValue(item.name)
  finish()
  const value = dialog.getByRole('textbox', { name: 'API key' })
  await expect(value).toHaveValue('fixture-only')
  await page.goBack()
  await expect(value).toHaveValue('fixture-only')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL('/crm/integrations')
  await page.goBack()
  await expect(page).toHaveURL('/crm/profile')
})

test('a delegated API editor can reopen Integrations without access to other administration screens', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { apiKeys: ['read', 'create', 'update'] })
  await page.route('**/api/web/admin/api-keys?*', route => route.fulfill({ json: { items: [], more: false } }))
  await page.goto('/crm/integrations')
  const administration = page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })
  await expect(administration.getByRole('button')).toHaveText(['Integrations'])
  await expect(page.getByRole('tablist', { name: 'Integrations' }).getByRole('tab')).toHaveText(['API'])
  await expect(page.getByTestId('work-area').getByRole('button', { name: 'Search', exact: true })).toBeVisible()
  const create = page.getByRole('button', { name: 'New integration' })
  await expect(create).toBeVisible()
  await page.route('**/api/web/admin/api-keys', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ name: item.name, scopes: [] })
    return route.fulfill({ status: 201, json: { id: item.id, userId: item.userId, scopes: [], token: 'fixture-only' } })
  })
  await create.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: /Integration name/ }).fill(item.name)
  await dialog.getByRole('button', { name: 'Issue API key' }).click()
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-only')
  await dialog.locator('[data-slot=dialog-footer]').getByRole('button', { name: 'Close' }).click()
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
  await page.goBack()
  await expect(create).toBeVisible()
  await page.goForward()
  await expect(page).toHaveURL('/crm/profile')
  await administration.getByRole('button', { name: 'Integrations' }).click()
  await expect(page).toHaveURL('/crm/integrations')
  await page.reload()
  await expect(create).toBeVisible()
  for (const screen of ['storage', 'webhooks']) {
    await page.goto('/crm/' + screen)
    await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
    await expect(administration.getByRole('button')).toHaveText(['Integrations'])
  }
})

test('workflow trigger permissions leave outgoing subscriptions closed for a key reader', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { apiKeys: ['read'], webhooks: ['update'] })
  await page.route('**/api/web/admin/api-keys?*', route => route.fulfill({ json: { items: [item], more: false } }))
  await page.goto('/crm/integrations')
  await expect(page.getByRole('heading', { name: item.name })).toBeVisible()
  await expect(page.getByRole('tablist', { name: 'Integrations' }).getByRole('tab')).toHaveText(['API'])
  await expect(page.getByRole('button', { name: /Outgoing webhooks|Rotate key|Revoke key|New integration/ })).toHaveCount(0)
  await page.goto('/crm/webhooks')
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
})

test('a key manager opens outgoing subscriptions from Integrations and returns to API with browser history', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { apiKeys: ['read', 'create', 'update'], outgoing: ['read', 'update'] })
  await page.route('**/api/web/admin/api-keys?*', route => route.fulfill({ json: { items: [item], more: false } }))
  await page.route('**/api/web/admin/webhooks?keyId=' + item.id, route => route.fulfill({ json: { items: [subscription] } }))
  await page.goto('/crm/integrations')
  const menu = page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })
  await expect(menu.getByRole('button')).toHaveText(['Integrations'])
  const tabs = page.getByRole('tablist', { name: 'Integrations' })
  await expect(tabs.getByRole('tab')).toHaveText(['API', 'Outgoing webhooks'])
  await expect(page.getByRole('button', { name: 'Rotate key' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Roles and groups/ })).toHaveCount(0)
  await page.getByRole('article').filter({ hasText: item.name }).getByRole('button', { name: 'Outgoing webhooks' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(subscription.origin)
  await expect(dialog.getByRole('button', { name: 'Delete webhook' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await page.route('**/api/web/admin/outgoing?*', route => route.fulfill({ json: { items: [], more: false } }))
  await tabs.getByRole('tab', { name: 'Outgoing webhooks' }).click()
  await expect(page).toHaveURL('/crm/webhooks')
  await expect(menu.getByRole('button')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: 'New webhook' })).toBeVisible()
  await expect(page.getByRole('heading', { name: item.name })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Rotate key|Revoke key/ })).toHaveCount(0)
  await page.goBack()
  await expect(tabs.getByRole('tab', { name: 'API' })).toHaveAttribute('aria-selected', 'true')
  await page.goForward()
  await page.reload()
  await expect(tabs.getByRole('tab', { name: 'Outgoing webhooks' })).toHaveAttribute('aria-selected', 'true')
})

test('Back from a searched setting restores the filtered API key page and scroll position', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { apiKeys: ['read'] })
  const keys = Array.from({ length: 70 }, (_, index) => ({
    ...item, id: crypto.randomUUID(), name: 'Shop ' + index,
  }))
  await page.route('**/api/web/admin/api-keys?*', route => {
    const params = new URL(route.request().url()).searchParams
    const offset = Number(params.get('offset'))
    const end = offset + Number(params.get('limit'))
    return route.fulfill({ json: { items: keys.slice(offset, end), more: keys.length > end } })
  })
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/integrations')
  const area = page.getByTestId('work-area')
  await area.getByRole('button', { name: 'Search', exact: true }).click()
  const input = area.getByRole('textbox', { name: 'Search', exact: true })
  await input.fill('Shop')
  await area.getByRole('button', { name: 'Next', exact: true }).click()
  const second = area.getByRole('heading', { name: 'Shop 50' })
  await expect(second).toBeVisible()
  const list = page.getByRole('region', { name: 'Integrations' }).filter({ has: page.getByRole('button', { name: 'Next', exact: true }) })
  await list.evaluate(element => { element.scrollTop = 320 })
  await page.getByRole('combobox', { name: 'Global search' }).fill('Profile')
  await page.getByRole('option', { name: /^Profile.*Personal settings/ }).click()
  await expect(page).toHaveURL('/crm/profile')
  await expect(page.getByRole('textbox', { name: 'Full Name' })).toBeVisible()
  await page.goBack()
  await expect(input).toHaveValue('Shop')
  await expect(second).toBeVisible()
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(320)
  await area.getByRole('button', { name: 'Clear search' }).click()
  await expect(area.getByRole('heading', { name: 'Shop 0' })).toBeVisible()
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(0)
})

test('integration tabs search all pages by name and retain independent queries', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const keys = Array.from({ length: 51 }, (_, index) => ({
    id: crypto.randomUUID(), userId: crypto.randomUUID(), name: index === 50 ? 'Warehouse' : 'Shop ' + index,
    scopes: ['records:read'], createdAt: '2026-03-20T08:30:00Z',
  }))
  await page.route('**/api/web/admin/api-keys?*', route => {
    const params = new URL(route.request().url()).searchParams
    const offset = Number(params.get('offset'))
    const end = offset + Number(params.get('limit'))
    const term = params.get('search')?.toLowerCase() ?? ''
    const rows = keys.filter(key => key.name.toLowerCase().includes(term))
    return route.fulfill({ json: { items: rows.slice(offset, end), more: rows.length > end } })
  })
  await page.route('**/api/web/admin/outgoing?*', route => {
    const params = new URL(route.request().url()).searchParams
    const offset = Number(params.get('offset'))
    const end = offset + Number(params.get('limit'))
    const term = params.get('search')?.toLowerCase() ?? ''
    const rows = keys.filter(key => key.name.toLowerCase().includes(term))
    return route.fulfill({ json: { items: rows.slice(offset, end).map(row => ({
      label: row.name, id: row.id, active: true, object: 'Order', revision: 1,
    })), more: rows.length > end } })
  })
  await page.goto('/crm/integrations')
  const area = page.getByTestId('work-area')
  const tabs = area.getByRole('tablist', { name: 'Integrations' })
  const trigger = area.getByRole('button', { name: 'Search', exact: true })
  const input = area.getByRole('textbox', { name: 'Search', exact: true })
  const warehouse = area.getByRole('heading', { name: 'Warehouse' })
  const shop = area.getByRole('heading', { name: 'Shop 42' })
  await expect(shop).toBeVisible()
  await expect(warehouse).toHaveCount(0)
  await expect(trigger).toBeVisible()
  await trigger.click()
  await input.fill('ware')
  await expect(warehouse).toBeVisible()
  await expect(shop).toHaveCount(0)
  await tabs.getByRole('tab', { name: 'Outgoing webhooks' }).click()
  await area.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(warehouse).toBeVisible()
  await trigger.click()
  await input.fill('42')
  await expect(shop).toBeVisible()
  await expect(warehouse).toHaveCount(0)
  await page.goBack()
  await expect(input).toHaveValue('ware')
  await expect(warehouse).toBeVisible()
  await area.getByRole('button', { name: 'Clear search' }).click()
  await expect(shop).toBeVisible()
  await page.goForward()
  await expect(input).toHaveValue('42')
  await expect(shop).toBeVisible()
  await expect(area.getByRole('article')).toHaveCount(1)
})

test('a webhook editor can manage a known key’s subscriptions without opening the key directory', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  await outgoingCatalog(page)
  await page.route('**/api/web/admin/outgoing?*', route => route.fulfill({ json: { items: [], more: false } }))
  let removed = false
  await page.route('**/api/web/admin/webhooks?keyId=' + item.id, route =>
    route.fulfill({ json: { items: removed ? [] : [subscription] } }))
  await page.route('**/api/web/admin/webhooks/' + subscription.id, route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().headers()['x-csrf-token']).toBe('fixture-session-csrf')
    removed = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/profile')
  const menu = page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })
  await expect(menu.getByRole('button')).toHaveText(['Integrations'])
  await menu.getByRole('button', { name: 'Integrations' }).click()
  await expect(page).toHaveURL('/crm/webhooks')
  await expect(page.getByRole('tablist', { name: 'Integrations' }).getByRole('tab')).toHaveText(['Outgoing webhooks'])
  await expect(page.getByRole('button', { name: /New integration|Rotate key|Revoke key/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeVisible()
  await page.getByText('Signed subscriptions by key ID').click()
  const open = page.getByRole('button', { name: 'Outgoing webhooks' })
  await expect(open).toBeDisabled()
  await page.getByRole('textbox', { name: 'Key ID' }).fill(item.id)
  await open.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add webhook' }).click()
  const endpoint = dialog.getByRole('textbox', { name: /Destination URL/ })
  await endpoint.fill(subscription.origin + '/orders?x=1')
  await expect(endpoint).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByRole('tooltip')).toContainText('Omit the port, credentials, query and fragment.')
  await endpoint.fill(subscription.origin + '/' + 'x'.repeat(2048))
  await expect(page.getByRole('tooltip')).toContainText('Enter at most 2048 characters.')
  await endpoint.fill(subscription.origin + '/orders')
  await expect(endpoint).not.toHaveAttribute('aria-invalid', 'true')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  const remove = dialog.getByRole('button', { name: 'Delete webhook' })
  await expectDanger(remove)
  await remove.press('Enter')
  expect(removed).toBe(false)
  await expectDanger(remove, 'background-color')
  await remove.click()
  await expect(dialog).toContainText('No webhook subscriptions')
  await page.goto('/crm/integrations')
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
})

async function outgoingCatalog(page: Page) {
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    object: 'Order', revision: 'r', maxHops: 1, titleField: 'name', fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false,
        attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] },
    },
  } }))
}

test('an outgoing editor creates, reopens, pauses and removes a rule without an API key', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  const origin = 'https://receiver.example.test'
  let revision = 0
  let active = false
  let label = 'Notify'
  const id = subscription.id
  const row = () => ({ id, revision, label, active, object: 'Order' })
  const rateLimit = { requests: 12, period: 'minute' }
  const http = { method: 'POST', origin, bodyMode: 'fields', bodyFields: ['name'], batchSize: 8, rateLimit }
  const trigger = { events: ['create'] }
  const detail = () => ({ ...row(), scope: 'record', trigger, keepURL: true,
    ...revision === 5 ? { http: { origin, method: 'POST', rateLimit }, keepHeaders: true, keepBody: true } : { http } })
  await outgoingCatalog(page)
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id) ? detail()
      : { items: revision ? [row()] : [], more: false, origins: [origin] } })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (revision < 2) {
      expect(req.method()).toBe(revision ? 'PUT' : 'POST')
      active = revision === 1
      expect(req.postDataJSON()).toEqual({ label, active, ...active ? { revision } : { draft: true }, object: 'Order', scope: 'record', trigger,
        http: { ...http, url: { literal: '/orders' } } })
      revision++
      return route.fulfill({ status: active ? 200 : 201, json: detail() })
    }
    expect(req.url()).toContain('/outgoing/' + id)
    if (req.method() === 'PUT') {
      label = 'Dispatch'
      active = revision === 4 || revision === 7
      const request = revision <= 4 ? { http, keepURL: true } : { http: { origin, method: 'POST', url: { literal: '/replacement' } } }
      expect(req.postDataJSON()).toEqual({ label, active, draft: active ? undefined : true, revision, object: 'Order', scope: 'record', trigger, ...request })
    } else if (req.method() === 'PATCH') {
      active = false
      expect(req.postDataJSON()).toEqual({ revision, active })
    } else {
      expect(req.method()).toBe('DELETE')
      expect(req.postDataJSON()).toEqual({ revision })
      revision = 0
      return route.fulfill({ status: 204 })
    }
    revision++
    return route.fulfill({ json: detail() })
  })
  await page.goto('/crm/webhooks')
  const empty = page.getByText('No outgoing webhooks')
  await expect(empty).toBeVisible()
  await page.getByRole('button', { name: 'New webhook' }).click()
  const dialog = page.getByRole('dialog')
  const name = dialog.getByRole('textbox', { name: /Webhook name/ })
  await name.fill(label)
  await expect(dialog.getByRole('combobox', { name: 'Trigger type' })).toContainText('Create record')
  const address = dialog.getByRole('textbox', { name: /Path starting/ })
  await address.fill('/orders?token=invalid')
  await expect(address).toHaveAccessibleDescription(/query/)
  await expect(dialog.getByRole('button', { name: 'Publish' })).toBeDisabled()
  await address.fill('/orders')
  await expect(address).not.toHaveAttribute('aria-invalid', 'true')
  const sending = dialog.getByRole('region', { name: 'Sending' })
  const batch = sending.getByRole('switch', { name: 'Batch delivery' })
  const size = sending.getByRole('textbox', { name: 'Batch size' })
  await expect(batch).not.toBeChecked()
  await expect(batch).toBeDisabled()
  await expect(size).toHaveCount(0)
  const limit = sending.getByRole('switch', { name: 'Rate limit' })
  const count = sending.getByRole('textbox', { name: 'Requests' })
  const period = sending.getByRole('combobox', { name: 'Period' })
  await expect(limit).not.toBeChecked()
  await expect(count).toHaveCount(0)
  await limit.click()
  await count.fill('12')
  await period.click()
  await page.getByRole('option', { name: 'Minute', exact: true }).click()
  const body = dialog.getByRole('combobox', { name: 'Request body' })
  await body.click()
  await page.getByRole('option', { name: 'Selected fields (JSON)' }).click()
  await dialog.getByRole('combobox', { name: 'Fields to send' }).click()
  await page.getByRole('option', { name: /^name$/i }).click()
  await page.keyboard.press('Escape')
  await batch.click()
  await size.fill('8')
  await expect(count).toHaveValue('12')
  const save = dialog.getByRole('button', { name: 'Publish', exact: true })
  await save.click()
  await expect(page.getByRole('heading', { name: 'Notify' })).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  await expect(dialog.getByRole('button', { name: 'Replace URL' })).toBeVisible()
  await expect(body).toContainText('Selected fields (JSON)')
  await expect(dialog.getByRole('button', { name: /^Remove name$/i })).toBeVisible()
  await expect(batch).toBeChecked()
  await expect(size).toHaveValue('8')
  await expect(count).toHaveValue('12')
  await expect(period).toContainText('Minute')
  await name.fill('Dispatch')
  await save.click()
  await expect(page.getByRole('heading', { name: 'Dispatch' })).toBeVisible()
  // A private request can be replaced without replaying saved headers or a
  // custom body to a changed recipient.
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  await expect(dialog.getByRole('button', { name: 'Replace headers' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Replace request body' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Replace URL' }).click()
  await expect(save).toBeDisabled()
  await expect(body).toContainText('No body')
  await expect(count).toHaveValue('12')
  await limit.click()
  await expect(period).toHaveCount(0)
  await dialog.getByRole('textbox', { name: /Path starting/ }).fill('/replacement')
  await save.click()
  await expect(dialog).toHaveCount(0)
  const toggle = page.getByRole('switch')
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  const remove = page.getByRole('button', { name: 'Delete webhook' })
  await expectDanger(remove)
  await remove.click()
  expect(revision).toBe(9)
  const confirm = dialog.getByRole('button', { name: 'Delete webhook' })
  await expectDanger(confirm, 'background-color')
  await confirm.click()
  await expect(empty).toBeVisible()
})

test('an outgoing editor manages both recipients without redirecting saved request values', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  const origin = 'https://receiver.example.test'
  const second = 'https://trial.example.test'
  const id = subscription.id
  const shared = { active: true, label: 'Dispatch', object: 'Order', scope: 'record', trigger: { events: ['create'] },
    http: { method: 'POST', origin }, keepURL: true }
  let revision = 1
  await outgoingCatalog(page)
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.url().endsWith('/history')) return route.fulfill({ json: { items: [
      { id: item.id, destination: 'primary', state: 'delivered', status: 204, at: '2026-03-20T08:30:00Z' },
      { id: item.userId, destination: 'additional', state: 'failed', status: 503, at: '2026-03-20T08:30:00Z' },
    ] } })
    const summary = { id, revision, active: true, label: shared.label, object: shared.object,
      primaryDisabled: revision === 4 || undefined, additionalActive: revision > 1 ? revision === 4 : undefined }
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id)
      ? { ...shared, id, revision, ...revision === 1 ? { keepHeaders: true, keepBody: true }
        : { primaryDisabled: true, additional: { origin: second, active: true, keepURL: true } } }
      : { items: [summary], more: false, origins: [origin, second] } })
    if (req.method() === 'PATCH') {
      expect(req.postDataJSON()).toEqual({ revision, active: false })
      return route.fulfill({ json: { ...shared, id, revision: ++revision, active: false } })
    }
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.postDataJSON()).toEqual({ ...shared, revision,
      ...revision === 2 || revision === 5 ? { draft: true, active: false } : {}, ...revision <= 3
      ? { primaryDisabled: true, additional: { origin: second, active: true, url: { literal: '/test' } } }
      : { additional: { origin: second, active: false, keepURL: true } } })
    revision++
    return route.fulfill({ json: { ...shared, id, revision, active: revision === 4 || revision === 7 } })
  })
  await page.goto('/crm/webhooks')
  const edit = page.getByRole('button', { name: 'Edit webhook' })
  await edit.click()
  const dialog = page.getByRole('dialog')
  const primary = dialog.getByRole('switch', { name: 'Primary address' })
  const additional = dialog.getByRole('switch', { name: 'Additional address' })
  const save = dialog.getByRole('button', { name: 'Publish', exact: true })
  await expect(primary).toBeChecked()
  await expect(dialog.getByRole('button', { name: 'Replace headers' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Add address' }).click()
  await expect(save).toBeDisabled()
  await expect(dialog.getByRole('button', { name: /Replace headers|Replace request body/ })).toHaveCount(0)
  await primary.click()
  await expect(additional).toBeChecked()
  const receiver = dialog.getByRole('group', { name: 'Additional address' })
  await receiver.getByRole('combobox').click()
  await page.getByRole('option', { name: second }).click()
  await receiver.getByRole('textbox').fill('/test?x=1')
  await expect(save).toBeDisabled()
  await expect(receiver.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByRole('tooltip')).toContainText('Omit spaces, backslashes, query parameters and fragments.')
  await receiver.getByRole('textbox').fill('/test')
  await expect(receiver.getByRole('textbox')).not.toHaveAttribute('aria-invalid', 'true')
  await save.click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await edit.click()
  await expect(primary).not.toBeChecked()
  await expect(additional).toBeChecked()
  await expect(receiver.getByRole('button', { name: 'Replace URL' })).toBeVisible()
  await expect(receiver.getByRole('combobox')).toBeDisabled()
  await primary.click()
  await additional.click()
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(revision).toBe(7)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Delivery history' }).click()
  await expect(dialog.getByRole('region', { name: 'Primary address' })).toContainText('Delivered · HTTP 204')
  await expect(dialog.getByRole('region', { name: 'Additional address' })).toContainText('Delivery failed · HTTP 503')
})

test('an outgoing rule keeps tracked fields separate from the fields to send across multiple conditions', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  const origin = 'https://receiver.example.test'
  const { id } = subscription
  const row = { id, revision: 1, label: 'Order dispatch', active: false, object: 'Order' }
  const trigger = { conditions: [{ events: ['update'], fields: ['status'] }, { events: ['restore'] }] }
  const http = { origin, method: 'POST', bodyMode: 'fields', bodyFields: ['number', 'address'] }
  const detail = { ...row, trigger, scope: 'record', http, keepURL: true }
  let saved = false
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, actions: ['read'] }, { object: 'Task', navigation: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/*/schema', route => route.fulfill({ json: {
    object: route.request().url().split('/').at(-2), revision: 'r', maxHops: 1, titleField: 'number',
    fields: Object.fromEntries(['number', 'address', 'status'].map(key => [key, { type: 'short_text', create: true, update: true,
      multiple: false, attributes: [{ key, kind: 'text', role: 'value', sortable: true }] }])),
  } }))
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id) ? detail
      : { items: saved ? [row] : [], more: false, origins: [origin] } })
    expect(req.method()).toBe('POST')
    expect(req.postDataJSON()).toEqual({ label: row.label, object: 'Order', draft: true, active: false, scope: 'record',
      trigger, http: { ...http, url: { literal: '/dispatch' } } })
    saved = true
    return route.fulfill({ status: 201, json: detail })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'New webhook' }).click()
  const dialog = page.getByRole('dialog')
  const choice = (name: string) => dialog.getByRole('combobox', { name, exact: true })
  const pick = (name: string) => page.getByRole('option', { name, exact: true }).click()
  const source = choice('Trigger type')
  await source.click()
  for (const name of ['Create record', 'View record', 'Delete record', 'Restore record', 'Link added', 'Link removed',
    'Start on a column or stage change', 'Schedule', 'Schedule by date field', 'Multiple launch methods']) {
    await expect(page.getByRole('option', { name, exact: true })).toBeAttached()
  }
  await pick('Update record')
  await expect(dialog.getByRole('button', { name: 'Before change' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'After change' })).toBeVisible()
  await choice('Tracked fields').click()
  await pick('Status')
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: 'Add condition' }).click()
  await choice('Record event').last().click()
  await pick('Restore record')
  await expect(dialog.getByText('Unsaved')).toBeVisible()
  await dialog.getByRole('textbox', { name: /Webhook name/ }).fill(row.label)
  await dialog.getByRole('textbox', { name: /Path starting/ }).fill('/dispatch')
  await choice('Request body').click()
  await pick('Selected fields (JSON)')
  await choice('Fields to send').click()
  await pick('number')
  await pick('address')
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { name: row.label })).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  await expect(source).toContainText('Record conditions')
  await expect(choice('Record event')).toHaveText(['Update record', 'Restore record'])
  for (const name of ['Status', 'number', 'address']) {
    await expect(dialog.getByRole('button', { name: 'Remove ' + name, exact: true })).toBeVisible()
  }
  await source.click()
  await pick('Schedule')
  await expect(choice('Schedule type')).toBeVisible()
  await expect(choice('Tracked fields')).toHaveCount(0)
  await choice('Request body').click()
  await expect(page.getByRole('option', { name: /JSON/ })).toHaveCount(0)
  await pick('No body')
  await source.click()
  await pick('Schedule by date field')
  await expect(choice('Schedule by date field')).toBeVisible()
  await choice('Object').click()
  await pick('Task')
  await source.click()
  await pick('Task assigned')
  await expect(choice('Tracked fields')).toHaveCount(0)
})

test('an outgoing editor previews a record and explicitly tests both paused addresses', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  const origin = 'https://receiver.example.test'
  const id = subscription.id
  const saved = { id, revision: 2, label: 'Dispatch', active: false, primaryDisabled: true,
    object: 'Order', scope: 'record', trigger: { events: ['create'] },
    keepURL: true, keepHeaders: true, http: { method: 'POST', origin, bodyMode: 'fields', bodyFields: ['name'],
      rateLimit: { requests: 7, period: 'minute' } },
    additional: { active: false, origin, keepURL: true } }
  const preparedAt = '2026-03-20T08:30:00Z'
  const row = { id: item.id, version: 4, values: { name: 'Invoice 123' } }
  const body = JSON.stringify({ event: 'test', object: saved.object, timestamp: preparedAt, id: row.id, data: row.values })
  const calls: string[] = []
  await outgoingCatalog(page)
  await page.route('**/api/web/records/Order/query', route => route.fulfill({ json: { items: [row] } }))
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id)
      ? saved : { items: [{ id, revision: 2, label: saved.label, active: false, object: 'Order', primaryDisabled: true, additionalActive: false }],
        more: false, origins: [origin] } })
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const send = req.url().endsWith('/test')
    calls.push(req.url().split('/').at(-1)!)
    expect(req.postDataJSON()).toEqual({ ...saved, recordId: row.id, ...send ? { version: row.version, preparedAt } : {} })
    return route.fulfill({ json: { method: 'POST', version: row.version, preparedAt, contentType: 'application/json', body,
      items: [{ destination: 'primary', status: send ? 202 : undefined }, { destination: 'additional', failed: send || undefined }] } })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  const dialog = page.getByRole('dialog')
  const preview = dialog.getByRole('button', { name: 'Preview request' })
  const send = dialog.getByRole('button', { name: 'Send test request' })
  await expect(preview).toBeDisabled()
  await dialog.getByRole('combobox', { name: 'Sample record' }).click()
  await page.getByRole('option', { name: 'Invoice 123', exact: true }).click()
  await preview.click()
  await expect(dialog.getByText(body)).toBeVisible()
  await expect(dialog.getByText('Content-Type: application/json')).toBeVisible()
  await expect(send).toBeEnabled()
  expect(calls).toEqual(['preview'])
  await page.setViewportSize({ width: 390, height: 844 })
  await send.click()
  await expect(dialog.getByRole('region', { name: 'Primary address' })).toContainText('HTTP 202')
  await expect(dialog.getByRole('region', { name: 'Additional address' })).toContainText('No valid response')
  await expect(dialog.getByText('Not published')).toBeVisible()
  await expect(dialog.getByRole('switch', { name: 'Additional address' })).not.toBeChecked()
  await dialog.getByRole('textbox', { name: /Webhook name/ }).fill('Edited')
  await expect(send).toBeDisabled()
  await expect(dialog.getByText(body)).toHaveCount(0)
  expect(calls).toEqual(['preview', 'test'])
})

test('webhook recovery in the administrator bell, history and address controls', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  const row = { id: subscription.id, revision: 3, active: false, label: 'Dispatch', object: 'Order',
    primaryDisabled: true, additionalActive: false }
  const notice = { id: item.id, category: 'webhook_disabled', createdAt: item.createdAt,
    webhookId: row.id, webhookLabel: row.label }
  const diagnostic = { eventId: '6b79b8d3-b9c2-4a9b-8bb2-0062531212f7', code: 'httpRejected', reasons: [
    { code: 'httpRejected', target: { scope: 'delivery', id: row.id, path: [] }, message: { key: 'httpRejected' } },
  ] }
  await page.route('**/api/web/notifications**', route => route.fulfill({ json: { items: [notice], unread: 1 } }))
  await page.route('**/api/web/admin/outgoing**', route => {
    const request = route.request()
    if (request.url().endsWith('/history')) return route.fulfill({ json: { items: [
      { id: item.id, destination: 'primary', state: 'retrying', status: 503, at: item.createdAt,
        nextAt: '2026-03-20T08:30:30Z', attempts: [
          { at: item.createdAt, retryCount: 0, status: 404, diagnostic },
          { at: '2026-03-20T08:30:10Z', retryCount: 1, status: 503 },
        ] },
      { id: item.userId, destination: 'additional', state: 'waiting', status: 429, at: item.createdAt,
        nextAt: '2026-03-20T10:30:00Z' },
      { id: subscription.id, destination: 'primary', state: 'httpRecordTooLarge', at: item.createdAt },
      { id: '0600c6c9-7413-4cab-a9e4-23cdfd85d50a', destination: 'primary', state: 'httpBatchChanged', at: item.createdAt },
    ] } })
    if (request.method() === 'GET') return route.fulfill({ json: { items: [row], more: false } })
    expect(request.method()).toBe('PATCH')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ revision: row.revision, active: true,
      recover: row.revision === 3 ? 'primary' : 'additional' })
    row.additionalActive = row.revision === 4
    row.revision++
    row.active = true
    row.primaryDisabled = false
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'Notifications', description: 'Unread 1' }).click()
  const inbox = page.getByRole('list', { name: 'Notifications' })
  await expect(inbox).toContainText('Webhook disabled')
  await inbox.getByRole('link', { name: 'Dispatch' }).click()
  const rule = page.getByRole('article').filter({ hasText: 'Dispatch' })
  const restore = rule.getByRole('button', { name: 'Restore and enable webhook · Primary address' })
  await expect(restore).toBeVisible()
  await restore.click()
  await expect(rule.getByRole('switch')).toBeChecked()
  await page.reload()
  await rule.getByRole('button', { name: 'Restore · Additional address' }).click()
  await expect(rule).toContainText('Additional address · Active')
  await page.setViewportSize({ width: 390, height: 844 })
  await rule.getByRole('button', { name: 'Delivery history' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('A record exceeds the HTTP request size limit')
  await expect(dialog).toContainText('Batch contents changed')
  await expect(dialog).toContainText('Retry scheduled · HTTP 503')
  await expect(dialog).toContainText('Waiting for quota · HTTP 429')
  await expect(dialog.locator('time[datetime="2026-03-20T08:30:30Z"]')).toBeVisible()
  await dialog.getByText('Attempts · 2').click()
  await expect(dialog).toContainText('Retry 0 · HTTP 404')
  await expect(dialog).toContainText('Retry 1 · HTTP 503')
  await expect(dialog).toContainText('The recipient returned an unsuccessful HTTP status.')
  await dialog.getByText('Attempts · 2').click()
  await dialog.getByText('Attempts · 2').click()
  await dialog.getByRole('button', { name: 'Refresh' }).click()
  await delegate(page, { outgoing: ['read'] })
  await page.reload()
  await expect(rule.getByRole('button', { name: 'Delivery history' })).toBeVisible()
  await expect(rule.getByRole('button', { name: /Restore/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Notifications', description: 'Unread 1' }).click()
  const history = page.getByRole('dialog', { name: 'Notifications', exact: true })
  await expect(history.getByText(/The recipient returned an unsuccessful HTTP status/)).toHaveCount(1)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await history.getByRole('button', { name: 'Copy safe details' }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(JSON.parse(copied)).toMatchObject({ eventId: diagnostic.eventId, reasons: [{ code: 'httpRejected' }] })
  expect(copied).not.toContain(row.id)
  iam.preferences = { locale: 'ru' }
  await page.goto('/crm/profile')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Уведомления' }).click()
  const translated = page.getByRole('dialog', { name: 'Уведомления', exact: true })
  await expect(translated.getByText(/Получатель вернул код ошибки HTTP/)).toBeVisible()
  await translated.getByRole('button', { name: 'Скопировать безопасные подробности' }).click()
  const localized = await page.evaluate(() => navigator.clipboard.readText())
  expect(localized).toContain(diagnostic.eventId)
  expect(localized).not.toContain(row.id)
  expect(localized).toContain('Получатель вернул код ошибки HTTP')
})

test('a webhook action can send selected fields without watching a change', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await outgoingCatalog(page)
  const id = subscription.id
  const origin = 'https://receiver.example.test'
  const rule = { id, label: 'On demand', actionKey: 'sendOrders', object: 'Order', active: true, scope: 'record', revision: 1, trigger: {}, keepURL: true,
    http: { method: 'POST', origin, bodyMode: 'fields', bodyFields: ['name'] } }
  let created = false
  let rejected = false
  let draft: Record<string, unknown> = {}
  let saved = false
  const settings = { label: 'Send orders', scope: 'selection', object: 'Order', placements: ['button', 'api'] }
  const command = { key: 'sendOrders', settings, revision: 1, published: 0 }
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id) ? rule
      : { items: created ? [rule] : [], more: false, origins: [origin] } })
    if (req.method() === 'PUT') {
      expect(req.url()).toContain('/outgoing/' + id)
      expect(req.postDataJSON()).toEqual({ ...draft, draft: undefined, revision: 1, active: true })
      if (!rejected) {
        rejected = true
        return route.fulfill({ status: 400, json: {
          error: 'invalid_record', issue: { input: 'http.url' }, diagnostic: {
            eventId: id, code: 'INVALID_RECORD',
            reasons: ['http.url', 'http.bodyFields'].map(input => ({
              code: 'INVALID_RECORD', target: { scope: 'workflow', path: [input] }, message: { key: 'invalid_value' },
            })),
          },
        } })
      }
      return route.fulfill({ json: { ...rule, revision: 2 } })
    }
    expect(req.method()).toBe('POST')
    expect(created).toBe(false)
    draft = req.postDataJSON()
    expect(req.postDataJSON()).toEqual({ label: rule.label, object: rule.object, active: false, draft: true, scope: 'record',
      actionKey: command.key, trigger: {}, http: { ...rule.http, url: { literal: '/dispatch' } } })
    created = true
    return route.fulfill({ status: 201, json: { ...rule, active: false } })
  })
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: saved ? [command] : [] } }))
  await page.route('**/api/web/admin/workflow-actions/sendOrders', route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON()).toEqual({ revision: 0, settings })
      saved = true
    }
    return route.fulfill({ json: command })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'New webhook' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: /Webhook name/ }).fill(rule.label)
  await dialog.getByRole('combobox', { name: 'Trigger type' }).click()
  await page.getByRole('option', { name: 'Action', exact: true }).click()
  await expect(dialog.getByRole('combobox', { name: 'Tracked fields' })).toHaveCount(0)
  await dialog.getByRole('textbox', { name: /Path starting/ }).fill('/dispatch')
  await dialog.getByRole('combobox', { name: 'Request body' }).click()
  await expect(page.getByRole('option', { name: /Changes only/ })).toHaveCount(0)
  await page.getByRole('option', { name: 'Selected fields (JSON)' }).click()
  await dialog.getByRole('combobox', { name: 'Fields to send' }).click()
  await page.getByRole('option', { name: /^name$/i }).click()
  await page.keyboard.press('Escape')
  const save = dialog.getByRole('button', { name: 'Publish', exact: true })
  await expect(save).toBeDisabled()
  await dialog.getByRole('button', { name: 'Add action' }).click()
  const action = page.getByRole('dialog', { name: 'Add action' })
  await action.getByRole('textbox', { name: 'Name', exact: true }).fill(settings.label)
  await action.getByRole('textbox', { name: 'Key', exact: true }).fill(command.key)
  await action.getByRole('combobox', { name: 'Run for' }).click()
  await expect(page.getByRole('option')).toHaveText(['Record', 'Selected records', 'Object'])
  await page.getByRole('option', { name: 'Selected records' }).click()
  await action.getByRole('combobox', { name: 'Launch via' }).click()
  await page.getByRole('option', { name: 'Integration API' }).click()
  await page.keyboard.press('Escape')
  await action.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(action).toHaveCount(0)
  await expect(dialog.getByRole('combobox', { name: 'Action', exact: true })).toContainText(settings.label)
  await expect(dialog.getByRole('textbox', { name: /Path starting/ })).toHaveValue('/dispatch')
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText(/Path starting.*Fields to send/)
  await expect(dialog.getByRole('textbox', { name: /Path starting/ })).toHaveValue('/dispatch')
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await save.click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  await expect(dialog.getByRole('combobox', { name: 'Action', exact: true })).toContainText(command.key)
})

test('a global webhook previews explicit inputs and launches from the rail without a record', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await outgoingCatalog(page)
  const id = subscription.id
  const origin = 'https://receiver.example.test'
  const parameters = { region: { kind: 'text', label: 'Region', required: true } }
  const settings = { label: 'Sync now', scope: 'global', object: '', placements: ['button', 'api'], parameters }
  const command = { key: 'syncNow', settings, revision: 1, published: 1 }
  let active = true
  let saved = false
  let revision = 1
  const rule = () => ({ id, ...saved ? { actionKey: command.key } : {}, label: 'Region sync', object: '', active, scope: 'global', revision, trigger: {}, keepURL: true,
    parameters, keepBody: true, http: { method: 'POST', origin } })
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.url().endsWith('/preview')) {
      expect(req.postDataJSON()).toEqual({ ...rule(), values: { region: 'sample' } })
      return route.fulfill({ json: { items: [{ destination: 'primary' }], method: 'POST', preparedAt: '2026-05-01T00:00:00Z' } })
    }
    if (req.method() === 'PUT') {
      const { id: _, ...body } = rule()
      expect(req.postDataJSON()).toEqual({ ...body, active: saved, draft: saved ? undefined : true, actionKey: command.key })
      revision++
      active = saved
      saved = true
    } else if (req.method() === 'PATCH') {
      expect(active).toBe(true)
      expect(req.postDataJSON()).toEqual({ active: false, revision })
      revision++
      active = false
    } else expect(req.method()).toBe('GET')
    return route.fulfill({ json: req.url().endsWith(id) ? rule() : { items: [rule()], more: false, origins: [origin] } })
  })
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: [command] } }))
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: saved
    ? [{ key: command.key, version: 1, ...settings, disabled: !active, outgoing: true }] : [] } }))
  await page.route('**/api/web/actions/syncNow/*', route => {
    expect(route.request().postDataJSON()).toEqual({ values: { region: 'north' } })
    expect(route.request().url()).toMatch(/\/run$/)
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    return route.fulfill({ status: 202, json: { id: item.id, version: 1 } })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox', { name: 'Trigger type' })).toContainText('Action')
  await expect(dialog.getByRole('combobox', { name: 'Run for' })).toContainText('Global action')
  await expect(dialog.getByRole('combobox', { name: /^(Object|Sample record)$/ })).toHaveCount(0)
  const region = dialog.getByRole('textbox', { name: 'Region', exact: true })
  await expect(region).toBeVisible()
  await region.fill('sample')
  await dialog.getByRole('button', { name: 'Preview request' }).click()
  await expect(dialog.getByRole('button', { name: 'Send test request' })).toBeEnabled()
  const pending = dialog.getByRole('textbox', { name: 'Parameter name' })
  await pending.pressSequentially('Unfinished')
  await expect(pending).toHaveValue('Unfinished')
  await expect.poll(() => active).toBe(false)
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await pending.clear()
  await dialog.getByRole('combobox', { name: 'Action', exact: true }).click()
  await page.getByRole('option', { name: 'Sync now · syncNow' }).click()
  await dialog.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  const bolt = page.getByRole('button', { name: 'Global actions', exact: true })
  await bolt.click()
  await dialog.getByRole('button', { name: settings.label }).click()
  await region.fill('north')
  await dialog.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(dialog).toContainText('Webhook queued')
  await expect(dialog.getByRole('button', { name: 'Check status' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.goto('/crm/webhooks')
  await expect(bolt).toBeVisible()
  await page.getByRole('switch', { name: /Active.*Region sync/ }).click()
  await bolt.click()
  const inactive = dialog.getByRole('button', { name: settings.label })
  await expect(inactive).toBeDisabled()
  await inactive.hover()
  await expect(page.getByRole('tooltip')).toContainText('No active automation or webhook uses this action.')
})

test('webhook withdrawal recovery keeps focus, blocks competing writes and confirms a lost retry', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  await outgoingCatalog(page)
  const { id } = subscription
  const origin = 'https://receiver.example.test'
  const rule = { id, label: 'Dispatch', active: true, revision: 1, workingVersion: 1, object: 'Order', scope: 'record',
    http: { method: 'POST', origin }, keepURL: true, trigger: { events: ['create'] } }
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const writes: unknown[] = []
  await page.route('**/api/web/admin/outgoing**', async route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id) ? rule : { items: [rule], more: false, origins: [origin] } })
    writes.push(req.postDataJSON())
    if (req.method() === 'PATCH') {
      if (writes.length === 1) {
        await gate
        return route.fulfill({ status: 503, json: { error: 'unavailable' } })
      }
      rule.active = false
      rule.revision++
      return route.abort()
    }
    return route.fulfill({ json: { ...rule, revision: 3 } })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  const dialog = page.getByRole('dialog')
  const field = dialog.getByRole('textbox', { name: /Webhook name/ })
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  const publish = dialog.getByRole('button', { name: 'Publish', exact: true })
  // Compare the idle and busy button at the same scale after the dialog opens.
  await expect(publish).toBeVisible()
  await dialog.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)) })
  const before = await publish.boundingBox()
  await field.fill('Changed')
  await field.pressSequentially(' again')
  await expect(field).toBeFocused()
  await expect(save).toBeDisabled()
  await expect(publish).toHaveAttribute('aria-busy', 'true')
  expect(await publish.boundingBox()).toEqual(before)
  expect(writes).toEqual([{ revision: 1, active: false }])
  release()
  const retry = dialog.getByRole('button', { name: 'Retry' })
  await retry.click()
  await expect(save).toBeEnabled()
  await expect(field).toHaveValue('Changed again')
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([{ revision: 1, active: false }, { revision: 1, active: false },
    expect.objectContaining({ revision: 2, label: 'Changed again', draft: true })])
})

test('a concurrent webhook edit cannot become the base for a stale withdrawal', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await delegate(page, { outgoing: ['read', 'update'] })
  await outgoingCatalog(page)
  const { id } = subscription
  const origin = 'https://receiver.example.test'
  const rule = { id, label: 'Dispatch', active: true, revision: 5, workingVersion: 3, activeVersion: 2,
    object: 'Order', scope: 'record', http: { method: 'POST', origin }, keepURL: true, trigger: { events: ['create'] } }
  const writes: string[] = []
  await page.route('**/api/web/admin/outgoing**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: req.url().endsWith(id) ? rule : { items: [rule], more: false, origins: [origin] } })
    writes.push(req.method())
    Object.assign(rule, { label: 'Concurrent', active: false, revision: 6, activeVersion: 0 })
    return route.fulfill({ status: 409, json: { error: 'conflict' } })
  })
  await page.goto('/crm/webhooks')
  await page.getByRole('button', { name: 'Edit webhook' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit webhook' })
  const field = dialog.getByRole('textbox', { name: /Webhook name/ })
  await field.fill('Mine')
  await expect(dialog.getByRole('alert')).toContainText(/data has changed/i)
  await expect(field).toHaveValue('Mine')
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Refresh', exact: true }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(field).toHaveValue('Concurrent')
  expect(writes).toEqual(['PATCH'])
})
