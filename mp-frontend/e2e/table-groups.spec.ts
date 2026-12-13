import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

async function groupBy(page: Page, name: string) {
  await page.getByRole('combobox', { name: 'Группировка' }).click()
  await page.getByRole('option', { name, exact: true }).click()
}

const album = 'Запись альбома «Девять песен»'

test('sorted rows can move into a collapsed group, preserving the total and the order link', async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  const table = page.getByRole('table')
  const received = table.getByRole('rowgroup', { name: 'Заявка' })
  const active = table.getByRole('rowgroup', { name: 'В работе' })
  const destination = received.getByRole('rowheader').getByRole('button')
  await expect(table.getByRole('rowheader')).toHaveCount(0)
  await groupBy(page, 'Этап')
  await expect(table.getByRole('rowheader')).toHaveCount(4)
  await expect(destination).toHaveAccessibleName('Заявка 3 174 000 ₽')
  await destination.click()
  await table.getByRole('button', { name: 'Бюджет' }).click()
  const numbers = (name: string) => table.getByRole('rowgroup', { name }).getByRole('cell', { name: /^№/ })
  await expect(numbers('В работе')).toHaveText(['№ 2044', '№ 2040', '№ 2048'])
  const handle = active.getByRole('button', { name: 'Переместить ' + album })
  await active.getByRole('cell', { name: '№ 2048' }).hover()
  await expect(handle).toHaveCSS('opacity', '1')
  await handle.dragTo(destination, { steps: 12 })
  await expect(destination).toHaveAccessibleName('Заявка 4 419 000 ₽')
  await expect(destination).toHaveAttribute('aria-expanded', 'false')
  await expect(numbers('В работе')).toHaveText(['№ 2044', '№ 2040'])
  await expect(page.getByText('Итого · 12 · 1 033 000 ₽')).toBeVisible()
  await destination.click()
  await expect(numbers('Заявка')).toHaveText(['№ 2045', '№ 2047', '№ 2043', '№ 2048'])
  await received.getByRole('button', { name: album, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox', { name: 'Этап' })).toContainText('Заявка')
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Канбан' }).click()
  await expect(page.getByRole('region', { name: 'Заявка' })).toContainText(album)
})

test('row drag changes only the client, keyboard drag changes only the owner and Escape cancels', async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  const table = page.getByRole('table')
  await groupBy(page, 'Клиент')
  const client = table.getByRole('rowgroup', { name: 'Маяк' })
  await table.getByRole('cell', { name: '№ 2048' }).dragTo(client.getByRole('rowheader'), { steps: 12 })
  await expect(client).toContainText(album)
  await groupBy(page, 'Ответственный')
  const source = table.getByRole('rowgroup', { name: 'Алёна Журавлёва' })
  const destination = table.getByRole('rowgroup', { name: 'Денис Климов' })
  const toggle = destination.getByRole('rowheader').getByRole('button')
  const handle = source.getByRole('button', { name: 'Переместить ' + album })
  await toggle.click()
  for (const key of ['Escape', 'Space']) {
    await handle.press('Space')
    await expect(source).toHaveAttribute('data-drop-target', 'true')
    await page.keyboard.press('ArrowDown')
    await expect(destination).toHaveAttribute('data-drop-target', 'true')
    await page.keyboard.press(key)
    await expect(destination).not.toHaveAttribute('data-drop-target')
    if (key === 'Escape') {
      await expect(source.getByRole('row').filter({ hasText: album })).toHaveCSS('opacity', '1')
      await expect(source).toContainText(album)
      await expect(toggle).toHaveAccessibleName('Денис Климов 3 285 000 ₽')
    }
  }
  await expect(toggle).toBeFocused()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(source).not.toContainText(album)
  await groupBy(page, 'Без группировки')
  const row = table.getByRole('row').filter({ hasText: album })
  await expect(row).toContainText('Маяк')
  await expect(row).toContainText('Денис Климов')
  await expect(row).toContainText('В работе')
})

test('keyboard steps target adjacent groups even when the next header needs scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 540 })
  await page.goto('/e2e/components.html?records')
  await groupBy(page, 'Ответственный')
  const table = page.getByRole('table')
  const owner = (name: string) => table.getByRole('rowgroup', { name })
  const start = owner('Алёна Журавлёва')
  const end = owner('Соня Левина')
  await expect(end.getByRole('rowheader')).not.toBeInViewport()
  await start.getByRole('button', { name: 'Переместить ' + album }).press('Space')
  await expect(start).toHaveAttribute('data-drop-target', 'true')
  for (const name of ['Денис Климов', 'Максим Котов', 'Соня Левина']) {
    await page.keyboard.press('ArrowDown')
    await expect(owner(name)).toHaveAttribute('data-drop-target', 'true')
    await expect(owner(name).getByRole('rowheader').getByText(name)).toBeInViewport()
  }
  await page.keyboard.press('Space')
  await expect(end).toContainText(album)
  await expect(start).not.toContainText(album)
})
