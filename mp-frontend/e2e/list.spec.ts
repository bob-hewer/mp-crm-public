import { expect, test, type Locator, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  await expect(page.getByRole('table')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Группировка' })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Список' }).click()
  await page.evaluate(() => document.fonts.ready)
})

async function select(page: Page, label: string, name: string) {
  await page.getByRole('combobox', { name: label }).click()
  await page.getByRole('option', { name, exact: true }).click()
}

const album = 'Запись альбома «Девять песен»'
const row = (page: Page, id: string) => page.locator(`[data-record="${id}"]`)
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const heading = (group: Locator) => group.locator('button[aria-expanded]')
const order = (view: Locator, ...ids: string[]) => expect.poll(() =>
  view.locator('li[data-record]').evaluateAll(elements => elements.map(item => item.dataset.record)),
).toEqual(ids)

test('two-line rows align selection with the title and put the branch control below it', async ({ page }) => {
  await select(page, 'Макет строки', 'Двухстрочный')
  const hierarchy = page.getByRole('switch', { name: 'Иерархический список' })
  for (const [grouping, nested] of [['Без группировки', false], ['Этап', false], ['Этап', true], ['Без группировки', true]] as const) {
    await select(page, 'Группировка', grouping)
    if (await hierarchy.isChecked() !== nested) await hierarchy.click()
    const item = row(page, '2048')
    await expect(item).toHaveCSS('height', grouping === 'Этап' ? '67px' : '68px')
    await expect(row(page, '2045')).toHaveCSS('height', grouping === 'Этап' ? '67px' : '68px')
    const checkbox = await center(item.getByRole('checkbox').locator('span').first())
    const title = await center(item.getByRole('button', { name: album, exact: true }))
    const status = await center(item.getByText('В работе', { exact: true }))
    const priority = await center(item.getByText('Высокий', { exact: true }))
    const tags = await center(item.getByText('Музыка', { exact: true }))
    const detail = await center(item.locator('time'))
    expect(title.x).toBeLessThan(status.x)
    expect(status.x).toBeLessThan(priority.x)
    expect(tags.x).toBeLessThan(detail.x)
    expect(Math.abs(tags.y - detail.y)).toBeLessThan(1)
    expect(Math.abs(checkbox.y - title.y)).toBeLessThan(1)
    expect(checkbox.y).toBeLessThan(detail.y)
    if (nested) {
      const toggle = item.locator('button[aria-expanded]')
      const arrow = await center(toggle.locator('svg').first())
      expect(Math.abs(arrow.x - checkbox.x)).toBeLessThan(1)
      expect(Math.abs(arrow.y - detail.y)).toBeLessThan(1)
      await expect(toggle).toHaveText(grouping === 'Этап' ? '0/1' : '1/2')
    }
  }
})

test('compact tags keep their own controls and never start a row move', async ({ page }) => {
  await select(page, 'Макет строки', 'Двухстрочный')
  const item = row(page, '2048')
  const add = item.getByRole('button', { name: 'Добавить тег' })
  const input = item.getByRole('combobox', { name: 'Название тега' })
  const remove = item.getByRole('button', { name: 'Убрать тег Музыка' })
  const height = () => expect(item).toHaveCSS('height', '68px')
  await height()
  await expect(add).toHaveCSS('height', '20px')
  await expect(add).toHaveCSS('width', '28px')
  await expect(item.locator('.tag-frame').filter({ hasText: 'Музыка' })).toHaveCSS('height', '20px')
  for (const control of [add, remove]) {
    const { x, y } = await center(control)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 24, y, { steps: 4 })
    await expect(item).not.toHaveAttribute('data-drop-slot', 'true')
    await expect(page.locator('[data-row-preview]')).toHaveCount(0)
    await page.mouse.up()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  await remove.click()
  await expect(remove).toHaveCount(0)
  await add.click()
  await expect(input).toBeFocused()
  await expect(item.locator('.control-frame').filter({ has: page.getByRole('combobox') })).toHaveCSS('height', '20px')
  await height()
  await input.fill('Сведение')
  await input.press('Enter')
  await expect(add).toBeFocused()
  await expect(item.getByRole('button', { name: 'Убрать тег Сведение' })).toBeVisible()
  await expect(item.getByRole('checkbox')).not.toBeChecked()
  await height()
  await page.setViewportSize({ width: 380, height: 540 })
  await expect(add).toBeInViewport()
  await add.click()
  await expect(input).toBeInViewport()
  await height()
  await input.press('Escape')
  await expect(add).toBeFocused()
})

test('keyboard moves a root between groups at a specific position and retains selection and focus', async ({ page }) => {
  await select(page, 'Группировка', 'Этап')
  await page.getByRole('switch', { name: 'Иерархический список' }).click()
  const item = row(page, '2040')
  await item.getByRole('checkbox').click()
  for (const key of ['Escape', 'Space']) {
    await item.press('Space')
    await page.keyboard.press('ArrowUp')
    const destination = region(page, 'Заявка')
    await order(destination, '2040', '2047', '2045', '2043')
    await page.keyboard.press('Shift+ArrowDown')
    await order(destination, '2047', '2040', '2045', '2043')
    await page.keyboard.press(key)
    await settled(item)
    await expect(item).toBeFocused()
    await expect(item.getByRole('checkbox')).toBeChecked()
    if (key === 'Escape') await order(region(page, 'В работе'), '2048', '2044', '2040')
    else await order(destination, '2047', '2040', '2045', '2043')
  }
})

test('flat rows have their own corners, grouped rows share one frame and leave a gap between groups', async ({ page }) => {
  const item = row(page, '2048')
  await expect(item).toHaveCSS('height', '46px')
  await expect(item.getByText('Музыка', { exact: true })).toHaveCount(0)
  await expect(item).toHaveCSS('border-radius', '8px')
  await expect(item.getByRole('button')).toHaveCount(1)
  await select(page, 'Группировка', 'Этап')
  await expect(item).toHaveCSS('height', '45px')
  await expect(item).toHaveCSS('border-radius', '0px')
  const panels = page.locator('[data-group] > div')
  const first = panels.first()
  await expect(first).toHaveCSS('border-radius', '8px')
  await expect(first).toHaveCSS('border-top-width', '1px')
  const frame = (await first.boundingBox())!
  expect((await panels.nth(1).boundingBox())!.y - (frame.y + frame.height)).toEqual(12)
})

test('keyboard can place a row at a precise index in another group and restore focus on cancellation', async ({ page }) => {
  await select(page, 'Группировка', 'Этап')
  const destination = region(page, 'Заявка')
  const source = region(page, 'В работе')
  const item = row(page, '2048')
  for (const key of ['Escape', 'Space']) {
    await item.press('Space')
    await page.keyboard.press('ArrowUp')
    await order(destination, '2048', '2047', '2045', '2043')
    await page.keyboard.press('Shift+ArrowDown')
    await order(destination, '2047', '2048', '2045', '2043')
    await page.keyboard.press(key)
    await settled(item)
    await expect(item).toBeFocused()
    if (key === 'Escape') await order(source, '2048', '2044', '2040')
  }
  await order(destination, '2047', '2048', '2045', '2043')
  await order(source, '2044', '2040')
})

test('dropping on a collapsed header inserts first and preserves the total, selection and order link', async ({ page }) => {
  const received = region(page, 'Заявка')
  const active = region(page, 'В работе')
  const destination = heading(received)
  // This order follows all destination items in the original data. Merely
  // changing its stage would put it last instead of first.
  const source = row(page, '2040')
  await source.getByRole('checkbox').click()
  await select(page, 'Группировка', 'Этап')
  await expect(page.getByRole('list')).toHaveCount(4)
  await expect(destination).toHaveAccessibleName('Заявка 3 174 000 ₽')
  await destination.click()
  await order(active, '2048', '2044', '2040')
  await source.dragTo(destination, { sourcePosition: { x: 6, y: 8 }, steps: 12 })
  await expect(destination).toHaveAccessibleName('Заявка 4 271 000 ₽')
  await expect(destination).toHaveAttribute('aria-expanded', 'false')
  await order(active, '2048', '2044')
  await expect(page.getByText('Итого · 12 · 1 033 000 ₽')).toBeVisible()
  await destination.click()
  await order(received, '2040', '2047', '2045', '2043')
  await select(page, 'Макет строки', 'Двухстрочный')
  await expect(source.getByRole('checkbox')).toBeChecked()
  await source.getByRole('button', { name: 'Саунд-дизайн выставки', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox', { name: 'Этап' })).toContainText('Заявка')
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Канбан' }).click()
  await expect(region(page, 'Заявка').locator('[data-record="2040"]')).toBeVisible()
})

test('row drag changes only the client, keyboard drag changes only the owner and Escape cancels', async ({ page }) => {
  await select(page, 'Макет строки', 'Двухстрочный')
  await select(page, 'Группировка', 'Клиент')
  const client = region(page, 'Маяк')
  await row(page, '2048').getByText('Северный звук').dragTo(heading(client), { steps: 12 })
  await expect(client).toContainText(album)
  await select(page, 'Группировка', 'Ответственный')
  const source = region(page, 'Алёна Журавлёва')
  const destination = region(page, 'Денис Климов')
  const toggle = heading(destination)
  const item = source.getByRole('listitem', { name: 'Переместить ' + album })
  await toggle.click()
  for (const key of ['Escape', 'Space']) {
    await item.press('Space')
    await expect(source).toHaveAttribute('data-drop-target', 'true')
    await page.keyboard.press('ArrowDown')
    await expect(destination).toHaveAttribute('data-drop-target', 'true')
    await page.keyboard.press(key)
    await expect(destination).not.toHaveAttribute('data-drop-target')
    if (key === 'Escape') {
      await settled(row(page, '2048'))
      await expect(source).toContainText(album)
      await expect(toggle).toHaveAccessibleName('Денис Климов 3 285 000 ₽')
    }
  }
  await expect(toggle).toBeFocused()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(source).not.toContainText(album)
  await select(page, 'Группировка', 'Без группировки')
  const moved = row(page, '2048')
  await expect(moved).toContainText('Маяк')
  await expect(moved).toContainText('Денис Климов')
  await expect(moved).toContainText('В работе')
})

test('keyboard steps target adjacent groups even when the next header needs scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 540 })
  await select(page, 'Группировка', 'Ответственный')
  const start = region(page, 'Алёна Журавлёва')
  const end = region(page, 'Соня Левина')
  await expect(heading(end)).not.toBeInViewport()
  await start.getByRole('listitem', { name: 'Переместить ' + album }).press('Space')
  await expect(start).toHaveAttribute('data-drop-target', 'true')
  for (const name of ['Денис Климов', 'Максим Котов', 'Соня Левина']) {
    await page.keyboard.press('ArrowDown')
    await expect(region(page, name)).toHaveAttribute('data-drop-target', 'true')
    await expect(heading(region(page, name)).getByText(name)).toBeInViewport()
  }
  await page.keyboard.press('Space')
  await expect(end).toContainText(album)
  await expect(start).not.toContainText(album)
})

test('keyboard reordering keeps the row visible when the flat list starts scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 540 })
  const item = row(page, '2048')
  await item.press('Space')
  await keyboardSlot(row(page, '2048'))
  const rows = page.getByRole('listitem')
  for (let index = 1; index <= 9; index++) {
    await page.keyboard.press('ArrowDown')
    await expect(rows.nth(index)).toHaveAttribute('data-record', '2048')
    await expect(item).toBeInViewport()
  }
  await page.keyboard.press('Space')
  await settled(row(page, '2048'))
  await expect(rows.nth(9)).toHaveAttribute('data-record', '2048')
  await expect(item).toBeFocused()
  await select(page, 'Макет строки', 'Двухстрочный')
  expect(await region(page, 'Список').evaluate(node => node.scrollWidth === node.clientWidth)).toBe(true)
})

async function contentVisible(item: Locator) {
  await expect(item.locator('time')).toBeVisible()
  // Opacity does not affect Playwright's visibility check. Include the ancestors
  // of the date so hiding the row contents cannot pass as keyboard feedback.
  await expect.poll(() => item.evaluate(node => {
    let child: Element | null = node.querySelector('time')
    if (!child) return false
    while (child) {
      if (getComputedStyle(child).opacity === '0') return false
      if (child === node) return true
      child = child.parentElement
    }
    return false
  })).toBe(true)
}

async function keyboardSlot(item: Locator) {
  await expect(item).toHaveAttribute('data-drop-slot', 'true')
  await contentVisible(item)
}

async function settled(item: Locator) {
  await expect(item).not.toHaveAttribute('data-drop-slot', 'true')
  await contentVisible(item)
  await expect(item.page().locator('[data-row-preview]')).toHaveCount(0)
}

async function startDrag(page: Page, item: Locator) {
  const original = await item.evaluate(node => ({
    width: node.getBoundingClientRect().width, text: node.textContent!,
    background: getComputedStyle(node).backgroundColor,
  }))
  const { y } = await center(item)
  const x = (await item.boundingBox())!.x + 6
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 10, y, { steps: 4 })

  const preview = page.locator('[data-row-preview]')
  await expect(preview).toBeVisible()
  expect(await preview.evaluate(node => !!node.closest('[inert]'))).toBe(true)
  await expect(preview).toHaveText(original.text)
  await expect(preview.locator('[role=checkbox]')).toHaveCount(1)
  await contentVisible(preview)
  await expect.poll(() => preview.evaluate((node, width) =>
    Math.abs(node.getBoundingClientRect().width - width), original.width,
  )).toBeLessThan(1)
  await expect(item).toHaveCount(1)
  await expect(item).toHaveAttribute('data-drop-slot', 'true')
  await expect.poll(() => item.evaluate((node, originalBackground) => {
    const color = getComputedStyle(node).backgroundColor
    return color !== originalBackground && color !== 'rgba(0, 0, 0, 0)' &&
      [...node.children].every(child => getComputedStyle(child).opacity === '0')
  }, original.background)).toBe(true)
  return x + 10
}

async function center(item: Locator) {
  return item.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  })
}

async function reverseThenDrop(page: Page, view: Locator, firstId: string, secondId: string, lastId: string) {
  const first = row(page, firstId)
  const second = row(page, secondId)
  const start = (await center(first)).y
  const target = (await second.boundingBox())!
  const down = target.y + target.height / 3
  const x = await startDrag(page, first)
  await page.mouse.move(x, down - 3, { steps: 6 })
  await order(view, firstId, secondId, lastId)
  await page.mouse.move(x, down + 3, { steps: 4 })
  await order(view, secondId, firstId, lastId)
  // On reversal, measure a third from the bottom of the displaced neighbour.
  await expect.poll(async () => (await center(second)).y).toBeCloseTo(start, 0)
  const moved = (await second.boundingBox())!
  const up = moved.y + moved.height * 2 / 3
  await page.mouse.move(x, up + 3, { steps: 5 })
  await order(view, secondId, firstId, lastId)
  await page.mouse.move(x, up - 3, { steps: 4 })
  await order(view, firstId, secondId, lastId)
  await page.mouse.move(x, down + 3, { steps: 6 })
  await page.mouse.up()
  await settled(first)
  await order(view, secondId, firstId, lastId)
}

for (const layout of ['Однострочный', 'Двухстрочный']) {
  test(`group reorder crosses one third of the current neighbour in either direction — ${layout}`, async ({ page }) => {
    await select(page, 'Макет строки', layout)
    await select(page, 'Группировка', 'Этап')
    const group = region(page, 'Заявка')
    await reverseThenDrop(page, group, '2047', '2045', '2043')
    await order(region(page, 'В работе'), '2048', '2044', '2040')
  })

  test(`inserting between two records in another group supports cancel and commit — ${layout}`, async ({ page }) => {
    await select(page, 'Макет строки', layout)
    await select(page, 'Группировка', 'Этап')
    const source = region(page, 'В работе')
    const destination = region(page, 'Заявка')
    const item = row(page, '2048')
    const threshold = (await center(row(page, '2045'))).y
    for (const cancel of [true, false]) {
      await order(source, '2048', '2044', '2040')
      await order(destination, '2047', '2045', '2043')
      // Cancelling animates neighbours back to their original positions.
      await expect.poll(async () => (await center(row(page, '2045'))).y).toBeCloseTo(threshold, 0)
      const x = await startDrag(page, item)
      await page.mouse.move(x, threshold - 8, { steps: 16 })
      await order(destination, '2047', '2048', '2045', '2043')
      await order(source, '2044', '2040')
      await expect(destination.locator('[data-drop-slot=true]')).toHaveAttribute('data-record', '2048')
      if (cancel) await page.keyboard.press('Escape')
      await page.mouse.up()
      await settled(item)
    }
    await order(destination, '2047', '2048', '2045', '2043')
    await order(source, '2044', '2040')
    await select(page, 'Группировка', 'Без группировки')
    await expect(item).toContainText('Заявка')
    await select(page, 'Группировка', 'Этап')
    await order(destination, '2047', '2048', '2045', '2043')
  })

  test(`flat list uses one-third thresholds and keeps hidden records on reorder — ${layout}`, async ({ page }) => {
    await select(page, 'Макет строки', layout)
    await page.getByRole('textbox').fill('Северный звук')
    const list = page.getByRole('list')
    await order(list, '2048', '2044', '2042')
    const first = row(page, '2048')
    await reverseThenDrop(page, list, '2048', '2044', '2042')
    await first.press('Space')
    await keyboardSlot(first)
    await page.keyboard.press('ArrowDown')
    await order(list, '2044', '2042', '2048')
    await keyboardSlot(first)
    await page.keyboard.press('Escape')
    await settled(first)
    await order(list, '2044', '2048', '2042')
    await first.press('Space')
    await keyboardSlot(first)
    await page.keyboard.press('ArrowDown')
    await order(list, '2044', '2042', '2048')
    await keyboardSlot(first)
    await page.keyboard.press('Space')
    await settled(first)
    await page.getByRole('textbox').clear()
    await order(list, '2047', '2046', '2045', '2044', '2043', '2042', '2048', '2041', '2040', '2039', '2038', '2037')
    await page.getByRole('tab', { name: 'Таблица' }).click()
    await expect(page.getByRole('row').nth(7)).toContainText('2048')
    await page.getByRole('tab', { name: 'Канбан' }).click()
    await expect(region(page, 'В работе').getByRole('article')).toContainText(['2044', '2048', '2040'])
  })
}
