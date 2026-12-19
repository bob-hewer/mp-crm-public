import { expect, test } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated field fixtures are only served by Vite.')

test('dragging a block updates the versioned document in a creation draft', async ({ page }) => {
  await page.goto('/e2e/relations.html?schema')
  const field = page.locator('[data-field-type=rich_text]')
  const editor = field.getByRole('textbox')
  await editor.fill('Первый')
  await editor.press('Enter')
  await page.keyboard.insertText('Второй')
  const paragraphs = editor.locator('p')
  await paragraphs.last().hover()
  await field.locator('[draggable=true]').dragTo(paragraphs.first(), { targetPosition: { x: 1, y: 1 } })
  await expect(paragraphs).toHaveText(['Второй', 'Первый'])
  await page.locator('[data-field-type=date] input').focus()
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  const document = await page.locator('output').evaluate(output => JSON.parse(output.textContent!).notes)
  expect(document.schemaVersion).toBe(1)
  expect(document.doc.content).toMatchObject([
    { type: 'paragraph', content: [{ text: 'Второй' }] },
    { type: 'paragraph', content: [{ text: 'Первый' }] },
  ])
})
