import { expect, test } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated field fixtures are only served by Vite.')

function surface(element: Element) {
  const styles = getComputedStyle(element)
  return [styles.backgroundColor, styles.color, styles.boxShadow]
}

test('restricted relation links and tags keep their styling on hover', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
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

for (const scheme of ['light', 'dark']) {
  test('Tab and Shift+Tab outline the active segment and Monaco without shifting in ' + scheme, async ({ page }) => {
    for (const enhanced of [false, true]) {
      await page.goto('/e2e/focus.html?' + scheme + (enhanced ? '&enhanced' : ''))
      const controls = [page.getByRole('button', { name: 'Button' }), page.getByLabel('Text'),
        page.getByRole('combobox', { name: 'Select' }), page.getByRole('combobox', { name: 'Combo' }), page.getByLabel('Code')]
      await expect(controls[4]).toBeAttached()
      await page.evaluate(() => document.fonts.ready)
      const frames = controls.map(control => control.locator('xpath=ancestor-or-self::*[contains(@class,"control-frame")][1]'))
      const bounds = () => Promise.all(frames.map(frame => frame.boundingBox()))
      const before = await bounds()
      for (const [step, index] of [0, 1, 2, 3, 4, 3, 2, 1, 0].entries()) {
        await page.keyboard.press(step > 4 ? 'Shift+Tab' : 'Tab')
        await expect(controls[index]).toBeFocused()
        const frame = frames[index]
        await expect(frame).toHaveCSS('outline-style', 'solid')
        await expect(frame).toHaveCSS('outline-width', enhanced ? '3px' : '1px')
        await expect(frame).toHaveCSS('outline-offset', enhanced ? '-4px' : '-2px')
        await expect(page.locator('[data-control-group]').first()).toHaveCSS('outline-style', 'none')
        expect(await bounds()).toEqual(before)
      }
    }
  })
}
