import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

const field = (page: Page, type: string) => page.locator('[data-field-type="' + type + '"]')
const controls = (page: Page, type: string) => field(page, type).locator('[data-field-controls]').first()

function surface(element: Element) {
  const styles = getComputedStyle(element)
  return [styles.backgroundColor, styles.color, styles.boxShadow]
}

test('read-only values stay static on hover and keep their copy action available', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'])
  await page.goto('/e2e/components.html?fields')
  const number = controls(page, 'auto_number')
  const copy = number.locator('[data-copy-field]')
  await expect(copy).toHaveCSS('opacity', '1')
  const initial = await number.evaluate(surface)
  await number.getByText('ALB-0042').hover()
  expect(await number.evaluate(surface)).toEqual(initial)
  await expect(copy).toHaveCSS('opacity', '1')
  await copy.click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('ALB-0042')

  await page.goto('/e2e/relations.html?all&restricted')
  for (const presentation of ['link', 'tag']) {
    await page.mouse.move(1, 1)
    const owner = page.locator(`[data-presentation="${presentation}"] [data-field-type="relation"]`)
      .filter({ hasText: 'Ответственный' })
    const name = owner.getByText('Алёна Журавлёва')
    await expect(name).toHaveCSS('cursor', 'default')
    const frames = await owner.locator('.control-frame, .tag-frame').all()
    expect(frames).toHaveLength(presentation === 'tag' ? 2 : 1)
    const colors = () => Promise.all(frames.map(frame => frame.evaluate(surface)))
    const before = await colors()
    await name.hover()
    expect(await colors()).toEqual(before)
  }
})

test('text selection stays inside editable values and disabled fields never show a text cursor', async ({ page }) => {
  await page.goto('/e2e/components.html?fields')
  const title = field(page, 'short_text')
  const caption = title.locator('label')
  const number = field(page, 'auto_number').getByText('ALB-0042')
  const tag = field(page, 'multi_enum').locator('.tag-frame').first()
  for (const text of [page.locator('h1'), caption, number, tag]) {
    await expect(text).toHaveCSS('user-select', 'none')
    await expect(text).toHaveCSS('cursor', 'default')
  }
  await number.dblclick()
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('')
  await expect(field(page, 'auto_number').locator(':focus')).toHaveCount(0)

  const short = title.getByRole('textbox')
  const long = field(page, 'long_text').getByRole('textbox')
  const editor = field(page, 'rich_text').getByRole('textbox')
  for (const input of [short, long, editor]) await expect(input).toHaveCSS('user-select', 'text')
  await caption.click()
  await expect(short).toBeFocused()
  await short.press('Control+a')
  expect(await short.evaluate((input: HTMLInputElement) => input.selectionEnd! - input.selectionStart!))
    .toBe((await short.inputValue()).length)

  await page.getByRole('switch', { name: 'Неактивные' }).click()
  for (const input of [short, long, editor]) {
    await expect(input).toHaveCSS('cursor', 'default')
    await expect(input).toHaveCSS('user-select', 'none')
  }
  await title.locator('.control-frame').click()
  await expect(short).not.toBeFocused()
})

test('linear groups share one label width and offer only single-line presentations', async ({ page }) => {
  await page.goto('/e2e/components.html?fields&linear')
  await expect(field(page, 'short_text')).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const rows = page.locator('[data-field-group] [data-field-type]')
  expect(await rows.evaluateAll(nodes => [...new Set(nodes.map(node => node.getAttribute('data-field-type')))].sort())).toEqual([
    'auto_number', 'boolean', 'contact', 'createdAt', 'createdBy', 'currency', 'date', 'dateRange', 'datetime', 'datetimeRange', 'decimal',
    'duration', 'email', 'enum', 'expression', 'integer', 'lookup', 'multi_enum', 'parent', 'parent_many',
    'phone', 'relation', 'relation_many', 'rollup', 'short_text', 'time', 'updatedAt', 'updatedBy', 'url', 'uuid',
  ])
  expect(await rows.evaluateAll(nodes => nodes.every(node =>
    node.getBoundingClientRect().height === 32 && node.getAttribute('data-field-layout') === 'linear'))).toBe(true)
  const group = page.locator('[data-field-group]').filter({ has: field(page, 'short_text') })
  await expect(group).toHaveCSS('row-gap', '5px')
  const starts = () => group.locator('[data-field-controls]').evaluateAll(nodes =>
    [...new Set(nodes.map(node => node.getBoundingClientRect().left))])
  const x = await starts()
  expect(x).toHaveLength(1)
  await group.evaluate(node => node.style.setProperty('--spacing-field-label', '140px'))
  expect(await starts()).toEqual([x[0] - 36])
  expect((await controls(page, 'email').boundingBox())!.x).toBe(x[0])
  await expect(page.getByRole('separator')).toHaveCount(0)

  const title = controls(page, 'short_text')
  const input = title.getByRole('textbox')
  expect((await title.boundingBox())!.width).toBeLessThan(200)
  await input.fill('Большое длинное название для широкой строки')
  await expect.poll(async () => (await title.boundingBox())!.width).toBeGreaterThan(300)
  await input.fill('')
  await expect(title).toHaveCSS('width', '200px')
  await input.press('Enter')
  await expect(title).toHaveCSS('width', '200px')
  await expect(title.locator('[data-copy-field]')).toHaveCount(0)
  await page.getByRole('switch', { name: 'На всю ширину' }).click()
  const full = (await title.boundingBox())!.width
  expect(full).toBeGreaterThan(650)
  await expect(controls(page, 'date')).toHaveCSS('width', full + 'px')
  await expect(controls(page, 'integer')).toHaveCSS('width', full + 'px')
})

test('date masks keep their editable width and can scroll inside a narrow group', async ({ page }) => {
  await page.goto('/e2e/components.html?fields&linear')
  for (const [type, width] of [['date', 184], ['datetime', 224], ['dateRange', 296], ['datetimeRange', 392]] as const) {
    const row = controls(page, type)
    await row.locator('input').focus()
    await row.getByRole('button', { name: 'Очистить' }).click()
    await expect(row).toHaveCSS('width', width + 'px')
    await expect(row.locator('input')).toHaveValue('')
    await row.locator('input').press('Enter')
  }
  await page.setViewportSize({ width: 320, height: 740 })
  const time = controls(page, 'datetime')
  await time.locator('input').focus()
  expect(await time.evaluate(node => node.scrollWidth)).toBeGreaterThanOrEqual(224)
  await time.evaluate(node => node.scrollTo(node.scrollWidth, 0))
  await expect.poll(() => time.evaluate(node => node.scrollLeft)).toBeGreaterThan(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})

for (const layout of ['tile', 'linear'] as const) {
  test(layout + ' help and copy are optional, accessible in view mode and do not start an edit', async ({ page }) => {
    await page.goto('/e2e/components.html?fields&' + layout)
    const row = field(page, 'short_text')
    await expect(row.locator('label')).toHaveCSS('font-size', layout === 'linear' ? '14px' : '12px')
    const hint = row.getByRole('button', { name: /Название записи/ })
    await expect(hint).toHaveJSProperty('tabIndex', -1)
    await expect(row.getByRole('textbox')).toHaveAccessibleDescription(/Название записи/)
    await expect(page.locator('[data-field-help=info]:not([tabindex="-1"])')).toHaveCount(0)
    await expect(field(page, 'email').locator('[data-field-help]')).toHaveCount(0)
    for (const type of ['short_text', 'expression']) {
      const offset = await field(page, type).locator('[data-field-help]').evaluate(icon => {
        const caption = icon.parentElement!
        const box = icon.getBoundingClientRect()
        const styles = getComputedStyle(caption)
        return {
          tile: caption.getBoundingClientRect().right - parseFloat(styles.paddingRight) - box.right,
          linear: box.left - caption.firstElementChild!.getBoundingClientRect().right - parseFloat(styles.columnGap),
        }
      })
      expect(Math.abs(offset[layout])).toBeLessThan(1)
    }
    if (layout === 'linear') await page.getByRole('radio', { name: 'Тёмная тема' }).click()
    await hint.hover()
    await expect(page.getByRole('tooltip')).toContainText('Название записи', { timeout: 600 })
    const tooltip = page.getByRole('tooltip')
    await expect(hint).toHaveCSS('cursor', 'default')
    await expect(hint.locator('svg')).toHaveCSS('width', '14px')
    await expect(tooltip).toHaveCSS('cursor', 'default')
    await expect(tooltip).toHaveClass(/ring-popup-border/)
    const colors = await tooltip.evaluate(surface)
    await field(page, 'enum').getByRole('combobox').click()
    const menu = page.getByRole('listbox')
    await expect(menu).toBeVisible()
    // Combobox.Popup paints the surface around the transparent Combobox.List.
    const popup = page.locator('.ring-popup-border').filter({ has: menu })
    await expect(popup).toBeVisible()
    expect(await popup.evaluate(surface)).toEqual(colors)
    await expect(menu).toHaveCSS('color', colors[1])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await hint.focus()
    await expect(tooltip).toBeVisible()
    await expect(row).toHaveAttribute('data-field-mode', 'view')
    const copy = row.locator('[data-copy-field]')
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
    await copy.hover()
    await expect(copy).not.toHaveAttribute('title')
    await expect(tooltip).toHaveText('Копировать значение')
    await copy.click()
    await expect(copy.getByRole('status')).toHaveText('Не удалось скопировать')
    await expect(tooltip).toHaveText('Не удалось скопировать')
    await expect(row).toHaveAttribute('data-field-mode', 'view')
    await row.getByRole('textbox').focus()
    await expect(copy).toHaveCount(0)
    await row.getByRole('textbox').press('Escape')
    await expect(copy).toHaveCount(1)
    await page.getByRole('switch', { name: 'Подсказки' }).click()
    await expect(hint).toHaveCount(0)
    await page.getByRole('switch', { name: 'Копирование' }).click()
    await expect(page.locator('[data-copy-field]')).toHaveCount(0)
  })
}

test('only admin examples offer formula editing, clear preserves Monaco undo and resets substitutions', async ({ page }) => {
  await page.goto('/e2e/components.html?fields')
  await expect(field(page, 'expression')).toBeVisible()
  await expect(field(page, 'formulaEditor')).toHaveCount(0)
  await expect(field(page, 'dynamicFilter')).toHaveCount(0)
  await page.goto('/e2e/components.html?fields&admin')
  const formula = field(page, 'formulaEditor')
  await expect(formula.locator('[data-token-start]')).toHaveCount(1)
  await expect(page.locator('[data-field-mode=view], [data-copy-field]')).toHaveCount(0)
  await formula.getByRole('button', { name: 'Очистить' }).click()
  const input = formula.locator('textarea.inputarea')
  await expect(input).toHaveValue('')
  await expect(input).toBeFocused()
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('SUM({price},{discount})')
  const filter = field(page, 'dynamicFilter')
  await filter.getByRole('button', { name: 'Очистить' }).click()
  await expect(filter.getByRole('combobox')).toHaveValue('')
  await page.getByRole('heading', { level: 1 }).click()
  await expect(filter.getByRole('combobox')).toHaveValue('')
  await expect(field(page, 'short_text')).toHaveAttribute('data-field-mode', 'edit')
  await expect(field(page, 'rich_text').getByRole('group', { name: 'Форматирование' })).toBeVisible()
})
