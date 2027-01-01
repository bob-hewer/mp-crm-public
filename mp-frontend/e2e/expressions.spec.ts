import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated Monaco fixture is only served by the local Vite test server.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/expressions.html')
})

async function openWrapped(page: Page) {
  const field = page.locator('[data-field-type="wrappedExpression"]')
  const badges = field.locator('[data-token-start]')
  await expect(badges).toHaveCount(2)
  await page.evaluate(() => document.fonts.ready)
  const first = (await badges.first().boundingBox())!
  const second = (await badges.last().boundingBox())!
  expect(second.y).toBeGreaterThan(first.y)
  await field.locator('label').click()
  const input = field.locator('textarea.inputarea')
  await expect(input).toBeFocused()
  return { field, badges, input, first, second }
}

test('line navigation follows the rendered badges on both sides of the same wrap', async ({ page }) => {
  const { field, badges, input, first, second } = await openWrapped(page)
  const cursor = field.locator('[data-expression-caret]')
  async function checkPosition(key: string, x: number, y: number) {
    await page.keyboard.press(key)
    await expect(badges).toHaveCount(2)
    await expect.poll(async () => {
      const box = await cursor.boundingBox()
      return box && Math.abs(box.x - x) < 1 && box.y >= y && box.y < y + first.height
    }).toBe(true)
  }
  const operator = (await field.locator('[data-source-start]').boundingBox())!
  await checkPosition('ArrowUp', operator.x + operator.width, first.y)
  await checkPosition('Home', first.x, first.y)
  await checkPosition('ArrowDown', second.x, second.y)
  await checkPosition('End', second.x + second.width, second.y)
  await checkPosition('Home', second.x, second.y)
  await page.keyboard.press('Control+ArrowRight')
  await page.keyboard.press('Control+Backspace')
  await expect(input).toHaveValue('ROUND({price}, 2) + ')
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('ROUND({price}, 2) + SUM({qty},{discount})')
})

test('clicks in plain text work without caretPositionFromPoint', async ({ page }) => {
  await page.evaluate(() => {
    Object.defineProperty(Document.prototype, 'caretPositionFromPoint', { value: undefined })
  })
  const { field, input } = await openWrapped(page)
  const operator = (await field.locator('[data-source-start]').boundingBox())!
  await page.mouse.click(operator.x + 1, operator.y + operator.height / 2)
  await page.keyboard.insertText('1')
  await expect(input).toHaveValue('ROUND({price}, 2)1 + SUM({qty},{discount})')
})

test('dragging between non-selectable badges selects the original source in either direction', async ({ page }) => {
  const { input, first, second, badges } = await openWrapped(page)
  await expect(badges.first().locator('.tag-frame')).toHaveCSS('user-select', 'none')
  for (const [from, to] of [[first, second], [second, first]]) {
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 })
    await page.mouse.up()
    await page.keyboard.insertText('42')
    await expect(input).toHaveValue('42')
    await page.keyboard.press('Control+z')
    await expect(input).toHaveValue('ROUND({price}, 2) + SUM({qty},{discount})')
    await page.keyboard.press('Control+End')
  }
})

async function openFilter(page: Page) {
  const field = page.locator('[data-field-type="dynamicFilter"]')
  const combo = field.getByRole('combobox', { name: 'Динамический фильтр' })
  const trigger = field.getByRole('button', { name: 'Подставить поле', exact: true })
  const input = field.locator('textarea.inputarea')
  const fx = field.locator('[aria-pressed]')
  await expect(fx).toHaveAttribute('aria-pressed', 'false')
  await expect(combo).toHaveValue('Ответственный.ФИО')
  await expect(input).toBeHidden()

  async function replace(text: string) {
    await page.keyboard.press('Control+a')
    await page.keyboard.insertText(text)
    await expect(input).toHaveValue(text)
  }

  async function switchFx(active: boolean) {
    await fx.click()
    await expect(fx).toHaveAttribute('aria-pressed', String(active))
    const current = active ? input : combo
    await expect(current).toBeFocused()
    await expect(current).toHaveAttribute('id', (await field.locator('label').getAttribute('for'))!)
    await expect(active ? combo : input).toBeHidden()
  }

  return { field, combo, trigger, input, replace, switchFx }
}

test('substitutions and Monaco share one underline and float the caption for the active value', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { field, combo, input, switchFx, replace } = await openFilter(page)
  const entry = field.locator('[data-field-entry]')
  const caption = field.locator('label')
  const blur = () => page.locator('[data-field-type="wrappedExpression"] label').click()
  await expect(entry).toHaveCSS('box-shadow', 'none')
  await expect(caption).toHaveCSS('translate', 'none')
  await combo.hover()
  await expect(entry).toHaveCSS('box-shadow', /-1px/)
  await combo.focus()
  await expect(entry).toHaveCSS('box-shadow', /-2px/)
  await expect(combo.locator('xpath=ancestor::*[contains(@class,"control-frame")][1]')).toHaveCSS('outline-style', 'none')
  await switchFx(true)
  await expect(entry).toHaveCSS('box-shadow', /-2px/)
  await expect(input.locator('xpath=ancestor::*[contains(@class,"control-frame")][1]')).toHaveCSS('outline-style', 'none')
  await blur()
  await expect(caption).not.toHaveCSS('translate', 'none')
  await expect(entry).toHaveCSS('box-shadow', 'none')
  await input.focus()
  await replace('123')
  await blur()
  await expect(caption).toHaveCSS('translate', 'none')
  await field.getByRole('button', { name: 'Очистить' }).click()
  await blur()
  await expect(caption).not.toHaveCSS('translate', 'none')
})

test('the filter search button toggles the field list and typing selects one field by keyboard', async ({ page }) => {
  const { field, combo, trigger } = await openFilter(page)
  const frame = field.getByRole('group', { name: 'Динамический фильтр' })
  const group = (await frame.boundingBox())!
  const fx = field.locator('[aria-pressed]')
  await page.mouse.move(1, 1)
  await expect(field.locator('[data-field-controls]')).toHaveCount(0)
  await expect(trigger).toHaveCSS('opacity', '1')
  await expect(fx).toHaveCSS('opacity', '1')
  const list = page.getByRole('listbox')
  await trigger.click()
  await expect(list).toBeVisible()
  await expect.poll(async () => (await list.locator('..').boundingBox())!.width).toBeGreaterThanOrEqual(group.width)
  await expect(list.getByRole('option', { name: 'Стоимость' })).toBeVisible()
  await page.mouse.move(1, 1)
  await expect(fx).toHaveCSS('opacity', '1')
  await expect(page.getByRole('menu')).toHaveCount(0)
  // Base UI exposes the input and listbox to assistive technology while
  // open. The same pointer trigger remains visible beside the input.
  await field.locator('button[aria-haspopup="listbox"][aria-expanded="true"]').click()
  await expect(list).toBeHidden()
  await expect(combo).toHaveValue('Ответственный.ФИО')

  await field.locator('label').click()
  await expect(combo).toBeFocused()
  await combo.fill('скид')
  await expect(list.getByRole('option')).toHaveText(['Скидка'])
  await combo.press('Enter')
  await expect(list).toBeHidden()
  await expect(combo).toHaveValue('Скидка')
  await expect(field.locator('.tag-frame')).toHaveCount(0)
})

test('the two relation submenus stay open until the user picks a field', async ({ page }) => {
  const { combo, trigger, switchFx } = await openFilter(page)
  await trigger.click()
  const list = page.getByRole('listbox')
  await expect(list.getByRole('option', { name: 'Телефон' })).toHaveCount(0)
  await list.getByRole('option', { name: 'Ответственный' }).hover()
  await page.getByRole('menuitem', { name: 'Компания', exact: true }).hover()
  await expect(list).toBeVisible()
  await expect(page.getByRole('menu')).toHaveCount(2)
  await page.getByRole('menuitem', { name: 'Телефон' }).click()
  await expect(list).toBeHidden()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(combo).toHaveValue('Ответственный.Компания.Телефон')
  await switchFx(true)
  await switchFx(false)
  await expect(combo).toHaveValue('Ответственный.Компания.Телефон')
})

test('the keyboard can enter a relation, return to the list and search across relations', async ({ page }) => {
  const { combo, trigger } = await openFilter(page)
  await trigger.click()
  const owner = page.getByRole('option', { name: 'Ответственный' })
  for (let i = 0; i < 6; i++) await combo.press('ArrowDown')
  await expect(owner).toHaveAttribute('data-highlighted', '')
  await combo.press('ArrowRight')
  await expect(page.getByRole('menuitem', { name: 'ФИО' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(combo).toBeFocused()
  await expect(page.getByRole('listbox')).toBeVisible()
  await combo.fill('название компании')
  await expect(page.getByRole('option')).toHaveText(['Ответственный → Компания → Название компании'])
  await combo.press('Enter')
  await expect(combo).toHaveValue('Ответственный.Компания.Название компании')
})

test('the editor and its group resize together when the available width changes', async ({ page }) => {
  const { field, replace, switchFx } = await openFilter(page)
  await switchFx(true)
  await page.evaluate(() => document.fonts.ready)
  // With the clear action in the input, two eight-digit words fit at
  // regular width and only one fits after the group shrinks.
  await replace('12345678 '.repeat(16))
  const editor = field.locator('.monaco-editor')
  const toggle = field.locator('[aria-pressed]')
  const height = () => editor.evaluate(element => element.clientHeight)
  await expect.poll(height).toBeGreaterThan(60)
  const initial = await height()
  const width = () => editor.evaluate(element => element.clientWidth)
  const initialWidth = await width()
  await page.setViewportSize({ width: 280, height: 800 })
  await expect.poll(width).toBeLessThan(initialWidth)
  await expect.poll(height).toBeGreaterThan(initial)
  expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(await height())
  await page.setViewportSize({ width: 960, height: 800 })
  await expect.poll(width).toBe(initialWidth)
  await expect.poll(height).toBe(initial)
})

test('changing the substitution preserves the formula, its selection and undo and redo history', async ({ page }) => {
  const { combo, trigger, input, replace, switchFx } = await openFilter(page)
  await switchFx(true)
  await replace('formula')
  await page.keyboard.press('Shift+ArrowLeft')
  await switchFx(false)
  await expect(combo).toHaveValue('Ответственный.ФИО')
  await trigger.click()
  await page.getByRole('option', { name: 'Стоимость' }).click()
  await expect(combo).toHaveValue('Стоимость')

  await switchFx(true)
  await expect(input).toHaveValue('formula')
  await expect(input).toHaveJSProperty('selectionStart', 6)
  await expect(input).toHaveJSProperty('selectionEnd', 7)
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('')

  await switchFx(false)
  await expect(combo).toHaveValue('Стоимость')
  await switchFx(true)
  await page.keyboard.press('Control+y')
  await expect(input).toHaveValue('formula')
})

test('Fx restores the caret inside an open formula token', async ({ page }) => {
  const { input, replace, switchFx } = await openFilter(page)
  await switchFx(true)
  await replace('SUM(1,2) ')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect(input).toHaveJSProperty('selectionStart', 6)
  await switchFx(false)
  await switchFx(true)
  await expect(input).toHaveJSProperty('selectionStart', 6)
  await page.keyboard.insertText('3')
  await expect(input).toHaveValue('SUM(1,32) ')
})
