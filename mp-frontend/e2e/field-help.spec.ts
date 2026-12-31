import type { Page } from '@playwright/test'
import { expect, test } from './iam'
import { fields, id, schema, setupWorkspace } from './workspace-fixture'

const order = setupWorkspace()

const address = 'Street and number\n{leave blank for pickup}'
const phone = 'Include the country code'

async function openFields(page: Page) {
  const field = (key: string, label: string, description: string) => ({
    ...fields.name, settings: { label, description, presentation: { copyable: false } },
    attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq'] }],
  })
  const model = { ...schema, fields: { ...fields,
    address: field('address', 'Address', address), phone: field('phone', 'Phone', phone),
  } }
  Object.assign(order().values, { address: '', phone: '' })
  await page.route('**/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: model, layout: { revision: 'r', version: 1, fields: ['address', 'phone'], content: [{
      title: 'Details', groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['address'], ['phone']],
      }],
    }] },
  } }))
  await page.goto('/crm/Order/record/' + id)
  const input = (name: string) => page.getByRole('textbox', { name, exact: true })
  await expect(input('Address')).toBeVisible()
  return { first: input('Address'), second: input('Phone'), hint: page.getByRole('tooltip') }
}

test('keyboard focus reveals help without additional tab stops and Escape leaves the edit intact', async ({ page }) => {
  const { first, second, hint } = await openFields(page)
  await first.click()
  await page.keyboard.press('Tab')
  await expect(second).toBeFocused()
  await expect(hint).toHaveText(phone)
  await page.keyboard.press('Shift+Tab')
  await expect(first).toBeFocused()
  await expect(hint).toHaveText(address)
  await page.keyboard.type('!')
  await page.keyboard.press('Escape')
  await expect(hint).toHaveCount(0)
  await expect(first).toBeFocused()
  await expect(first).toHaveValue(/!/)
  await expect(first).toHaveAccessibleDescription('Street and number {leave blank for pickup}')
  await page.keyboard.press('Escape')
  await expect(first).toHaveValue('')
})

test('hovering another help icon shows its own hint without moving keyboard focus', async ({ page }) => {
  const { first, second, hint } = await openFields(page)
  await first.click()
  await page.keyboard.press('Tab')
  await expect(hint).toHaveText(phone)
  const icon = page.getByRole('button', { name: 'Street and number {leave blank for pickup}' })
  await icon.hover()
  await expect(hint.filter({ hasText: 'Street and number' })).toBeVisible()
  await expect(hint.filter({ hasText: phone })).toBeVisible()
  await page.mouse.move(0, 0)
  await expect(hint).toHaveText(phone)
  await icon.hover()
  await expect(hint).toHaveCount(2)
  await expect(second).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(hint).toHaveCount(0)
  await expect(second).toBeFocused()
})

test('validation replaces help for the focused field and keeps the failed edit', async ({ page }) => {
  const { first, second, hint } = await openFields(page)
  await page.route('**/records/Order/' + id, route => route.fulfill({ status: 400, json: {
    error: 'invalid_record', issues: [{ object: 'Order', id, field: 'address', code: 'required' }],
  } }))
  await second.click()
  await page.keyboard.press('Shift+Tab')
  await expect(hint).toHaveText(address)
  await first.fill('Incomplete')
  await page.keyboard.press('Enter')
  await expect(first).toHaveAttribute('aria-invalid', 'true')
  await expect(hint).toHaveAttribute('data-tone', 'danger')
  await expect(first).toHaveAccessibleDescription(await hint.innerText())
  await expect(page.getByRole('button', { name: 'Street and number {leave blank for pickup}' })).toHaveCount(0)
  await expect(first).toHaveValue('Incomplete')
})

test.describe('touch field help', () => {
  test.use({ hasTouch: true })
  test('tap toggles help and tapping another input closes it', async ({ page }) => {
    const { second, hint } = await openFields(page)
    const icon = page.getByRole('button', { name: 'Street and number {leave blank for pickup}' })
    await icon.tap()
    await expect(hint).toHaveText(address)
    await icon.tap()
    await expect(hint).toHaveCount(0)
    await icon.tap()
    await expect(hint).toHaveText(address)
    await page.keyboard.press('Escape')
    await expect(hint).toHaveCount(0)
    await icon.tap()
    await expect(hint).toHaveText(address)
    await second.tap()
    await expect(second).toBeFocused()
    await expect(hint).toHaveCount(0)
  })
})
