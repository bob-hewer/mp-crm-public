import { expect, test, type Locator, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  await page.getByRole('tab', { name: 'Список' }).click()
  await page.getByRole('combobox', { name: 'Группировка' }).click()
  await page.getByRole('option', { name: 'Иерархический список' }).click()
  await page.evaluate(() => document.fonts.ready)
})

const row = (page: Page, id: string) => page.locator(`[data-record="${id}"]`)
const branch = (page: Page, id: string) => row(page, id).locator('button[aria-expanded]')
const marker = (page: Page) => page.locator('[data-drop-placement]')
const roots = (page: Page) => page.locator('[data-record][aria-level="1"]')

async function begin(item: Locator) {
  const page = item.page()
  await expect(page.locator('[data-drop-slot]')).toHaveCount(0)
  await item.scrollIntoViewIfNeeded()
  const { x, y, height } = (await item.boundingBox())!
  await page.mouse.move(x + 5, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + 18, y + height / 2, { steps: 4 })
  const preview = page.locator('[data-row-preview]')
  await expect(preview).toBeVisible()
  await expect(preview).toHaveText((await item.textContent())!)
  await expect(preview.locator('time')).toBeVisible()
  await expect(preview.locator('button[role=checkbox]')).toHaveCount(1)
}

async function aim(item: Locator, fraction = 0.5) {
  const { x, y, height } = (await item.boundingBox())!
  await item.page().mouse.move(x + 40, y + height * fraction, { steps: 10 })
}

test('direct child counts, disclosure, selection and optional completion survive a layout change', async ({ page }) => {
  const album = branch(page, '2048')
  await expect(album).toHaveText('1/2')
  await expect(branch(page, '2044')).toHaveText('0/1')
  await row(page, '2038').getByRole('checkbox').click()
  await album.click()
  await expect(album).toHaveAttribute('aria-expanded', 'false')
  await expect(row(page, '2038')).toHaveCount(0)
  await page.getByRole('switch').click()
  await expect(album).toHaveText('2')
  await page.getByRole('combobox', { name: 'Макет строки' }).click()
  await page.getByRole('option', { name: 'Однострочный' }).click()
  await album.click()
  await expect(row(page, '2038').getByRole('checkbox')).toBeChecked()
  const siblings = await Promise.all(['2044', '2042'].map(id => row(page, id).getByText('№ ' + id).boundingBox()))
  expect(siblings[0]!.x).toEqual(siblings[1]!.x)
  await page.getByRole('button', { name: 'Свернуть все ветки' }).click()
  await expect(page.getByRole('listitem')).toHaveCount(7)
  await page.getByRole('button', { name: 'Развернуть все ветки' }).click()
  await expect(page.getByRole('listitem')).toHaveCount(12)
})

test('dwell nests an entire branch and opens the destination, Escape leaves the tree untouched', async ({ page }) => {
  const source = row(page, '2044')
  const target = row(page, '2047')
  await branch(page, '2047').click()
  for (const cancel of [true, false]) {
    await begin(source)
    await aim(target)
    await expect(target).toHaveAttribute('data-drop-placement', 'inside')
    if (cancel) await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(marker(page)).toHaveCount(0)
    await expect(page.locator('[data-row-preview]')).toHaveCount(0)
    if (cancel) {
      await expect(source).toHaveAttribute('data-parent', '2048')
      await expect(branch(page, '2048')).toHaveText('1/2')
      await expect(branch(page, '2047')).toHaveAttribute('aria-expanded', 'false')
    }
  }
  await expect(source).toHaveAttribute('data-parent', '2047')
  await expect(row(page, '2038')).toHaveAttribute('data-parent', '2044')
  await expect(branch(page, '2047')).toHaveAttribute('aria-expanded', 'true')
  await expect(branch(page, '2047')).toHaveText('1/2')
  await expect(branch(page, '2048')).toHaveText('1/1')
})

test('a descendant cannot receive its ancestor, and leaving a nesting target inserts after the whole branch', async ({ page }) => {
  await begin(row(page, '2048'))
  await aim(row(page, '2038'))
  await expect(marker(page)).toHaveCount(0)
  await page.mouse.up()
  await expect(roots(page).first()).toHaveAttribute('data-record', '2048')
  await begin(row(page, '2046'))
  await aim(row(page, '2048'))
  await expect(row(page, '2048')).toHaveAttribute('data-drop-placement', 'inside')
  await aim(row(page, '2048'), 0.95)
  await expect(row(page, '2047')).toHaveAttribute('data-drop-placement', 'before')
  await page.mouse.up()
  await expect(roots(page).nth(1)).toHaveAttribute('data-record', '2046')
  await expect(row(page, '2046')).toHaveAttribute('aria-level', '1')
  await expect(branch(page, '2048')).toHaveText('1/2')
})

test('keyboard can indent, promote and reorder a branch without losing focus or filtered-out descendants', async ({ page }) => {
  const book = row(page, '2046')
  await book.press('Space')
  await page.keyboard.press('ArrowRight')
  await expect(row(page, '2047')).toHaveAttribute('data-drop-placement', 'inside')
  await page.keyboard.press('Space')
  await expect(book).toHaveAttribute('data-parent', '2047')
  await expect(book).toBeFocused()
  await book.press('Space')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowUp')
  await expect(row(page, '2047')).toHaveAttribute('data-drop-placement', 'before')
  await page.keyboard.press('Enter')
  await expect(roots(page).nth(1)).toHaveAttribute('data-record', '2046')
  await expect(book).toBeFocused()
  await page.getByRole('textbox').fill('2044')
  await expect(row(page, '2048')).toBeVisible()
  await expect(row(page, '2038')).toHaveCount(0)
  const concert = row(page, '2044')
  await concert.press('Space')
  await page.keyboard.press('ArrowLeft')
  await expect(marker(page)).toHaveAttribute('data-drop-placement', 'after')
  await page.keyboard.press('Space')
  await page.getByRole('textbox').clear()
  await expect(concert).toHaveAttribute('aria-level', '1')
  await expect(row(page, '2038')).toHaveAttribute('data-parent', '2044')
  await expect(page.getByRole('listitem')).toHaveCount(12)
})
