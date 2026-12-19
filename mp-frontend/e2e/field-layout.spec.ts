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
