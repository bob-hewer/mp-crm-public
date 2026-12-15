import { expect, test, type Locator, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixture is only served by Vite.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  await page.getByRole('tab', { name: 'Канбан' }).click()
  await page.evaluate(() => document.fonts.ready)
})

function lane(page: Page, name: string) {
  return page.getByRole('region', { name, exact: true })
}

function card(page: Page, id: string) {
  return page.locator(`[data-record="${id}"]`)
}

async function order(column: Locator, ...ids: string[]) {
  await expect(column.getByRole('article')).toHaveCount(ids.length)
  if (ids.length) await expect(column.getByRole('article')).toContainText(ids)
}

async function center(element: Locator) {
  return element.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  })
}

async function grab(page: Page, id: string) {
  const { x, y } = await center(card(page, id))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 10, y, { steps: 4 })
}

test('reversing a drag crosses the displaced neighbour at its new position', async ({ page }) => {
  const received = lane(page, 'Заявка')
  const first = await center(card(page, '2047'))
  const second = await center(card(page, '2045'))
  await grab(page, '2047')
  await page.mouse.move(first.x, second.y - 12, { steps: 8 })
  await order(received, '2047', '2045', '2043')
  await page.mouse.move(first.x, second.y + 12, { steps: 4 })
  await order(received, '2045', '2047', '2043')
  await expect.poll(async () => (await center(card(page, '2045'))).y).toBeCloseTo(first.y, 0)
  await page.mouse.move(first.x, first.y + 16, { steps: 8 })
  await order(received, '2045', '2047', '2043')
  await page.mouse.move(first.x, first.y - 12, { steps: 4 })
  await order(received, '2047', '2045', '2043')
  await page.mouse.up()
  await order(received, '2047', '2045', '2043')
})

test('inserts between cards in another lane and keeps the new order across views', async ({ page }) => {
  const target = await center(card(page, '2048'))
  await grab(page, '2047')
  await page.mouse.move(target.x, target.y + 30, { steps: 12 })
  const active = lane(page, 'В работе')
  await order(active, '2048', '2047', '2044', '2040')
  await page.mouse.up()
  await page.getByRole('tab', { name: 'Таблица' }).click()
  await expect(page.getByRole('row').filter({ hasText: '2047' })).toContainText('В работе')
  await page.getByRole('tab', { name: 'Канбан' }).click()
  await order(active, '2048', '2047', '2044', '2040')
  await order(lane(page, 'Заявка'), '2045', '2043')
})

test('filtered reordering retains hidden orders and Escape cancels an empty-lane move', async ({ page }) => {
  const search = page.getByRole('textbox')
  await search.fill('Северный звук')
  const active = lane(page, 'В работе')
  const received = lane(page, 'Заявка')
  await order(active, '2048', '2044')
  const target = await center(received)
  await grab(page, '2044')
  await page.mouse.move(target.x, target.y, { steps: 12 })
  await order(received, '2044')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await order(received)
  await order(active, '2048', '2044')
  const record = card(page, '2044')
  await expect(record).toHaveCSS('opacity', '1')
  await record.press('Space')
  await expect(record).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowUp')
  await order(active, '2044', '2048')
  await page.keyboard.press('Space')
  await expect(record).toHaveAttribute('aria-grabbed', 'false')
  await search.clear()
  await order(active, '2044', '2048', '2040')
  await order(received, '2047', '2045', '2043')
  await expect(page.getByRole('region', { name: 'Канбан', exact: true }).getByRole('article')).toHaveCount(12)
})
