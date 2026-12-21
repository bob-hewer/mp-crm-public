import { expect, type Page } from '@playwright/test'

// Only the disposable installation may create the object and set a default region.
export async function checkSearchContacts(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const preferences = '/api/web/admin/workspace'
  const { workspace } = await (await page.request.get('/api/web/workspace')).json()
  const region = await page.request.put(preferences, { headers, data: {
    revision: workspace.revision, formatVersion: workspace.formatVersion,
    values: { ...workspace.values, defaultCountry: 'RU', availableCountries: ['RU'] },
  } })
  expect(region.status()).toBe(200)
  const metadata = '/api/web/admin/metadata'
  const { revision } = await (await page.request.get(metadata)).json()
  const published = await page.request.post(metadata, { headers, data: { revision, objects: { Supplier: {
    fields: {
      contacts: { type: 'multi_contact' }, serial: { type: 'auto_number', settings: { prefix: 'REF-', digits: 5, start: 42 } },
    },
    settings: { searchFields: ['serial'] },
  } } } })
  expect(published.status()).toBe(200)
  const name = 'supplier-' + marker
  const phone = '+74951234567'
  const created = await page.request.post('/api/web/records/Supplier', { headers, data: { values: {
    name, contacts: [
      { kind: 'email', value: 'office@example.test', label: 'Office' },
      { kind: 'phone', value: phone, label: 'Direct' },
    ],
  } } })
  expect(created.status()).toBe(201)
  await page.goto('/crm/settings/Supplier')
  await page.getByRole('combobox', { name: /^(Global search fields|Поля глобального поиска)$/ }).click()
  const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(metadata))
  await page.getByRole('option', { name: /contacts$/i }).click()
  expect((await saved).status()).toBe(200)
  await page.reload()
  await expect(page.getByRole('button', { name: /^(Remove option|Удалить вариант) .*contacts$/i })).toBeVisible()
  const input = page.getByRole('combobox', { name: /^(Global search|Глобальный поиск)$/ })
  const hit = page.getByRole('option').filter({ hasText: name })
  for (const [query, highlight] of [['ref-00042', 'REF-00042'], ['OFFICE@', 'office@'], ['8 (495) 123-45-67', phone]]) {
    await input.fill(query)
    await expect(hit.locator('mark')).toHaveText(highlight)
  }
  await input.press('Enter')
  await page.getByRole('tab', { name: /^(Records|Записи)$/ }).click()
  const table = page.getByRole('table', { name: /^(Records|Записи)$/ })
  await expect(table.getByRole('link', { name, exact: true })).toBeVisible()
  await expect(table.locator('mark')).toHaveText(phone)
  const restored = await page.request.put(preferences, { headers, data: {
    revision: (await region.json()).workspace.revision, formatVersion: workspace.formatVersion, values: workspace.values,
  } })
  expect(restored.status()).toBe(200)
}
