import type { Page } from '@playwright/test'

export async function openUserMenu(page: Page, name: string | RegExp = /^(User menu|Меню пользователя)$/) {
  const menu = page.getByRole('dialog', { name, exact: true })
  if (!await menu.isVisible()) {
    await page.locator('[data-shell=header]').getByRole('button', { name, exact: true }).click()
  }
  return menu
}
