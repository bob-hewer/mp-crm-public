import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

async function square(page: Page) {
  const format = page.getByRole('combobox', { name: 'Формат обложки' })
  await expect(format).toContainText('3:4')
  await format.click()
  await page.getByRole('option', { name: /1:1/ }).click()
}

test('gallery covers default to portrait and keep their chosen format across image modes', async ({ page }) => {
  await page.goto('/e2e/components.html?records')
  await page.getByRole('tab', { name: 'Галерея' }).click()
  const covers = page.locator('[data-image-mode=cover]')
  const ratios = () => covers.evaluateAll(items => items.map(item => {
    const { width, height } = item.getBoundingClientRect()
    return Number((width / height).toFixed(3))
  }))
  await expect(covers).toHaveCount(12)
  await expect.poll(ratios).toEqual(Array(12).fill(0.75))
  await square(page)
  await expect.poll(ratios).toEqual(Array(12).fill(1))
  const mode = page.getByRole('combobox', { name: 'Вид изображения' })
  await mode.click()
  await page.getByRole('option', { name: 'Аватар' }).click()
  await expect(page.getByRole('combobox', { name: 'Формат обложки' })).toHaveCount(0)
  await mode.click()
  await page.getByRole('option', { name: 'Обложка' }).click()
  await expect.poll(ratios).toEqual(Array(12).fill(1))
})

test('photo actions slide inside both frames on hover and keyboard focus without moving the layout', async ({ page }) => {
  await page.goto('/e2e/components.html?fields')
  for (const mode of ['avatar', 'cover']) {
    const frame = page.locator('[data-image-mode=' + mode + '] [data-image-frame]')
    const choose = frame.getByRole('button', { name: 'Выбрать фото' })
    const panel = frame.locator('[data-image-actions]')
    const inside = () => panel.evaluate(node =>
      Math.abs(node.getBoundingClientRect().bottom - node.parentElement!.getBoundingClientRect().bottom) < 1)
    await frame.scrollIntoViewIfNeeded()
    await page.mouse.move(0, 0)
    await expect.poll(inside).toBe(false)
    const dimensions = await frame.boundingBox()
    await frame.hover()
    await expect.poll(inside).toBe(true)
    expect(await frame.boundingBox()).toEqual(dimensions)
    const picker = page.waitForEvent('filechooser')
    await choose.click()
    await (await picker).setFiles([])
    await page.mouse.click(0, 0)
    await expect.poll(inside).toBe(false)
    await choose.focus()
    await expect.poll(inside).toBe(true)
    await choose.blur()
  }
  await page.getByRole('switch', { name: 'Неактивные' }).click()
  await expect(page.locator('[data-image-actions]')).toHaveCount(0)
})

test.describe('photo actions on touch screens', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })

  test('choose is available without hovering', async ({ page }) => {
    await page.goto('/e2e/components.html?fields')
    for (const mode of ['avatar', 'cover']) {
      const frame = page.locator('[data-image-mode=' + mode + '] [data-image-frame]')
      const choose = frame.getByRole('button', { name: 'Выбрать фото' })
      await frame.scrollIntoViewIfNeeded()
      await expect(choose).toBeInViewport({ ratio: 0.9 })
      await expect(frame.locator('[data-image-actions]')).toHaveCSS('transition-duration', '0s')
      const picker = page.waitForEvent('filechooser')
      await choose.tap()
      await (await picker).setFiles([])
    }
  })
})

test('the cover crops the original file without stretching it or changing its avatar', async ({ page }) => {
  await page.goto('/e2e/components.html?fields')
  const cover = page.locator('[data-image-mode=cover]')
  const avatar = page.locator('[data-image-mode=avatar] img')
  const image = cover.locator('img')
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 600
    canvas.height = 300
    return canvas.toDataURL()
  })
  await cover.locator('input').setInputFiles({
    name: 'cover.png', mimeType: 'image/png', buffer: Buffer.from(data.split(',')[1], 'base64'),
  })
  await expect(image).toHaveCSS('object-fit', 'cover')
  await expect(image).toHaveCSS('width', '144px')
  await expect(image).toHaveCSS('height', '192px')
  const source = await image.getAttribute('src')
  await square(page)
  await expect(image).toHaveCSS('height', '144px')
  await expect(image).toHaveAttribute('src', source!)
  await expect(image).toHaveJSProperty('naturalWidth', 600)
  await expect(avatar).toHaveCSS('height', '96px')
  await expect(avatar).toHaveJSProperty('naturalWidth', 600)
})
