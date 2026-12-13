import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated field fixture is only served by Vite.')

async function record(page: Page) {
  const updates: unknown[] = []
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  await page.route('**/api/web/records/Album/' + id, async route => {
    const request = route.request()
    expect(request.method()).toBe('PATCH')
    expect(request.headers()['x-csrf-token']).toBe('fixture')
    const body = request.postDataJSON()
    updates.push(body)
    if (body.values.name === '') {
      await route.fulfill({ status: 400, json: { error: 'invalid_record' } })
    } else {
      await route.fulfill({ json: { id, version: body.version + 1, values: body.values } })
    }
  })
  await page.goto('/e2e/relations.html?record')
  return updates
}

test('Enter and blur each patch only a changed value, Escape restores the last save', async ({ page }) => {
  const updates = await record(page)
  const title = page.getByRole('textbox', { name: 'Название' })
  const field = page.locator('[data-field-type="short_text"]')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await title.fill('Весна')
  await expect(field).toHaveAttribute('data-field-mode', 'edit')
  await title.press('Enter')
  await expect(title).not.toBeFocused()
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect.poll(() => updates.length).toBe(1)
  await title.fill('Лето')
  await title.press('Escape')
  await expect(title).not.toBeFocused()
  await expect(title).toHaveValue('Весна')
  await title.press('Enter')
  await title.fill('Осень')
  await title.press('Tab')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { name: 'Весна' } },
    { version: 5, values: { name: 'Осень' } },
  ])
})

test('a delayed rejection keeps newer typing and a correction uses the last acknowledged version', async ({ page }) => {
  const updates = await record(page)
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/records/Album/*', async route => {
    await pause
    await route.fallback()
  }, { times: 1 })
  const title = page.getByRole('textbox', { name: 'Название' })
  const sent = page.waitForRequest(request => request.method() === 'PATCH')
  await title.fill('')
  await title.press('Enter')
  await sent
  await title.fill('Исправление')
  release()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(title).toHaveValue('Исправление')
  await title.press('Enter')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { name: '' } },
    { version: 4, values: { name: 'Исправление' } },
  ])
  await expect(page.getByRole('alert')).not.toBeVisible()
})

test('a failed PATCH keeps the draft for correction or explicit cancellation', async ({ page }) => {
  const updates = await record(page)
  const title = page.getByRole('textbox', { name: 'Название' })
  await title.fill('')
  await title.press('Enter')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(title).toHaveValue('')
  await title.press('Escape')
  await expect(title).toHaveValue('Девять песен')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(updates).toEqual([{ version: 4, values: { name: '' } }])
})

test('a relation patches a single ID or null, never a search query or an interim clear', async ({ page }) => {
  const updates = await record(page)
  const field = page.locator('[data-field-type="relation"]').last()
  const clear = field.getByRole('button', { name: 'Очистить' })
  const search = field.locator('button[aria-haspopup="dialog"]')
  const input = field.getByRole('combobox')
  const link = field.getByRole('link')
  await clear.click()
  await input.fill('Мак')
  await input.press('Escape')
  await expect(link).toHaveText('Алёна Журавлёва')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await clear.click()
  await expect(input).toHaveValue('')
  await page.getByRole('option', { name: 'Алёна Журавлёва' }).click()
  await expect(link).toHaveText('Алёна Журавлёва')
  await clear.click()
  await search.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('checkbox', { name: 'Максим Котов' }).click()
  expect(updates).toEqual([])
  await dialog.getByRole('button', { name: 'Применить' }).click()
  await expect(link).toHaveText('Максим Котов')
  await expect.poll(() => updates.length).toBe(1)
  await clear.click()
  await input.press('Enter')
  await expect(input).not.toBeFocused()
  await expect.poll(() => updates.length).toBe(2)
  await input.fill('Соня')
  await input.press('ArrowDown')
  await input.press('Enter')
  await expect(link).toHaveText('Соня Левина')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { ownerId: 'ce9100b6-47f4-4d37-b6ee-000000000002' } },
    { version: 5, values: { ownerId: null } },
    { version: 6, values: { ownerId: 'ce9100b6-47f4-4d37-b6ee-000000000003' } },
  ])
})

test('a compound field keeps one edit across controls and a portalled choice list', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const field = page.locator('[data-field-type="currency"]')
  const amount = field.getByRole('textbox')
  const unit = field.getByRole('combobox')
  await amount.fill('355')
  await unit.click()
  await page.getByRole('option', { name: 'EUR' }).click()
  await expect(unit).toHaveText('EUR', { useInnerText: true })
  await expect(unit).toBeFocused()
  await unit.press('Escape')
  await expect(amount).toHaveValue('1200.00')
  await expect(unit).toHaveText('RUB', { useInnerText: true })
  await amount.fill('555')
  await unit.click()
  await expect(page.getByRole('option', { name: 'RUB' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect(unit).not.toBeFocused()
  await expect(amount).toHaveValue('1200.00')
})

test('Escape restores deleted rows, Shift+Enter inserts a newline, Enter accepts a highlighted choice', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const phones = page.locator('[data-field-type="multi_phone"]')
  await phones.getByRole('button', { name: 'Добавить' }).click()
  const second = phones.getByRole('textbox').nth(1)
  await second.fill('123')
  await second.press('Enter')
  await phones.getByRole('button', { name: /Удалить/ }).click()
  await page.keyboard.press('Escape')
  await expect(second).toHaveValue('123')
  const description = page.getByRole('textbox', { name: 'Описание' })
  await description.fill('Строка')
  await description.press('End')
  await description.press('Shift+Enter')
  await description.press('Enter')
  await expect(description).toHaveValue('Строка\n')
  await expect(description).not.toBeFocused()
  const genres = page.locator('[data-field-type="multi_enum"]')
  const input = genres.getByRole('combobox')
  await input.fill('Дж')
  await expect(input).toHaveAttribute('aria-activedescendant', /.+/)
  await input.press('Enter')
  await expect(genres.getByText('Джаз')).toBeVisible()
  await expect(input).not.toBeFocused()
  await expect(genres).toHaveAttribute('data-field-mode', 'view')
})
