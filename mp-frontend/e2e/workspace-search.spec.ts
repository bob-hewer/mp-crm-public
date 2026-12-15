import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('header search expands to the left, preserves the query on blur and opens a fresh record route on a narrow screen', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const album = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const artists = Array.from({ length: 6 }, (_, index) => ({
    object: 'Artist', row: { id: '439d64f1-2432-4453-a3ba-911d5c9ca0c' + index, version: 1, values: { name: 'Spring ' + index } },
  }))
  const items = ['Album', 'Artist'].map(object => ({ object, label: object + 's', navigation: true, actions: ['read'] }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items } }))
  await page.route('**/api/web/records/Album/schema', route => route.fulfill({ json: {
    object: 'Album', titleField: 'name', revision: 'r', maxHops: 2,
    fields: { name: { type: 'short_text', multiple: false, create: false, update: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] } },
  } }))
  await page.route('**/api/web/records/Album/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(data => {
    const query = JSON.parse(String(data)).query
    ws.send(JSON.stringify({ type: 'ready', cursor: 1, ...query && {
      selection: 1, page: { items: [], order: [], total: 0, nextCursor: '' },
    } }))
  }))
  let queries = 0
  await page.route('**/api/web/search', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const search = queries === 0 ? 'Spring' : 'Spring 5'
    expect(request.postDataJSON()).toEqual({ search, limit: 200, includeAvatar: false, includeCover: false })
    queries++
    return route.fulfill({ json: { items: search === 'Spring' ? [
      { object: 'Album', row: { id: album, version: 2, values: { name: 'Spring songs' } } }, ...artists,
    ] : [artists[5]] } })
  })
  // The target may have disappeared after the search. Opening a match
  // must resolve the schema before attempting to open a background list.
  const artistRequests = new Set<string>()
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/web/records/Artist/')) artistRequests.add(path)
  })
  await page.route('**/api/web/records/Artist/schema', route => route.fulfill({ status: 404, json: { error: 'not_found' } }))
  await page.goto('/crm/Album')
  const header = page.locator('[data-shell=header]')
  const trigger = header.getByRole('button', { name: 'Search', exact: true })
  const search = header.locator('[data-shell=search]')
  const box = search.getByRole('combobox', { name: 'Search', exact: true })
  const list = page.getByRole('listbox', { name: 'Search' })
  const right = await trigger.evaluate(node => node.getBoundingClientRect().right)
  await trigger.click()
  await expect(box).toBeFocused()
  await expect(list).toBeHidden()
  await expect(search).toHaveCSS('width', '440px')
  expect(await search.evaluate(node => node.getBoundingClientRect().right)).toBeCloseTo(right)
  await box.fill('   ')
  await box.press('ArrowDown')
  await expect(list).toBeHidden()
  expect(queries).toBe(0)
  await box.fill('Spring')
  await expect(list.getByRole('group', { name: 'Albums' }).getByRole('option', { name: 'Spring songs' })).toBeVisible()
  await expect(list.locator('..')).toHaveCSS('width', '440px')
  // Click empty header space clear of the menu's resize handle.
  await header.click({ position: { x: 12, y: 2 } })
  await expect(list).toBeHidden()
  await expect(box).toHaveValue('Spring')
  await box.click()
  const others = list.getByRole('group', { name: 'Other objects' })
  await expect(others.locator('[data-search-record]')).toHaveCount(5)
  await others.getByRole('option', { name: /All results.*6/ }).click()
  const dialog = page.getByRole('dialog', { name: /Other objects.*Spring/ })
  await expect(dialog.getByRole('table', { name: 'Artists' }).getByRole('link')).toHaveCount(6)
  const target = '/crm/Artist/record/' + artists[5].row.id
  await expect(dialog.getByRole('link', { name: 'Spring 5' })).toHaveAttribute('href', target)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(trigger).toBeFocused()
  await expect(list).toBeHidden()
  expect(queries).toBe(1)
  await page.setViewportSize({ width: 320, height: 640 })
  await expect(page.locator('[data-shell=menu]')).toHaveCSS('width', '48px')
  await trigger.press('Enter')
  await expect(box).toBeFocused()
  await expect(list).toBeHidden()
  await box.blur()
  await expect(trigger).toBeVisible()
  await expect(header.locator('input[role=combobox]')).toBeHidden()
  await trigger.click()
  await expect(box).toBeFocused()
  await box.fill('Spring 5')
  await expect(list.getByRole('option', { name: /Spring 5.*Artists/ })).toBeVisible()
  const bounds = (await search.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual((await header.boundingBox())!.x)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  await expect.poll(async () => (await list.locator('..').boundingBox())!.width).toBeCloseTo(bounds.width, 0)
  await box.press('Enter')
  await expect(page).toHaveURL(target)
  await expect(page.getByTestId('work-area')).toContainText('Access denied or the item is no longer available')
  expect([...artistRequests]).toEqual(['/api/web/records/Artist/schema'])
  expect(queries).toBe(2)
})
