import { expect, test, type Locator, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  await page.getByRole('tab', { name: 'Список' }).click()
  await page.getByRole('combobox', { name: 'Макет строки' }).click()
  await page.getByRole('option', { name: 'Двухстрочный' }).click()
  await page.getByRole('switch', { name: 'Иерархический список' }).click()
  await page.evaluate(() => document.fonts.ready)
})

const row = (page: Page, id: string) => page.locator(`[data-record="${id}"]`)
const branch = (page: Page, id: string) => row(page, id).locator('button[aria-expanded]')
const marker = (page: Page) => page.locator('[data-drop-placement]')
const slot = (page: Page) => page.locator('[data-drop-slot]')
const following = (item: Locator) => item.locator('xpath=following-sibling::li[1]')
const roots = (page: Page) => page.locator('[data-record][aria-level="1"]')

async function begin(item: Locator) {
  const page = item.page()
  await expect(slot(page)).toHaveCount(0)
  await item.scrollIntoViewIfNeeded()
  const { x, y, height } = (await item.boundingBox())!
  await page.mouse.move(x + 5, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + 18, y + height / 2, { steps: 4 })
  const preview = page.locator('[data-row-preview]')
  await expect(preview).toBeVisible()
  await expect(preview).toHaveText((await item.textContent())!)
  // The grouped row has one divider and the preview has its own frame.
  // Their contents must take up exactly the same height while dragging.
  const contentHeight = await item.locator(':scope > div').evaluate(node => node.clientHeight)
  expect(await preview.locator(':scope > div').evaluate(node => node.clientHeight)).toBe(contentHeight)
  await expect(preview.locator('time')).toBeVisible()
  await expect(preview.locator('button[role=checkbox]')).toHaveCount(1)
  await expect(item).toHaveAttribute('data-drop-slot', 'true')
  await expect(item.locator(':scope > div')).toHaveCSS('opacity', '0')
  expect((await item.boundingBox())!.height).toBeCloseTo(height)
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
  await page.getByRole('switch', { name: 'Счётчик выполненных' }).click()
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

for (const layout of ['Однострочный', 'Двухстрочный']) {
  test(`a branch moves one third into its sibling in either direction — ${layout}`, async ({ page }) => {
    await page.getByRole('combobox', { name: 'Макет строки' }).click()
    await page.getByRole('option', { name: layout }).click()
    const source = row(page, '2044')
    const sibling = row(page, '2042')
    const child = row(page, '2038')
    const start = (await source.boundingBox())!
    const target = (await sibling.boundingBox())!
    const x = start.x + 24
    await begin(source)
    const down = target.y + target.height / 3
    await page.mouse.move(x, down - 3, { steps: 6 })
    await expect(following(source)).toHaveAttribute('data-record', '2038')
    await expect(following(child)).toHaveAttribute('data-record', '2042')
    await page.mouse.move(x, down + 3)
    await expect(following(sibling)).toHaveAttribute('data-drop-slot', 'true')
    await expect(following(source)).toHaveAttribute('data-record', '2038')
    await expect.poll(async () => (await sibling.boundingBox())!.y).toBeCloseTo(start.y, 0)
    expect((await source.boundingBox())!.height).toBeCloseTo(start.height)
    const moved = (await sibling.boundingBox())!
    const up = moved.y + moved.height * 2 / 3
    await page.mouse.move(x, up + 3, { steps: 8 })
    await expect(following(sibling)).toHaveAttribute('data-drop-slot', 'true')
    await page.mouse.move(x, up - 3)
    await expect(following(child)).toHaveAttribute('data-record', '2042')
    await page.mouse.move(x, down + 3, { steps: 8 })
    await page.mouse.up()
    await expect(slot(page)).toHaveCount(0)
    await expect(following(sibling)).toHaveAttribute('data-record', '2044')
    await expect(following(source)).toHaveAttribute('data-record', '2038')
    await expect(source).toHaveAttribute('data-parent', '2048')
  })
}

test('reversing over the gap does not recross the old threshold of an eligible parent', async ({ page }) => {
  await page.getByRole('button', { name: 'Свернуть все ветки' }).click()
  const source = row(page, '2048')
  const target = row(page, '2047')
  const { x, y, height } = (await target.boundingBox())!
  await begin(source)
  await aim(target, .65)
  await expect(following(target)).toHaveAttribute('data-drop-slot', 'true')
  await page.mouse.move(x + 40, y + height * .1, { steps: 6 })
  await page.mouse.up()
  await expect(slot(page)).toHaveCount(0)
  await expect(roots(page).first()).toHaveAttribute('data-record', '2047')
  await expect(roots(page).nth(1)).toHaveAttribute('data-record', '2048')
  await expect(branch(page, '2047')).toHaveAttribute('aria-expanded', 'false')
})

test('a displaced neighbour starts a fresh dwell only at its new position', async ({ page }) => {
  await page.getByRole('button', { name: 'Свернуть все ветки' }).click()
  const source = row(page, '2048')
  const target = row(page, '2047')
  const start = (await source.boundingBox())!
  const { x, y, height } = (await target.boundingBox())!
  await begin(source)
  await aim(target, .05)
  // Stop immediately after the swap. No further pointer event can clear a stale timer.
  const heldY = y + height * .6
  await page.mouse.move(x + 40, heldY)
  await expect(following(target)).toHaveAttribute('data-drop-slot', 'true')
  await expect.poll(async () => (await target.boundingBox())!.y).toBeCloseTo(start.y, 0)
  const gap = (await source.boundingBox())!
  expect(heldY).toBeGreaterThan(gap.y)
  expect(heldY).toBeLessThan(gap.y + gap.height)
  // Wait beyond the 500 ms dwell without moving the mouse off the empty slot.
  await page.waitForTimeout(600)
  await expect(marker(page)).toHaveCount(0)
  await expect(source).toHaveAttribute('aria-level', '1')

  await aim(target, .95)
  await page.waitForTimeout(250)
  await expect(marker(page)).toHaveCount(0)
  await expect(target).toHaveAttribute('data-drop-placement', 'inside')
  await expect(source).toHaveAttribute('data-parent', '2047')
  await page.mouse.up()
  await expect(slot(page)).toHaveCount(0)
  await expect(source).toHaveAttribute('data-parent', '2047')
})

for (const [edge, sourceId, targetId, fraction] of [
  ['top', '2048', '2047', .05],
  ['bottom', '2047', '2048', .95],
] as const) {
  test(`dwell near the ${edge} edge of a row nests a branch without crossing the reorder threshold`, async ({ page }) => {
    await page.getByRole('button', { name: 'Свернуть все ветки' }).click()
    const source = row(page, sourceId)
    const target = row(page, targetId)
    await begin(source)
    await aim(target, fraction)
    await expect(source).toHaveAttribute('aria-level', '1')
    await expect(target).toHaveAttribute('data-drop-placement', 'inside')
    await expect(source).toHaveAttribute('data-parent', targetId)
    await page.mouse.up()
    await expect(slot(page)).toHaveCount(0)
    await expect(source).toHaveAttribute('data-parent', targetId)
    await expect(source).toHaveAttribute('aria-level', '2')
  })
}

test('dwell nests an entire branch and opens the destination, Escape leaves the tree untouched', async ({ page }) => {
  const source = row(page, '2044')
  const target = row(page, '2047')
  await branch(page, '2047').click()
  for (const cancel of [true, false]) {
    await begin(source)
    await aim(target, .05)
    await expect(target).toHaveAttribute('data-drop-placement', 'inside')
    await expect(following(target)).toHaveAttribute('data-drop-slot', 'true')
    await expect(source).toHaveAttribute('data-parent', '2047')
    await expect(branch(page, '2047')).toHaveAttribute('aria-expanded', 'false')
    await expect(row(page, '2039')).toHaveCount(0)
    if (cancel) await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(marker(page)).toHaveCount(0)
    await expect(slot(page)).toHaveCount(0)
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
  await aim(row(page, '2048'), .8)
  await expect(row(page, '2048')).toHaveAttribute('data-drop-placement', 'inside')
  await aim(row(page, '2048'), 0.95)
  await expect(row(page, '2048')).toHaveAttribute('data-drop-placement', 'inside')
  await aim(row(page, '2047'), 0.1)
  await expect(marker(page)).toHaveCount(0)
  await expect(following(slot(page))).toHaveAttribute('data-record', '2047')
  await expect(slot(page)).toHaveAttribute('aria-level', '1')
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
  await expect(book).toBeFocused()
  await expect(book.locator(':scope > div')).toHaveCSS('opacity', '1')
  await expect(slot(page)).toHaveAttribute('aria-level', '2')
  await page.keyboard.press('Space')
  await expect(slot(page)).toHaveCount(0)
  await expect(book).toHaveAttribute('data-parent', '2047')
  await expect(book).toBeFocused()
  await book.press('Space')
  await expect(slot(page)).toHaveAttribute('data-record', '2046')
  await page.keyboard.press('ArrowLeft')
  await expect(slot(page)).toHaveAttribute('aria-level', '1')
  await page.keyboard.press('ArrowUp')
  await expect(following(slot(page))).toHaveAttribute('data-record', '2047')
  await expect(slot(page)).toHaveAttribute('aria-level', '1')
  await page.keyboard.press('Enter')
  await expect(roots(page).nth(1)).toHaveAttribute('data-record', '2046')
  await expect(book).toBeFocused()
  await page.getByRole('textbox').fill('2044')
  await expect(row(page, '2048')).toBeVisible()
  await expect(row(page, '2038')).toHaveCount(0)
  const concert = row(page, '2044')
  await concert.press('Space')
  await page.keyboard.press('ArrowLeft')
  await expect(roots(page).last()).toHaveAttribute('data-drop-slot', 'true')
  await expect(concert).toBeFocused()
  await page.keyboard.press('Space')
  await page.getByRole('textbox').clear()
  await expect(concert).toHaveAttribute('aria-level', '1')
  await expect(row(page, '2038')).toHaveAttribute('data-parent', '2044')
  await expect(page.getByRole('listitem')).toHaveCount(12)
})

test('a keyboard drop preserves focus explicitly moved to search before the drop render commits', async ({ page }) => {
  const book = row(page, '2046')
  await book.press('Space')
  await page.keyboard.press('ArrowRight')
  await expect(slot(page)).toHaveAttribute('data-parent', '2047')
  const search = page.getByRole('textbox')
  // Schedule both actions in one input turn. Two separate Playwright calls
  // can let the deferred drag-end render finish before the focus change.
  await search.evaluate(input => {
    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ' ', code: 'Space' }))
    input.focus()
  })
  await expect(slot(page)).toHaveCount(0)
  await expect(book).toHaveAttribute('data-parent', '2047')
  await expect(search).toBeFocused()
})

async function groupBy(page: Page, name: string) {
  await page.getByRole('combobox', { name: 'Группировка' }).click()
  await page.getByRole('option', { name, exact: true }).click()
}

const group = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const heading = (section: Locator) => section.locator('button[aria-expanded]').first()
const order = (section: Locator, ...ids: string[]) => expect.poll(() =>
  section.locator('li[data-record]').evaluateAll(rows => rows.map(item => item.dataset.record)),
).toEqual(ids)

test('each grouping displays only local parent links and restores the entire outline when removed', async ({ page }) => {
  const outline = () => page.locator('[data-record]').evaluateAll(rows =>
    rows.map(item => [item.dataset.record, item.dataset.parent, item.getAttribute('aria-level')]))
  const original = await outline()
  expect(original).toHaveLength(12)
  await expect(roots(page)).toHaveCount(7)

  await groupBy(page, 'Этап')
  await expect(roots(page)).toHaveCount(11)
  await order(group(page, 'В работе'), '2048', '2044', '2040')
  await expect(branch(page, '2048')).toHaveText('0/1')
  await expect(row(page, '2044')).toHaveAttribute('data-parent', '2048')
  await expect(branch(page, '2044')).toHaveCount(0)
  await expect(group(page, 'На согласовании').locator('[data-record="2038"]')).toHaveAttribute('aria-level', '1')
  await expect(group(page, 'Готово').locator('[data-record="2042"]')).toHaveAttribute('aria-level', '1')
  await expect(row(page, '2042')).not.toHaveAttribute('data-parent')

  await groupBy(page, 'Клиент')
  await order(group(page, 'Северный звук'), '2048', '2044', '2042')
  await expect(branch(page, '2048')).toHaveText('1/2')
  await expect(row(page, '2042')).toHaveAttribute('data-parent', '2048')
  await expect(row(page, '2038')).toHaveAttribute('aria-level', '1')
  await expect(row(page, '2041')).toHaveAttribute('data-parent', '2043')

  await groupBy(page, 'Ответственный')
  await expect(branch(page, '2048')).toHaveCount(0)
  await expect(row(page, '2044')).toHaveAttribute('aria-level', '1')
  await expect(branch(page, '2047')).toHaveText('1/1')
  await expect(row(page, '2039')).toHaveAttribute('data-parent', '2047')

  await groupBy(page, 'Без группировки')
  await expect.poll(outline).toEqual(original)
  await expect(branch(page, '2048')).toHaveText('1/2')
  await expect(branch(page, '2044')).toHaveText('0/1')
})

test('collapsing a group preserves branch disclosure and selection independently of other groups', async ({ page }) => {
  await groupBy(page, 'Этап')
  const active = heading(group(page, 'В работе'))
  const album = branch(page, '2048')
  const child = row(page, '2044')
  const separate = row(page, '2038')
  await child.getByRole('checkbox').click()
  await album.click()
  await expect(child).toBeHidden()
  await expect(separate).toBeVisible()
  await expect(active).toHaveAttribute('aria-expanded', 'true')
  await active.click()
  await expect(active).toHaveAttribute('aria-expanded', 'false')
  await expect(row(page, '2048')).toBeHidden()
  await expect(separate).toBeVisible()
  await active.click()
  await expect(album).toHaveAttribute('aria-expanded', 'false')
  await expect(child).toBeHidden()
  await expect(row(page, '2040')).toBeVisible()
  await album.click()
  await expect(child.getByRole('checkbox')).toBeChecked()
  await expect(child).toHaveAttribute('data-parent', '2048')
})

test('a pointer move to another group can be cancelled and changes only the dragged parent on drop', async ({ page }) => {
  await groupBy(page, 'Этап')
  const active = group(page, 'В работе')
  const destination = group(page, 'Заявка')
  const album = row(page, '2048')
  await album.getByRole('checkbox').click()
  for (const cancel of [true, false]) {
    await begin(album)
    await aim(heading(destination))
    await expect(destination.locator('[data-drop-slot]')).toHaveAttribute('data-record', '2048')
    await order(active, '2044', '2040')
    await expect(slot(page)).toHaveAttribute('aria-level', '1')
    if (cancel) await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(slot(page)).toHaveCount(0)
    await expect(page.locator('[data-row-preview]')).toHaveCount(0)
    if (cancel) {
      await order(active, '2048', '2044', '2040')
      await order(destination, '2047', '2045', '2043')
      await expect(row(page, '2044')).toHaveAttribute('data-parent', '2048')
      await expect(branch(page, '2048')).toHaveText('0/1')
    }
  }
  await order(destination, '2048', '2047', '2045', '2043')
  await order(active, '2044', '2040')
  await expect(album.getByRole('checkbox')).toBeChecked()
  await expect(album).toContainText('Заявка')
  await expect(album).toContainText('Северный звук')
  await expect(album).toContainText('Алёна Журавлёва')
  await expect(branch(page, '2048')).toHaveCount(0)
  await expect(row(page, '2044')).toHaveAttribute('aria-level', '1')
  await expect(row(page, '2044')).toContainText('В работе')
  await groupBy(page, 'Без группировки')
  await expect(branch(page, '2048')).toHaveText('1/2')
  await expect(row(page, '2044')).toHaveAttribute('data-parent', '2048')
  await expect(row(page, '2042')).toHaveAttribute('data-parent', '2048')
  await expect(row(page, '2038')).toHaveAttribute('data-parent', '2044')
})

test('dropping on a folded group header inserts first even for a record ordered after its new peers', async ({ page }) => {
  await groupBy(page, 'Этап')
  const destination = group(page, 'Заявка')
  const header = heading(destination)
  await header.click()
  await begin(row(page, '2040'))
  await aim(header)
  await expect(destination.locator('[data-drop-slot]')).toHaveAttribute('data-record', '2040')
  await page.mouse.up()
  await expect(slot(page)).toHaveCount(0)
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  await expect(header).toHaveAccessibleName('Заявка 4 271 000 ₽')
  await header.click()
  await order(destination, '2040', '2047', '2045', '2043')
  await order(group(page, 'В работе'), '2048', '2044')
  await expect(row(page, '2044')).toHaveAttribute('data-parent', '2048')
})

test('a child moved to a different stage keeps its parent when grouping is removed', async ({ page }) => {
  await groupBy(page, 'Этап')
  const destination = group(page, 'Заявка')
  const concert = row(page, '2044')
  await begin(concert)
  await aim(heading(destination))
  await expect(destination.locator('[data-drop-slot]')).toHaveAttribute('data-record', '2044')
  await page.mouse.up()
  await expect(slot(page)).toHaveCount(0)
  await expect(concert).toContainText('Заявка')
  await expect(concert).toHaveAttribute('aria-level', '1')
  await groupBy(page, 'Без группировки')
  await expect(concert).toHaveAttribute('data-parent', '2048')
  await expect(row(page, '2038')).toHaveAttribute('data-parent', '2044')
})
