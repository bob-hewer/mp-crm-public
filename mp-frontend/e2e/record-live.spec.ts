import { routeLive, unavailableSnapshots, type LiveStream } from './live-route'
import { expect, test, type Page } from '@playwright/test'
import type { LiveQuery } from '../src/record-live'
import labels from '../resources/i18n/ru/fields.json' with { type: 'json' }
import feedback from '../resources/i18n/ru/feedback.json' with { type: 'json' }

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'This fixture needs the isolated Vite entry.')

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const target = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const path = '/api/web/records/Album/' + id

function projection(version: number, name: string, ownerName = 'Анна', phone = '101') {
  return {
    id, version, values: { name, priceValue: '50', priceCurrency: 'RUB', ownerId: target, ownerName, people: [] },
    relationAccess: { owner: { canOpen: true } }, relatedValues: { 'owner.phone': phone },
  }
}

async function setup(page: Page) {
  let socket!: LiveStream
  const queries: LiveQuery[] = []
  const reads: string[] = []
  page.on('request', request => {
    if (request.url().includes('/api/web/records/') && request.method() !== 'PATCH') reads.push(request.url())
  })
  await routeLive(page, ws => {
    let first = true
    socket = ws
    ws.onMessage(data => {
      const message = JSON.parse(String(data))
      if (!first) expect(Object.keys(message)).toEqual(['query'])
      else expect(message).toMatchObject({ object: 'Album', csrfToken: 'fixture' })
      first = false
      queries.push(message.query)
    })
  })
  let cursor = 0
  function frame(payload: object, selection = 1) {
    socket.send(JSON.stringify({ type: cursor ? 'update' : 'ready', cursor: ++cursor, selection,
      page: { nextCursor: '', ...payload } }))
  }
  async function card() {
    await page.goto('/e2e/relations.html?live')
    await expect.poll(() => queries.length).toBe(1)
    frame({ items: [projection(4, 'Весна')], order: [id] })
    const title = page.locator('[data-field-type=short_text] input')
    await expect(title).toHaveValue('Весна')
    return title
  }
  const disconnect = async () => {
    await unavailableSnapshots(page, 'Album', 'fixture')
    cursor = 0
    return socket.close()
  }
  return { queries, frame, reads, card, disconnect, revoke: () => socket.send(JSON.stringify({ type: 'revoked' })) }
}

test('live values keep newer input while the previous save and server changes cross', async ({ page }) => {
  const { card, frame, reads, queries, revoke } = await setup(page)
  const patches: unknown[] = []
  let resume!: () => void
  const delay = new Promise<void>(resolve => { resume = resolve })
  await page.route('**' + path, async route => {
    const request = route.request()
    expect(request.headers()['idempotency-key']).toBeTruthy()
    patches.push(request.postDataJSON())
    if (patches.length === 1) await delay
    await route.fulfill({ json: projection(patches.length + 4, 'Лето') })
  })
  const title = await card()
  await title.fill('Лето')
  await title.press('Enter')
  await expect.poll(() => patches.length).toBe(1)
  await title.fill('Осень')
  frame({ items: [projection(5, 'Лето', 'Лена', '102')] })
  await expect(page.getByRole('link')).toHaveText('Лена')
  await expect(page.locator('output')).toHaveText('102')
  await expect(title).toHaveValue('Осень')
  await expect(title).toBeFocused()
  const ack = page.waitForResponse('**' + path)
  resume()
  await ack
  await title.press('Escape')
  await expect(title).toHaveValue('Лето')
  const price = page.locator('[data-field-type=currency] input').first()
  await price.fill('85')
  await price.press('Enter')
  await expect.poll(() => patches).toEqual([
    { version: 4, values: { name: 'Лето' } },
    { version: 5, values: { priceValue: '85', priceCurrency: 'RUB' } },
  ])
  const changed = projection(6, 'Лето', 'Лена', '103')
  changed.values.priceValue = '85'
  frame({ items: [changed] })
  await expect(page.locator('output')).toHaveText('103')
  await expect(price).toHaveValue('85')
  expect(queries).toHaveLength(1)
  expect(reads).toEqual([])
  revoke()
  await expect(title).toHaveCount(0)
  await expect(page.getByRole('link')).toHaveCount(0)
})

test('a late rejection never rebases a second draft onto somebody else’s edit', async ({ page }) => {
  const { card, frame } = await setup(page)
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const patches: unknown[] = []
  await page.route('**' + path, async route => {
    patches.push(route.request().postDataJSON())
    await wait
    await route.fulfill({ status: 400, json: { error: 'validation_failed', issues: [{ code: 'required', field: 'name' }] } })
  })
  const title = await card()
  await title.fill('Первое')
  await title.press('Enter')
  await expect.poll(() => patches.length).toBe(1)
  await title.fill('Второе')
  frame({ items: [projection(5, 'Чужое', 'Вера')] })
  await expect(page.getByRole('link')).toHaveText('Вера')
  const rejection = page.waitForResponse('**' + path)
  release()
  await (await rejection).finished()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  await expect(page.getByRole('alert')).toHaveCount(0)
  await title.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Чужое')
  await expect(dialog).toContainText('Второе')
  await dialog.getByRole('button', { name: 'Отмена' }).click()
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(title).toHaveValue('Второе')
  await title.press('Escape')
  await expect(title).toHaveValue('Чужое')
  expect(patches).toEqual([{ version: 4, values: { name: 'Первое' } }])
})

test('the submitted field shows a localized server diagnostic until the next edit', async ({ page }) => {
  const { card } = await setup(page)
  await page.route('**' + path, route => route.fulfill({ status: 400,
    json: { error: 'validation_failed', action: 'update', issues: [
      { code: 'required', field: 'name', object: 'Album', id },
      { code: 'invalid_when', field: 'price', object: 'Album', id, params: { message: 'Укажите цену.' },
        causedBy: [{ object: 'Album', id, field: 'name', action: 'update' }] },
    ] } }))
  const title = await card()
  await title.fill('')
  await title.press('Enter')
  await expect(page.getByRole('alert')).toHaveText(feedback.required + ' ' + feedback.relatedCheck + ' · Укажите цену.')
  await title.fill('Зима')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a queued field waits for a new live snapshot before choosing the write version', async ({ page }) => {
  const { card, frame, queries, disconnect } = await setup(page)
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const patches: unknown[] = []
  await page.route('**' + path, async route => {
    patches.push(route.request().postDataJSON())
    await wait
    await route.fulfill({ json: projection(patches.length === 1 ? 5 : 7, 'Лето') })
  })
  const title = await card()
  await title.fill('Лето')
  await title.press('Enter')
  await expect.poll(() => patches.length).toBe(1)
  const price = page.locator('[data-field-type=currency] input').first()
  await price.fill('85')
  await price.press('Enter')
  await disconnect()
  await expect.poll(() => queries.length).toBe(2)
  const response = page.waitForResponse('**' + path)
  release()
  await (await response).finished()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  expect(patches).toHaveLength(1)
  frame({ items: [projection(6, 'Лето', 'Вера')], order: [id] })
  await expect.poll(() => patches).toEqual([
    { version: 4, values: { name: 'Лето' } },
    { version: 6, values: { priceValue: '85', priceCurrency: 'RUB' } },
  ])
})

test('reconnection keeps the draft, a conflicting external change is never overwritten', async ({ page }) => {
  const { card, frame, queries, disconnect } = await setup(page)
  const writes: string[] = []
  page.on('request', request => { if (request.method() === 'PATCH') writes.push(request.url()) })
  const title = await card()
  await title.fill('Мой ввод')
  await disconnect()
  await expect.poll(() => queries.length).toBe(2)
  await expect(title).toHaveValue('Мой ввод')
  frame({ items: [projection(5, 'Другая запись', 'Вера')], order: [id] })
  await expect(page.getByRole('link')).toHaveText('Вера')
  await expect(title).toHaveValue('Мой ввод')
  await title.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Другая запись')
  await expect(dialog).toContainText('Мой ввод')
  await dialog.getByRole('button', { name: 'Оставить текущее' }).click()
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(title).toHaveValue('Другая запись')
  expect(writes).toEqual([])
})

test('an HTTP acknowledgement followed by older and equal WS projections never flashes the old text', async ({ page }) => {
  const { card, frame } = await setup(page)
  const title = await card()
  await page.route('**' + path, route => route.fulfill({ json: projection(5, 'Лето') }))
  await title.fill('Лето')
  const ack = page.waitForResponse('**' + path)
  await title.press('Enter')
  await ack
  await page.evaluate(() => new Promise(requestAnimationFrame))
  frame({ items: [projection(4, 'Весна', 'Яна')] })
  await expect(page.getByRole('link')).toHaveText('Яна')
  await expect(title).toHaveValue('Лето')
  frame({ items: [projection(5, 'Лето', 'Лена')] })
  await expect(page.getByRole('link')).toHaveText('Лена')
  await expect(title).toHaveValue('Лето')
})

test('the latest relation name and access win over an equal-version HTTP response', async ({ page }) => {
  const { frame, card, reads } = await setup(page)
  let resume!: () => void
  const delay = new Promise<void>(resolve => { resume = resolve })
  const owner = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const updated = projection(5, 'Весна', 'Максим Котов', '202')
  updated.values.ownerId = owner
  await page.route('**' + path, async route => {
    expect(route.request().postDataJSON()).toEqual({ version: 4, values: { ownerId: owner } })
    await delay
    await route.fulfill({ json: updated })
  })
  await card()
  const field = page.locator('[data-field-type=relation]').last()
  await field.getByRole('button', { name: 'Поиск' }).click()
  await page.getByRole('checkbox', { name: 'Максим Котов' }).click()
  const ack = page.waitForResponse('**' + path)
  await page.getByRole('button', { name: 'Применить' }).click()
  await expect(field.getByRole('link')).toHaveText('Максим Котов')
  await expect(page.locator('output')).toBeEmpty()
  frame({ items: [{ ...updated, values: { ...updated.values, ownerName: 'Котов М.' } }] })
  await expect(page.locator('output')).toHaveText('202')
  await expect(field.getByRole('link')).toHaveText('Котов М.')
  resume()
  await ack
  await expect(field.getByRole('link')).toHaveText('Котов М.')
  await expect(field.getByRole('link')).toHaveAttribute('href', '#/records/User/' + owner)
  frame({ items: [{ id, version: 5, values: { name: 'Весна', ownerName: 'Котов М.' },
    relationAccess: { owner: { canOpen: false } } }] })
  await expect(field.getByRole('link')).toHaveCount(0)
  await expect(field.getByText('Котов М.', { exact: true })).toBeVisible()
  await expect(page.locator('output')).toBeEmpty()
  expect(reads).toEqual([])
})

test('changing only a polymorphic target type hides the previous qualified path', async ({ page }) => {
  const { frame, card } = await setup(page)
  const owner = projection(4, 'Весна')
  function related(type: string, version: number) {
    return { ...owner, version,
      values: { ...owner.values, relatedId: target, relatedParentType: type, relatedName: 'Северный звук' },
      relatedValues: { ...owner.relatedValues, ['related:' + type + '.name']: type },
      relationAccess: { ...owner.relationAccess, related: { canOpen: true } } }
  }
  await card()
  frame({ items: [related('Company', 4)] })
  const field = page.locator('[data-field-type=parent]')
  const detail = page.locator('[data-related]')
  await expect(detail).toHaveText('Company')
  const project = related('Project', 5)
  await page.route('**' + path, async route => {
    expect(route.request().postDataJSON()).toEqual({ version: 4, values: { relatedId: target, relatedParentType: 'Project' } })
    await route.fulfill({ json: project })
  })
  await field.getByRole('button', { name: 'Поиск' }).click()
  await page.getByRole('tab', { name: 'Проект', exact: true }).click()
  await page.getByRole('checkbox').filter({ hasText: 'Северный звук' }).click()
  await page.getByRole('button', { name: 'Применить' }).click()
  await expect(field.getByRole('link')).toHaveAttribute('href', '#/records/Project/' + target)
  await expect(detail).toBeEmpty()
  await expect(page.locator('output')).toHaveText('101')
  frame({ items: [project] })
  await expect(detail).toHaveText('Project')
})

test('a table pages through byte-limited responses too short to scroll and opens a title link by keyboard', async ({ page }) => {
  const { frame, queries } = await setup(page)
  await page.goto('/e2e/relations.html?live-table')
  await expect.poll(() => queries.length).toBe(1)
  const output = page.locator('output')
  const table = page.getByRole('table')
  const top = projection(1, 'Первая')
  const bottom = { ...projection(1, 'Вторая'), id: target }
  frame({ items: [top], order: [id], total: 2, nextCursor: 'next' })
  await expect(table.getByText('Первая')).toBeVisible()
  await expect(output).toHaveAttribute('data-status', 'ready')
  await expect(output).toHaveAttribute('data-total', '2')
  await table.getByRole('row', { name: /Первая/ }).click({ position: { x: 150, y: 8 } })
  await expect(output).toBeEmpty()
  await table.getByRole('link', { name: 'Первая' }).press('Enter')
  await expect(output).toHaveText('Первая')
  await page.getByRole('button', { name: 'Следующая страница' }).click()
  await expect.poll(() => queries.at(-1)?.offset).toBe(1)
  frame({ items: [bottom], order: [target], total: 2 }, 2)
  await table.getByText('Вторая').click()
  await expect(output).toHaveText('Вторая')
  await expect(table.getByRole('row', { name: /Вторая/ })).toHaveAttribute('aria-rowindex', '3')
  await page.getByRole('button', { name: 'Предыдущая страница' }).click()
  await expect.poll(() => queries.at(-1)?.offset).toBe(0)
  frame({ items: [top], order: [id], total: 2, nextCursor: 'next' }, 3)
  await expect(table.getByText('Первая')).toBeVisible()
  expect(queries).toHaveLength(3)
})

test('a disconnected table hides stale rows without losing the current scroll position', async ({ page }) => {
  const { frame, queries, disconnect, revoke } = await setup(page)
  await page.goto('/e2e/relations.html?live-table')
  await expect.poll(() => queries.length).toBe(1)
  const table = page.getByRole('table')
  const viewport = table.locator('..')
  const snapshot = (selection: number) => {
    const offset = queries.at(-1)!.offset ?? 0
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: '439d64f1-2432-4453-a3ba-' + String(offset + i).padStart(12, '0'), version: 1,
      values: { name: 'row-' + (offset + i) },
    }))
    frame({ items, order: items.map(row => row.id), total: 25000, nextCursor: 'next' }, selection)
  }
  snapshot(1)
  await expect(table.getByText('row-0', { exact: true })).toBeVisible()
  await viewport.evaluate(el => { el.scrollTop = 41000 })
  await expect.poll(() => queries.length).toBe(2)
  snapshot(2)
  const current = table.getByText('row-1000', { exact: true })
  await expect(current).toBeVisible()
  await disconnect()
  await expect(current).toHaveCount(0)
  await expect.poll(() => queries.length).toBe(3)
  expect(queries[2].offset).toBe(queries[1].offset)
  expect(await viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(40000)
  snapshot(1)
  await expect(current).toBeVisible()
  revoke()
  await expect(page.locator('output')).toHaveAttribute('data-status', 'revoked')
  await expect(table).toHaveAttribute('aria-rowcount', '1')
})

test('a virtual table moves the active window and columns on a single socket', async ({ page }) => {
  const { frame, reads, queries } = await setup(page)
  await page.clock.install()
  await page.goto('/e2e/relations.html?live-table')
  const table = page.getByRole('table')
  const viewport = table.locator('..')
  await expect.poll(() => queries.length).toBe(1)
  expect(queries[0]).toMatchObject({ offset: 0, relatedFields: ['owner.phone'], includeTotal: true })
  expect(queries[0].fields.length).toBeLessThan(20)
  function respond(cap?: number) {
    const { fields, relatedFields, offset = 0, limit = 0 } = queries.at(-1)!
    const items = Array.from({ length: cap ?? limit }, (_, i) => ({
      id: '439d64f1-2432-4453-a3ba-' + String(offset + i).padStart(12, '0'), version: 1,
      values: Object.fromEntries(fields.map(key => [key, key + '-' + (offset + i)])),
      relatedValues: Object.fromEntries((relatedFields ?? []).map(key => [key, 'phone-' + (offset + i)])),
    }))
    frame({ items, order: items.map(row => row.id), total: 25000, nextCursor: 'next' }, queries.length)
  }
  respond()
  await expect(table.getByText('name-0', { exact: true })).toBeVisible()
  await expect(table).toHaveAttribute('aria-rowcount', '25001')
  expect(await table.locator('tr[data-index]').count()).toBeLessThan(25)
  await viewport.evaluate(el => { el.scrollTop = 41000 })
  await expect.poll(() => queries.length).toBe(2)
  expect(queries[1].offset).toBeGreaterThan(900)
  respond()
  await expect(table.getByText('name-1000', { exact: true })).toBeVisible()
  await viewport.evaluate(el => { el.scrollLeft = 4800 })
  await expect.poll(() => queries.length).toBe(3)
  expect(queries[2].fields).toContain('field30')
  expect(queries[2].offset).toBe(queries[1].offset)
  respond()
  await expect(table.getByText('field30-1000', { exact: true })).toBeVisible()
  const heading = table.getByRole('columnheader', { name: 'field30', exact: true })
  await expect(heading.getByRole('button', { name: 'field30', exact: true })).toBeVisible()
  // The corner in the header padding should sort just like the caption.
  await heading.click({ position: { x: (await heading.boundingBox())!.width - 10, y: 2 } })
  await expect(heading).toHaveAttribute('aria-sort', 'ascending')
  await expect.poll(() => queries.length).toBe(4)
  expect(queries[3]).toMatchObject({ offset: 0, sort: [{ field: 'field30Value', desc: false }] })
  respond()
  await expect(table.getByText('field30-0', { exact: true })).toBeVisible()
  await viewport.evaluate(el => { el.scrollTop = 41000 })
  await expect.poll(() => queries.length).toBe(5)
  respond()
  await expect(table.getByText('field30-1000', { exact: true })).toBeVisible()
  // Finish the previous scroll, then deliver a short search result before the reset scroll event.
  await page.clock.fastForward(1000)
  await viewport.evaluate(el => {
    el.addEventListener('scroll', event => event.stopImmediatePropagation(), { capture: true, once: true })
  })
  await page.getByRole('searchbox').fill('x')
  await expect.poll(() => queries.length).toBe(6)
  expect(queries[5]).toMatchObject({ search: 'x', offset: 0, sort: queries[3].sort })
  respond(16)
  await expect(table.getByText('field30-1000', { exact: true })).toHaveCount(0)
  await viewport.dispatchEvent('scroll')
  await expect(table.getByText('field30-0', { exact: true })).toBeVisible()
  expect(await viewport.evaluate(el => el.scrollTop)).toBe(0)
  await viewport.evaluate(el => { el.scrollTop = 820 })
  await expect.poll(() => queries.length).toBe(7)
  expect(queries[6].offset).toBeGreaterThan(15)
  expect(queries[6].offset).toBeLessThanOrEqual(20)
  respond(16)
  await expect(table.getByText('field30-20', { exact: true })).toBeVisible()
  expect(queries).toHaveLength(7)
  expect(reads).toEqual([])
})
