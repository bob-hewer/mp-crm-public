import { expect, test, type Page } from '@playwright/test'
import { record } from './record'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated field fixture is only served by Vite.')

test('an empty tiled caption animates on first focus and blur', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/e2e/relations.html?schema&linear')
  const field = page.locator('[data-field-type=multi_email]')
  const caption = field.locator('[data-field-caption] label')
  await expect(caption).not.toHaveCSS('translate', 'none')
  await caption.evaluate(label => {
    label.addEventListener('transitionrun', event => {
      if (event instanceof TransitionEvent && event.propertyName === 'translate') label.dataset.moves = (label.dataset.moves ?? '') + '+'
    })
  })
  const input = field.getByRole('textbox').first()
  await input.focus()
  await expect(caption).toHaveAttribute('data-moves', '+')
  await expect(caption).toHaveCSS('translate', 'none')
  await input.blur()
  await expect(caption).toHaveAttribute('data-moves', '++')
})

test('field captions float for tiled collections and stay beside focused linear values', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/e2e/relations.html?schema&linear')
  const collection = page.locator('[data-field-type=multi_email]')
  const caption = collection.locator('[data-field-caption] label')
  const editor = collection.locator('[data-field-entry]')
  const email = collection.getByRole('textbox').first()
  const date = page.locator('[data-field-type=date]')
  const dateCaption = date.locator('[data-field-caption] label')
  const dateEditor = date.locator('[data-field-entry]')
  await expect(email).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const empty = (await caption.boundingBox())!
  const height = (await collection.boundingBox())!.height
  await expect(editor).toHaveCSS('box-shadow', 'none')
  await email.hover()
  await expect(editor).toHaveCSS('box-shadow', /-1px/)
  await email.click()
  await expect(editor).toHaveCSS('box-shadow', /-2px/)
  await expect(email.locator('..')).toHaveCSS('outline-style', 'none')
  const raised = (await caption.boundingBox())!
  expect(raised.y).toBeLessThan(empty.y)
  expect((await collection.boundingBox())!.height).toBe(height)
  await email.fill('studio@example.org')
  await email.press('Enter')
  await expect(collection.getByRole('textbox')).toHaveCount(2)
  const linear = await dateCaption.boundingBox()
  await expect(dateEditor).toHaveCSS('box-shadow', 'none')
  await date.getByRole('textbox').focus()
  await expect(dateEditor).toHaveCSS('box-shadow', /inset/)
  await expect(date.locator('.control-frame:has(input)')).toHaveCSS('outline-style', 'none')
  await expect(date.locator('[data-mask-hint]')).toBeVisible()
  expect(await dateCaption.boundingBox()).toEqual(linear)
  expect(await caption.boundingBox()).toEqual(raised)
  await email.focus()
  await expect(date.locator('[data-mask-hint]')).toBeHidden()
  await expect(dateEditor).toHaveCSS('box-shadow', 'none')
})

test('Enter and blur each patch only a changed value, Escape restores the last save', async ({ page }) => {
  const updates = await record(page)
  const title = page.getByRole('textbox', { name: 'Название' })
  const field = page.locator('[data-field-type="short_text"]')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await title.fill('Весна')
  await expect(field).toHaveAttribute('data-field-mode', 'edit')
  await title.press('Enter')
  await expect(title).not.toBeFocused()
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect.poll(() => updates.length).toBe(1)
  await title.fill('Лето')
  await title.press('Escape')
  await expect(title).not.toBeFocused()
  await expect(title).toHaveValue('Весна')
  await title.press('Enter')
  await title.fill('Осень')
  await title.press('Tab')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { name: 'Весна' } },
    { version: 5, values: { name: 'Осень' } },
  ])
})

test('a delayed rejection keeps newer typing and a correction uses the last acknowledged version', async ({ page }) => {
  const updates = await record(page)
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/records/Album/*', async route => {
    await pause
    await route.fallback()
  }, { times: 1 })
  const title = page.getByRole('textbox', { name: 'Название' })
  const sent = page.waitForRequest(request => request.method() === 'PATCH')
  await title.fill('')
  await title.press('Enter')
  await sent
  await title.fill('Исправление')
  const rejection = page.waitForResponse(response => response.request().method() === 'PATCH')
  release()
  await (await rejection).finished()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.locator('[data-field-help=issue]')).toHaveCount(0)
  await expect(title).toHaveValue('Исправление')
  await title.press('Enter')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { name: '' } },
    { version: 4, values: { name: 'Исправление' } },
  ])
  await expect(page.getByRole('alert')).not.toBeVisible()
})

test('a failed PATCH keeps the draft for correction or explicit cancellation', async ({ page }) => {
  const updates = await record(page)
  const title = page.getByRole('textbox', { name: 'Название' })
  await title.fill('')
  await title.press('Enter')
  await expect(page.getByRole('alert')).toHaveClass('sr-only')
  await page.locator('[data-field-help=issue]').hover()
  await expect(page.getByRole('tooltip')).toHaveText((await page.getByRole('alert').innerText()).trim())
  await expect(title).toHaveValue('')
  await title.press('Escape')
  await expect(title).toHaveValue('Девять песен')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(updates).toEqual([{ version: 4, values: { name: '' } }])
})

test('a relation patches a single ID or null, never a search query or an interim clear', async ({ page }) => {
  const updates = await record(page)
  const field = page.locator('[data-field-type="relation"]').last()
  const clear = field.getByRole('button', { name: 'Очистить' })
  const search = field.locator('button[aria-haspopup="dialog"]')
  const input = field.getByRole('combobox')
  const link = field.getByRole('link')
  await clear.click()
  await input.fill('Мак')
  await input.press('Escape')
  await expect(link).toHaveText('Алёна Журавлёва')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await clear.click()
  await expect(input).toHaveValue('')
  await page.getByRole('option', { name: 'Алёна Журавлёва' }).click()
  await expect(link).toHaveText('Алёна Журавлёва')
  await clear.click()
  await search.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('checkbox', { name: 'Максим Котов' }).click()
  expect(updates).toEqual([])
  await dialog.getByRole('button', { name: 'Применить' }).click()
  await expect(link).toHaveText('Максим Котов')
  await expect.poll(() => updates.length).toBe(1)
  await clear.click()
  await input.press('Enter')
  await expect(input).not.toBeFocused()
  await expect.poll(() => updates.length).toBe(2)
  await input.fill('Соня')
  await input.press('ArrowDown')
  await input.press('Enter')
  await expect(link).toHaveText('Соня Левина')
  await expect.poll(() => updates).toEqual([
    { version: 4, values: { ownerId: 'ce9100b6-47f4-4d37-b6ee-000000000002' } },
    { version: 5, values: { ownerId: null } },
    { version: 6, values: { ownerId: 'ce9100b6-47f4-4d37-b6ee-000000000003' } },
  ])
})

test('a visible reference without card access keeps its label and avatar out of navigation', async ({ page }) => {
  const updates = await record(page, { restricted: true })
  const owner = page.locator('[data-field-type="relation"]').filter({ hasText: 'Ответственный' })
  const related = page.locator('[data-field-type="parent"]')
  const url = page.url()
  await expect(owner.locator('img')).toBeVisible()
  await expect(related.locator('img')).toHaveCount(0)
  for (const [field, name] of [[owner, 'Алёна Журавлёва'], [related, 'Северный звук']] as const) {
    await expect(field.locator('a, [role="link"], button, [role="combobox"]')).toHaveCount(0)
    await field.getByText(name, { exact: true }).click()
    await expect(field).toHaveAttribute('data-field-mode', 'view')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page).toHaveURL(url)
  }
  expect(updates).toEqual([])
})

const albumId = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const ownerAvatar = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0dd', width: 1, height: 1 }

async function saveRestrictedOwner(page: Page, avatar?: typeof ownerAvatar) {
  await record(page)
  const field = page.locator('[data-field-type="relation"]').filter({ hasText: 'Ответственный' })
  await page.route('**/api/web/records/**', async route => {
    expect(route.request().method()).toBe('PATCH')
    expect(new URL(route.request().url()).pathname).toBe('/api/web/records/Album/' + albumId)
    expect(route.request().postDataJSON().values).toEqual({ ownerId: 'ce9100b6-47f4-4d37-b6ee-000000000002' })
    await route.fulfill({ json: {
      id: albumId, version: 5, values: { ownerName: 'Новый ответственный' },
      relationAccess: { owner: { canOpen: false, avatar } },
    } })
  })
  await field.getByRole('button', { name: 'Поиск' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('checkbox', { name: 'Максим Котов' }).click()
  await dialog.getByRole('button', { name: 'Применить' }).click()
  await expect(field.getByText('Новый ответственный')).toBeVisible()
  await expect(field.locator('a, button')).toHaveCount(0)
  return field
}

test('saving a relation adopts the current card access even when the candidate was openable', async ({ page }) => {
  await saveRestrictedOwner(page)
})

const thumbnailResponse = {
  contentType: 'application/octet-stream',
  headers: { 'Content-Disposition': 'attachment; filename="avatar.png"' },
  body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
}

test('candidate avatars use the same thumbnail in the combobox, selected value and picker', async ({ page }) => {
  const avatar = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0de', width: 1, height: 1 }
  const downloads: string[] = []
  await page.route('**/api/web/records/User/query', async route => {
    const query = route.request()
    expect(query.method()).toBe('POST')
    expect(query.headers()['x-csrf-token']).toBe('fixture')
    expect(query.postDataJSON()).toEqual({
      source: { object: 'Album', id: albumId }, candidateField: 'owner', includeAvatar: true, includeCover: false,
    })
    await route.fulfill({ json: { items: [
      { id: 'ce9100b6-47f4-4d37-b6ee-000000000001', version: 1, values: { name: 'Анна Орлова' }, avatar },
      { id: 'ce9100b6-47f4-4d37-b6ee-000000000002', version: 1, values: { name: 'Максим Котов' } },
    ] } })
  })
  await page.route('**/api/web/attachments/*', async route => {
    const url = new URL(route.request().url())
    downloads.push(url.pathname + url.search)
    await route.fulfill(thumbnailResponse)
  })
  await page.goto('/e2e/relations.html?thumbnails')
  const field = page.locator('[data-field-type="relation"]')
  await field.getByRole('combobox').click()
  const option = page.getByRole('option', { name: 'Анна Орлова' })
  await expect(option.locator('img')).toHaveJSProperty('naturalWidth', 1)
  await expect(page.getByRole('option', { name: 'Максим Котов' }).locator('img')).toHaveCount(0)
  await option.click()
  await expect(field.getByRole('link')).toHaveText('Анна Орлова')
  const image = field.locator('img')
  await expect(image).toHaveJSProperty('naturalWidth', 1)
  const url = await image.getAttribute('src')
  await field.getByRole('button', { name: 'Поиск' }).click()
  const row = page.getByRole('checkbox', { name: 'Анна Орлова' })
  await expect(row.locator('img')).toHaveJSProperty('naturalWidth', 1)
  expect(new Set(downloads)).toEqual(new Set(['/api/web/attachments/' + avatar.id]))
  await page.keyboard.press('Escape')
  await field.getByRole('button', { name: 'Очистить' }).click()
  await expect(field.getByRole('link')).toHaveCount(0)
  await expect.poll(() => page.evaluate(async src => {
    try { await fetch(src!); return false } catch { return true }
  }, url)).toBe(true)
})

test('members sharing a PNG load it separately when only one card is readable', async ({ page }) => {
  const requests: string[] = []
  await page.route('**/api/web/records/**', async route => {
    const url = new URL(route.request().url())
    expect(route.request().method()).toBe('GET')
    expect(url.pathname + url.search).toBe('/api/web/records/Album/' + albumId + '/relations/people')
    await route.fulfill({ json: { id: albumId, version: 5, values: { people: [
      { id: 'ce9100b6-47f4-4d37-b6ee-000000000001', name: 'Анна Орлова', canOpen: true, avatar: ownerAvatar },
      { name: 'Максим Котов', canOpen: false, avatar: ownerAvatar },
    ] } } })
  })
  await page.route('**/api/web/attachments/*', async route => {
    const url = new URL(route.request().url())
    expect(url.pathname).toBe('/api/web/attachments/' + ownerAvatar.id)
    requests.push(url.search)
    await route.fulfill(url.search ? { status: 403 } : thumbnailResponse)
  })
  await page.goto('/e2e/relations.html?members')
  const field = page.locator('[data-field-type="relation_many"]')
  await expect(field.getByRole('link')).toHaveText('Анна Орлова')
  await expect(field.locator('img')).toHaveJSProperty('naturalWidth', 1)
  await expect.poll(() => requests.sort()).toEqual(['', '?sourceObject=Album&sourceId=' + albumId + '&sourceField=people'])
  await expect(field.getByText('МК', { exact: true })).toBeVisible()
  await field.getByText('Максим Котов').click()
  await expect(page).not.toHaveURL(/#/)
})

for (const status of [200, 403]) {
  test(`a saved restricted owner shows the thumbnail or initials without fetching the card (HTTP ${status})`, async ({ page }) => {
    const path = '**/api/web/attachments/*'
    await page.route(path, route => route.fulfill(status === 200 ? thumbnailResponse : { status, json: { error: 'forbidden' } }))
    const [response, field] = await Promise.all([page.waitForResponse(path), saveRestrictedOwner(page, ownerAvatar)])
    const url = new URL(response.url())
    expect(response.request().method()).toBe('GET')
    expect(url.pathname).toBe('/api/web/attachments/' + ownerAvatar.id)
    expect(Object.fromEntries(url.searchParams)).toEqual({ sourceObject: 'Album', sourceId: albumId, sourceField: 'owner' })
    await response.finished()
    const image = field.locator('img')
    if (status === 200) {
      await expect(image).toHaveAttribute('src', /^blob:/)
      await expect(image).toBeVisible()
      await expect(image).toHaveJSProperty('naturalWidth', 1)
    } else {
      await expect(image).toHaveCount(0)
      await expect(field.getByText('НО', { exact: true })).toBeVisible()
    }
    await expect(field.getByRole('link')).toHaveCount(0)
  })
}

test('a compound field keeps one edit across controls and a portalled choice list', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const field = page.locator('[data-field-type="currency"]')
  const amount = field.getByRole('textbox')
  const unit = field.getByRole('combobox')
  const arrow = unit.locator('svg').locator('..')
  await expect(arrow).toHaveClass(/\btext-neutral-ink\b/)
  await expect(arrow).toHaveCSS('opacity', '0')
  await amount.hover()
  await expect(arrow).toHaveCSS('opacity', '1')
  await amount.fill('355')
  await page.mouse.move(1, 1)
  await expect(arrow).toHaveCSS('opacity', '1')
  await unit.click()
  await page.getByRole('option', { name: /евро · EUR · €/i }).hover()
  await expect(arrow).toHaveCSS('opacity', '1')
  await page.getByRole('option', { name: /евро · EUR · €/i }).click()
  await expect(unit).toHaveText('€', { useInnerText: true })
  await expect(unit).toBeFocused()
  await unit.press('Escape')
  await expect(amount).toHaveValue('1200.00')
  await expect(unit).toHaveText('₽', { useInnerText: true })
  await amount.fill('555')
  await unit.click()
  await expect(page.getByRole('option', { name: /рубль · RUB · ₽/i })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect(unit).not.toBeFocused()
  await expect(amount).toHaveValue('1200.00')
})

test('a pressed field action stays visible and ghost in view and edit modes', async ({ page }) => {
  await page.goto('/e2e/relations.html?actions')
  const field = page.locator('[data-field-type="short_text"]')
  const input = field.getByRole('textbox')
  const toggle = field.getByRole('button', { name: 'Закрепить' })

  await expect(toggle).toHaveCSS('opacity', '0')
  await input.hover()
  await expect(toggle).toHaveCSS('opacity', '1')
  await expect(toggle).toHaveCSS('--opacity-action-normal-fill', '0%')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect(toggle).toHaveCSS('--opacity-action-normal-fill', '0%')
  await page.mouse.click(1, 1)
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect(toggle).toHaveCSS('opacity', '1')
  await expect(toggle).toHaveCSS('--opacity-action-normal-fill', '0%')
  await toggle.click()
  await page.mouse.move(1, 1)
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect(toggle).toHaveCSS('opacity', '1')
  await page.mouse.click(1, 1)
  await expect(toggle).toHaveCSS('opacity', '0')
})

test('a collection reveals only the hovered row action in view mode', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const aliases = page.locator('[data-field-type="string_array"]')
  const first = aliases.getByRole('textbox').first()
  const second = aliases.getByRole('textbox').nth(1)
  const add = aliases.getByRole('button', { name: 'Добавить' })
  const remove = aliases.getByRole('button', { name: /Удалить/ })

  await expect(add).toHaveCSS('opacity', '0')
  await expect(aliases.locator('[data-field-parts=vertical]')).toHaveCSS('row-gap', '4px')
  await expect(aliases.locator('[data-control-group]')).toHaveCount(0)
  await first.hover()
  await expect(first).not.toHaveAttribute('placeholder')
  await expect(second).toHaveAttribute('placeholder', 'Добавить строку')
  await expect(add).toHaveCSS('opacity', '0')
  await expect(remove).toHaveCSS('opacity', '1')
  await remove.hover()
  await expect(remove).toHaveCSS('opacity', '1')
  const before = await second.boundingBox()
  await second.hover()
  await expect(add).toHaveCSS('opacity', '1')
  await expect(remove).toHaveCSS('opacity', '0')
  await expect(add).toHaveCSS('--opacity-action-normal-fill', '0%')
  expect(await second.boundingBox()).toEqual(before)
  await second.fill('123')
  await expect(add).toHaveCSS('--opacity-action-normal-fill', '0%')
  await expect(remove).toHaveCSS('--opacity-action-normal-fill', '0%')
  await page.mouse.move(1, 1)
  await expect(add).toHaveCSS('opacity', '1')
  await expect(remove).toHaveCSS('opacity', '1')
  await second.press('Enter')
  await expect(aliases).toHaveAttribute('data-field-mode', 'edit')
  await expect(second).toHaveValue('123')
  await expect(second).not.toHaveAttribute('placeholder')
  await expect(aliases.getByRole('textbox').last()).toHaveAttribute('placeholder', 'Добавить строку')
  const input = aliases.getByRole('textbox').nth(2)
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('')
  await expect(remove).toHaveCount(2)
  for (const action of await remove.all()) {
    await expect(action).toHaveCSS('opacity', '1')
    await expect(action).toHaveCSS('--opacity-action-normal-fill', '0%')
  }
  await input.fill('456')
  await input.press('Escape')
  await expect(input).toHaveValue('')
  await expect(input).not.toBeFocused()
  await expect(second).toHaveValue('123')
  await expect(aliases).toHaveAttribute('data-field-mode', 'view')
  await expect(add).toHaveCSS('opacity', '0')
})

test('a multiple choice keeps tag actions visible and reveals its arrow on hover and focus', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const field = page.locator('[data-field-type="multi_enum"]')
  const input = field.getByRole('combobox')
  const arrow = field.getByRole('button', { name: 'Жанры' })
  const remove = field.getByRole('button', { name: 'Удалить Рок' })
  await expect(field.getByText('Рок')).toHaveCSS('opacity', '1')
  await expect(arrow).toHaveCSS('--opacity-action-normal-fill', '0%')
  await expect(field.locator('[data-field-parts=horizontal]')).toHaveCSS('column-gap', '4px')
  await expect(arrow).toHaveCSS('opacity', '0')
  await expect(remove).toHaveCSS('opacity', '1')
  await input.hover()
  await expect(arrow).toHaveCSS('opacity', '1')
  await expect(remove).toHaveCSS('opacity', '1')
  await input.focus()
  await page.mouse.move(1, 1)
  await expect(arrow).toHaveCSS('opacity', '1')
  await input.press('Escape')
  await expect(arrow).toHaveCSS('opacity', '0')
})

for (const type of ['multi_enum', 'relation_many']) {
  test(`${type} reserves a query-only line during editing and drops it on save or cancel`, async ({ page }) => {
    await page.goto('/e2e/relations.html')
    const field = page.locator(`[data-field-type="${type}"]`)
    const input = field.getByRole('combobox')
    const frame = field.locator('.control-frame').first()
    await expect(input).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    const selected = await field.locator('.tag-frame').allTextContents()
    // Fit the actual font and avatar widths, leaving less than one character for the query.
    await field.evaluate(tile => {
      const row = tile.querySelector('[role="toolbar"]')!
      const tags = [...row.querySelectorAll('.tag-frame')]
      const width = tags.reduce((sum, tag) => sum + tag.getBoundingClientRect().width, 0)
      const gaps = (tags.length - 1) * parseFloat(getComputedStyle(row).columnGap)
      tile.style.width = tile.getBoundingClientRect().width - row.getBoundingClientRect().width + width + gaps + 2 + 'px'
    })
    await field.hover()
    await expect(frame).toHaveCSS('height', '32px')
    for (const exit of ['cancel', 'save']) {
      await input.focus()
      await expect(frame).toHaveCSS('height', '60px')
      if (exit === 'cancel') await input.press('Escape')
      else await page.mouse.click(1, 1)
      await expect(field).toHaveAttribute('data-field-mode', 'view')
      await expect(field.locator('.tag-frame')).toHaveText(selected)
      await expect(frame).toHaveCSS('height', '32px')
    }
    await page.mouse.move(1, 1)
    await expect(field.locator('.tag-frame button').first()).toHaveCSS('opacity', '1')
  })
}

test('a multiple combobox keeps its single-line insets when the selected tags wrap', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const field = page.locator('[data-field-type="relation_many"]')
  const input = field.getByRole('combobox')
  await expect(input).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const measure = () => field.locator('.control-frame').first().evaluate(frame => {
    const box = frame.getBoundingClientRect()
    const tags = [...frame.querySelectorAll('.tag-frame')].map(tag => tag.getBoundingClientRect())
    const query = frame.querySelector('input')!.getBoundingClientRect()
    const bottom = Math.max(tags.at(-1)!.bottom, query.bottom)
    return { top: tags[0].top - box.top, bottom: box.bottom - bottom, height: box.height,
      rows: tags.map(tag => tag.top - box.top) }
  })
  const single = await measure()
  expect(single).toEqual({ top: 4, bottom: 4, height: 32, rows: [4] })
  for (const [name, height, rows] of [['Максим', 60, [4, 32]], ['Соня', 88, [4, 32, 60]]] as const) {
    await input.fill(name)
    await expect(input).toHaveAttribute('aria-activedescendant', /.+/)
    await input.press('Enter')
    await expect(field.locator('.tag-frame').filter({ hasText: name })).toBeVisible()
    expect(await measure()).toEqual({ ...single, height, rows })
  }
  // The reorder actions occupy space beside the tags. Fit two chips on the first line.
  await field.evaluate(tile => { tile.style.width = tile.getBoundingClientRect().width + 128 + 'px' })
  expect(await measure()).toEqual({ ...single, height: 60, rows: [4, 4, 32] })
  await field.hover()
  await field.getByRole('button', { name: 'Удалить Соня Левина' }).click()
  // Removing the first chip focuses the query and opens suggestions again.
  await field.locator('button[aria-label="Удалить Максим Котов"]').click()
  await page.mouse.click(1, 1)
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect(field.locator('.tag-frame')).toHaveText('Алёна Журавлёва')
  expect(await measure()).toEqual(single)
})

test.describe('fields on touchscreens', () => {
  test.use({ hasTouch: true })

  test('actions work without a hover gesture', async ({ page }) => {
    await page.goto('/e2e/relations.html')
    const aliases = page.locator('[data-field-type="string_array"]')
    const add = aliases.getByRole('button', { name: 'Добавить' })
    await expect(add).toHaveCSS('opacity', '1')
    await aliases.getByRole('textbox').last().fill('123')
    await add.tap()
    await expect(aliases.getByRole('textbox')).toHaveCount(3)
    await expect(aliases.getByRole('textbox').nth(1)).toHaveValue('123')
    await expect(aliases.getByRole('textbox').last()).toHaveValue('')
  })
})

test('Escape restores deleted rows, Shift+Enter inserts a newline, Enter accepts a highlighted choice', async ({ page }) => {
  await page.goto('/e2e/relations.html')
  const aliases = page.locator('[data-field-type="string_array"]')
  const second = aliases.getByRole('textbox').nth(1)
  await second.fill('123')
  await second.press('Enter')
  await aliases.getByRole('button', { name: 'Удалить Другие названия 2' }).click()
  await expect(aliases.getByRole('textbox')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(aliases.getByRole('textbox')).toHaveCount(3)
  await expect(second).toHaveValue('123')
  const description = page.getByRole('textbox', { name: 'Описание' })
  await description.fill('Строка')
  await description.press('End')
  await description.press('Shift+Enter')
  await description.press('Enter')
  await expect(description).toHaveValue('Строка\n')
  await expect(description).not.toBeFocused()
  const genres = page.locator('[data-field-type="multi_enum"]')
  const input = genres.getByRole('combobox')
  await input.fill('Дж')
  await expect(page.getByRole('option', { name: 'Добавить вариант · Дж', exact: true })).toHaveAttribute('data-highlighted', '')
  await input.press('ArrowDown')
  await expect(page.getByRole('option', { name: 'Джаз', exact: true })).toHaveAttribute('data-highlighted', '')
  await expect(input).toHaveAttribute('aria-activedescendant', /.+/)
  await input.press('Enter')
  await expect(genres.getByText('Джаз', { exact: true })).toBeVisible()
  await expect(genres.getByText('Дж', { exact: true })).toHaveCount(0)
  await expect(input).not.toBeFocused()
  await expect(genres).toHaveAttribute('data-field-mode', 'view')
})

test('schema-backed draft relations use the private revision, remote search and complete target IDs', async ({ page }) => {
  const calls: { candidateField: string; search?: string }[] = []
  const id = 'ce9100b6-47f4-4d37-b6ee-000000000001'
  await page.route('**/api/web/records/User/query', async route => {
    const query = route.request().postDataJSON()
    expect(query.source).toEqual({ object: 'Album', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', draftRevision: 7 })
    calls.push(query)
    await route.fulfill({ json: { items: query.search === 'Мар' || query.candidateField === 'people'
      ? [{ id, version: 1, values: { fullName: 'Марина' } }] : [] } })
  })
  await page.goto('/e2e/relations.html?schema')
  const single = page.locator('[data-field-type=relation]')
  await single.getByRole('combobox').fill('Мар', { timeout: 5000 })
  await page.getByRole('option', { name: 'Марина' }).click()
  expect(calls.at(-1)).toMatchObject({ candidateField: 'owner', search: 'Мар' })
  await expect(page.locator('output')).toContainText('"ownerId":"' + id + '"')
  await expect(single.getByRole('link')).toHaveAttribute('href', '/crm/User/record/' + id)
  const many = page.locator('[data-field-type=relation_many]')
  await many.getByRole('button', { name: 'Поиск' }).click()
  await page.getByRole('checkbox', { name: 'Марина' }).click()
  await page.getByRole('button', { name: 'Применить' }).click()
  await expect(page.locator('output')).toContainText('"people":[{"id":"' + id + '"}]')
})

test('a schema-backed linear contact keeps its three controls on one line and collections stay tiled', async ({ page }) => {
  await page.goto('/e2e/relations.html?schema&linear')
  const field = page.locator('[data-field-type=contact]')
  const controls = field.locator('[data-field-controls]')
  const address = field.locator('input[inputmode=email]')
  const note = field.getByRole('textbox', { name: 'Метка контакта' })
  const kind = field.getByRole('combobox', { name: 'Способ связи' })
  await expect(field).toHaveAttribute('data-field-layout', 'linear')
  for (const type of ['multi_contact', 'multi_email']) {
    await expect(page.locator(`[data-field-type=${type}]`)).toHaveAttribute('data-field-layout', 'tile')
  }
  await page.evaluate(() => document.fonts.ready)
  async function singleRowWidth() {
    const centres = await Promise.all([address, note, kind].map(item => item.evaluate(element => {
      const { top, height } = element.getBoundingClientRect()
      return top + height / 2
    })))
    expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(1)
    return controls.evaluate(element => element.getBoundingClientRect().width)
  }
  const emptyWidth = await singleRowWidth()
  await address.fill('Studio@EXAMPLE.ORG')
  await note.fill('Office')
  expect(await singleRowWidth()).toBeGreaterThan(emptyWidth)
  await note.press('Enter')
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect(address).toHaveValue('Studio@example.org')
  expect(await singleRowWidth()).toBeGreaterThan(emptyWidth)
  expect(JSON.parse(await page.locator('output').innerText())).toMatchObject({
    officeKind: 'email', officeValue: 'Studio@example.org', officeLabel: 'Office',
  })
})

test('schema-backed collections keep the last pending row and normalize it before a form submit', async ({ page }) => {
  await page.goto('/e2e/relations.html?schema')
  const output = page.locator('output')
  const emails = page.locator('[data-field-type=multi_email] input')
  await emails.first().fill('Test@EXAMPLE.ORG', { timeout: 5000 })
  await expect(output).toContainText('"emails":["Test@example.org"]')
  await emails.first().press('Enter')
  await emails.last().fill('second@example.org')
  await expect(output).toContainText('"emails":["Test@example.org","second@example.org"]')
  await emails.last().press('Escape')
  await expect(output).toContainText('"emails":["Test@example.org"]')
  const contacts = page.locator('[data-field-type=multi_contact]')
  await contacts.getByRole('textbox').first().fill('Music@TEST.ORG')
  await contacts.getByRole('textbox').last().fill('Work')
  await expect(output).toContainText('"contacts":[{"kind":"email","value":"Music@test.org","label":"Work"}]')
})

test('a schema-backed draft submits a versioned rich document and a zone-free calendar date', async ({ page }) => {
  await page.goto('/e2e/relations.html?schema')
  const editor = page.locator('[data-field-type=rich_text]').getByRole('textbox')
  await editor.fill('Концерт', { timeout: 5000 })
  const output = page.locator('output')
  await expect(output).toContainText('"notes":{"schemaVersion":1,"doc":{"type":"doc"')
  await expect(output).toContainText('"text":"Концерт"')
  const date = page.locator('[data-field-type=date] input')
  const mask = page.locator('[data-field-type=date] [data-mask-hint]')
  await expect(mask).toBeHidden()
  await date.focus()
  await expect(mask).toBeVisible()
  await expect(mask).toHaveText('ДД.ММ.ГГГГ')
  await expect(date).toHaveValue('')
  await date.pressSequentially('3112')
  await expect(date).toHaveValue('31.12')
  await expect(mask).toHaveText('31.12.ГГГГ')
  await date.pressSequentially('2026')
  await expect(mask).toBeHidden()
  await expect(date).toHaveValue('31.12.2026')
  await expect(output).toContainText('"due":"2026-12-31"')
})
