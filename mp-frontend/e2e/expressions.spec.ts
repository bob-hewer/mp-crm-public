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

test('a selection across two badge labels covers the original source in either direction', async ({ page }) => {
  const { input, first, second } = await openWrapped(page)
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
  const input = field.locator('textarea.inputarea')
  await expect(input).toBeAttached()
  await field.locator('label').click()
  await expect(input).toBeFocused()

  async function replace(text: string) {
    await page.keyboard.press('Control+a')
    await page.keyboard.insertText(text)
    await expect(input).toHaveValue(text)
  }

  async function toggle() {
    await field.locator('[aria-pressed]').click()
    await expect(input).toHaveAttribute('id', (await field.locator('label').getAttribute('for'))!)
    await expect(input).toBeFocused()
  }

  return { field, input, replace, toggle }
}

test('the editor and its group resize together when the available width changes', async ({ page }) => {
  const { field, replace } = await openFilter(page)
  await page.evaluate(() => document.fonts.ready)
  await replace('1234567890 '.repeat(16))
  const editor = field.locator('.monaco-editor')
  const toggle = field.locator('[aria-pressed]')
  const height = () => editor.evaluate(element => element.clientHeight)
  await expect.poll(height).toBeGreaterThan(60)
  const initial = await height()
  await page.setViewportSize({ width: 280, height: 800 })
  await expect.poll(height).toBeGreaterThan(initial)
  expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(await height())
  await page.setViewportSize({ width: 960, height: 800 })
  await expect.poll(height).toBe(initial)
})

test('Fx restores each draft, its selection and its undo and redo history', async ({ page }) => {
  const { input, replace, toggle } = await openFilter(page)
  await replace('plain')
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await toggle()
  await replace('formula')
  await page.keyboard.press('Shift+ArrowLeft')
  await toggle()
  await expect(input).toHaveValue('plain')
  await expect(input).toHaveJSProperty('selectionStart', 1)
  await expect(input).toHaveJSProperty('selectionEnd', 1)
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('{owner.name}')

  await toggle()
  await expect(input).toHaveValue('formula')
  await expect(input).toHaveJSProperty('selectionStart', 6)
  await expect(input).toHaveJSProperty('selectionEnd', 7)
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('')

  await toggle()
  await page.keyboard.press('Control+y')
  await expect(input).toHaveValue('plain')
  await toggle()
  await page.keyboard.press('Control+y')
  await expect(input).toHaveValue('formula')
})

test('Fx isolates undo even if both drafts contain identical text', async ({ page }) => {
  const { input, replace, toggle } = await openFilter(page)
  await replace('first')
  await replace('equal')
  await toggle()
  await replace('second')
  await replace('equal')
  await toggle()
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('first')
  await toggle()
  await page.keyboard.press('Control+z')
  await expect(input).toHaveValue('second')
})

test('Fx saves the position inside an open token before returning focus to Monaco', async ({ page }) => {
  const { input, toggle } = await openFilter(page)
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect(input).toHaveJSProperty('selectionStart', 10)
  await toggle()
  await toggle()
  await expect(input).toHaveJSProperty('selectionStart', 10)
  await page.keyboard.insertText('X')
  await expect(input).toHaveValue('{owner.namXe}')
})
