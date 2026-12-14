import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import type { LiveQuery } from '../src/record-live'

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
  let socket!: WebSocketRoute
  const queries: LiveQuery[] = []
  const reads: string[] = []
  page.on('request', request => {
    if (request.url().includes('/api/web/records/') && request.method() !== 'PATCH') reads.push(request.url())
  })
  await page.routeWebSocket('**/api/web/live', ws => {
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
  const disconnect = () => {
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
  await expect(page.getByRole('alert')).toHaveCount(1)
  await expect(title).toHaveValue('Мой ввод')
  await title.press('Escape')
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
  await table.getByRole('button', { name: 'field30', exact: true }).click()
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
