import { expect, test, type Locator } from '@playwright/test'
import { record } from './record'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated field fixture is only served by Vite.')

test('parent suggestions mix types alphabetically and filter by object before committing a pair', async ({ page }) => {
  const updates = await record(page)
  const field = page.locator('[data-field-type="parent"]')
  const type = field.getByRole('combobox', { name: 'Тип объекта' })
  const input = field.locator('input[role="combobox"]')
  const options = page.getByRole('option')
  await expect(type.getByText('Все', { exact: true }).filter({ visible: true })).toBeVisible()
  await input.click()
  await expect(options.first()).toHaveAccessibleName('Создать')
  await expect(options.filter({ hasText: /Алёна Журавлёва|Девять песен|Северный звук/ })).toHaveText([
    /Алёна Журавлёва/, /Девять песен/, /Северный звук/, /Северный звук/,
  ])
  const contact = options.filter({ hasText: 'Алёна Журавлёва' }).locator('.tag-frame')
  await expect(contact).toHaveText('Контакт')
  await expect(contact).toHaveClass(/\bh-control-2xs\b/)
  // Base UI exposes only the active combobox to assistive technology while
  // suggestions are open. Check the pointer shortcut to its adjacent selector.
  await field.locator('button[role="combobox"]').click()
  await page.getByRole('option', { name: 'Проект', exact: true }).click()
  await input.click()
  await expect(options.filter({ hasText: 'Северный звук' }).locator('.tag-frame')).toHaveText(['Проект'])
  await expect(options.filter({ hasText: 'Алёна Журавлёва' })).toHaveCount(0)
  await options.filter({ hasText: 'Девять песен' }).click()
  await expect(field.getByRole('link')).toHaveText('Девять песен')
  await expect(type).toBeDisabled()
  await expect(type.getByText('Проект', { exact: true }).filter({ visible: true })).toBeVisible()
  await expect(type.locator('svg')).toHaveCount(0)
  await expect(type).toHaveCSS('cursor', 'default')
  await field.getByRole('button', { name: 'Очистить' }).click()
  await input.press('Enter')
  await expect(type).toBeEnabled()
  await expect(type.getByText('Все', { exact: true }).filter({ visible: true })).toBeVisible()
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { relatedId: 'ce9100b6-47f4-4d37-b6ee-000000000002', relatedParentType: 'Project' } },
    { version: 5, values: { relatedId: null, relatedParentType: null } },
  ])
})

test('the type trigger fits one quarter of the group and short options use the full group width', async ({ page }) => {
  const updates = await record(page)
  const field = page.locator('[data-field-type="parent"]')
  const type = field.getByRole('combobox', { name: 'Тип объекта' })
  const group = (await field.getByRole('group', { name: 'Связано с' }).boundingBox())!
  const list = page.getByRole('listbox')
  expect(group.width).toBe(460)
  await expect(type).toHaveCSS('font-size', '16px')

  async function expectGroupWidth(popup: Locator) {
    await expect(popup).toBeVisible()
    await expect.poll(async () => {
      const box = (await popup.boundingBox())!
      return Math.max(Math.abs(box.x - group.x), Math.abs(box.width - group.width))
    }).toBeLessThan(1)
  }

  await type.click()
  await expectGroupWidth(list)
  const company = list.getByRole('option', { name: 'Компания', exact: true })
  const label = company.getByText('Компания', { exact: true })
  await expect(label).toBeVisible()
  expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await company.click()
  await expect(list).toBeHidden()
  const selected = type.getByText('Компания', { exact: true }).filter({ visible: true })
  await expect(selected).toBeVisible()
  expect(await selected.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  expect((await type.boundingBox())!.width).toBeLessThanOrEqual(group.width / 4)
  const viewport = page.viewportSize()!
  await page.setViewportSize({ width: 320, height: viewport.height })
  const narrow = (await field.getByRole('group', { name: 'Связано с' }).boundingBox())!
  expect(narrow.width).toBe(300)
  expect((await type.boundingBox())!.width).toBeLessThanOrEqual(narrow.width / 4)
  const arrow = (await type.locator('svg').boundingBox())!
  expect(arrow.x + arrow.width).toBeLessThanOrEqual(narrow.x + narrow.width / 4)
  await expect(type).not.toHaveAttribute('title')
  await type.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Компания')
  await type.click()
  await expect(page.getByRole('tooltip')).toBeHidden()
  await expect(label).toBeVisible()
  expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await company.click()
  await page.setViewportSize(viewport)

  await field.locator('input[role="combobox"]').click()
  // The combobox list is inside the padded popup. Select uses the popup itself as the list.
  await expectGroupWidth(list.locator('..'))
  await list.getByRole('option').filter({ hasText: 'Северный звук' }).click()
  await expect(field.getByRole('link')).toHaveText('Северный звук')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { relatedId: 'ce9100b6-47f4-4d37-b6ee-000000000001', relatedParentType: 'Company' } },
  ])
})

test('creation requires a concrete object and long suggestions can grow beyond the group', async ({ page }) => {
  const name = 'Аудиостудия экспериментальной музыки «Северный звук»'
  const updates = await record(page, { createdName: name })
  const field = page.locator('[data-field-type="parent"]')
  const group = field.getByRole('group', { name: 'Связано с' })
  const width = (await group.boundingBox())!.width
  const input = field.locator('input[role="combobox"]')
  await input.fill(name)
  await page.getByRole('option', { name: 'Создать' }).click()
  const dialog = page.getByRole('dialog')
  const submit = dialog.getByRole('button', { name: 'Создать' })
  await expect(submit).toBeDisabled()
  await dialog.getByRole('combobox', { name: 'Тип объекта' }).click()
  await expect(page.getByRole('option', { name: 'Все' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Компания' }).click()
  await submit.click()
  const link = field.getByRole('link')
  await expect(link).toHaveText(name)
  await link.hover()
  await expect(page.getByRole('tooltip')).toHaveText(name)
  await field.getByRole('button', { name: 'Очистить' }).click()
  const list = page.getByRole('listbox')
  const title = list.getByText(name, { exact: true })
  await expect(title).toBeVisible()
  expect((await list.boundingBox())!.width).toBeGreaterThan(width)
  expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await input.press('Escape')
  await expect(field.getByRole('link')).toHaveText(name)
  await expect(field.getByRole('combobox', { name: 'Тип объекта' })).toBeDisabled()
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { relatedId: expect.stringMatching(/^[\da-f-]{36}$/), relatedParentType: 'Company' } },
  ])
})

test('picker tabs distinguish same-ID records and commit a type change only on Apply', async ({ page }) => {
  const updates = await record(page)
  const field = page.locator('[data-field-type="parent"]')
  const search = field.getByRole('button', { name: 'Поиск' })
  const dialog = page.getByRole('dialog')
  const tab = (name: string) => dialog.getByRole('tab', { name, exact: true })
  const matches = dialog.getByRole('checkbox').filter({ hasText: 'Северный звук' })
  const company = matches.filter({ hasText: 'Компания' })
  const project = matches.filter({ hasText: 'Проект' })
  await field.locator('input[role="combobox"]').click()
  await page.getByRole('option').filter({ hasText: 'Северный звук' }).filter({ hasText: 'Компания' }).click()
  const link = field.getByRole('link')
  const type = field.getByRole('combobox', { name: 'Тип объекта' })
  await expect(type).toBeDisabled()
  await expect(type.getByText('Компания', { exact: true }).filter({ visible: true })).toBeVisible()
  await expect(link).toHaveAttribute('href', /\/Company\/[\da-f-]{36}$/)
  const relatedId = (await link.getAttribute('href'))!.split('/').pop()
  await search.click()
  await tab('Все').click()
  await expect(company).toBeChecked()
  await expect(project).not.toBeChecked()
  await expect(project.locator('.tag-frame')).toHaveClass(/\bh-control-xs\b/)
  await tab('Проект').click()
  await expect(matches).toHaveCount(1)
  await project.click()
  await tab('Все').click()
  await expect(project).toBeChecked()
  await expect(company).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(link).toHaveAttribute('href', '#/records/Company/' + relatedId)
  await search.click()
  await tab('Все').press('ArrowRight')
  await expect(tab('Компания')).toHaveAttribute('aria-selected', 'true')
  await expect(company).toBeChecked()
  await tab('Проект').click()
  await project.click()
  expect(updates).toHaveLength(1)
  await dialog.getByRole('button', { name: 'Применить' }).click()
  await expect(link).toHaveAttribute('href', '#/records/Project/' + relatedId)
  await expect(type.getByText('Проект', { exact: true }).filter({ visible: true })).toBeVisible()
  await expect(type).toBeDisabled()
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { relatedId, relatedParentType: 'Company' } },
    { version: 5, values: { relatedId, relatedParentType: 'Project' } },
  ])
})
