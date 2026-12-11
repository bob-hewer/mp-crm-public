import { expect, test } from '@playwright/test'

test.use({ locale: 'ru-RU' })

test('opens the localized React application', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'MP CRM' })).toBeVisible()
  await expect(page.getByText('Среда разработки')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
})
