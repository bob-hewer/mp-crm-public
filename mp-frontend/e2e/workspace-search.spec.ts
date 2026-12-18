import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('view search filters the live list, previews other objects, preserves the query on blur and opens a fresh record route on a narrow screen', async ({ page, iam }) => {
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
  const searches: string[] = []
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(data => {
      const query = JSON.parse(String(data)).query
      if (query?.search) searches.push(query.search)
      const rows = query?.search === 'Spring' ? [{ id: album, version: 2, values: { name: 'Spring songs' } }] : []
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 1, ...query && {
        selection: ++selection, page: { items: rows, order: rows.map(row => row.id), total: rows.length, nextCursor: '' },
      } }))
    })
  })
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
  const views = page.locator('[data-shell=views]')
  const trigger = views.getByRole('button', { name: 'Search', exact: true })
  const search = views.locator('[data-shell=search]')
  const box = search.getByRole('combobox', { name: 'Search', exact: true })
  const list = page.getByRole('listbox', { name: 'Search' })
  const group = views.locator('[data-control-group]').filter({ has: page.getByRole('button', { name: /Filter/ }) })
  const before = (await group.boundingBox())!
  const filter = group.getByRole('button', { name: /Filter/ })
  const filterPosition = await filter.boundingBox()
  const motion = await group.evaluateHandle(element => {
    const widths: string[] = []
    element.addEventListener('transitionrun', event => {
      if ((event as TransitionEvent).propertyName === 'width') widths.push('width')
    })
    return widths
  })
  await trigger.click()
  await expect(box).toBeFocused()
  await expect(list).toBeHidden()
  await expect(search).toHaveCSS('width', '440px')
  expect(await motion.jsonValue()).toContain('width')
  expect(await filter.boundingBox()).toEqual(filterPosition)
  expect((await group.boundingBox())!.height).toEqual(before.height)
  await expect(group.locator('[data-shell=search]')).toBeVisible()
  await box.fill('   ')
  await box.press('ArrowDown')
  await expect(list).toBeHidden()
  expect(queries).toBe(0)
  await box.fill('Spring')
  await expect.poll(() => searches).toContain('Spring')
  await expect(list.getByRole('option', { name: /All results.*7/ })).toBeVisible()
  await expect(list.getByRole('option', { name: 'Spring songs' })).toHaveCount(0)
  await expect(list.locator('..')).toHaveCSS('width', '440px')
  // Click empty space above the tabs clear of the menu's resize handle.
  await views.click({ position: { x: 12, y: 2 } })
  await expect(list).toBeHidden()
  await expect(box).toHaveValue('Spring')
  await expect(page.getByRole('row', { name: /Spring songs/ })).toBeVisible()
  await box.click()
  await expect(list.locator('[data-search-record]')).toHaveCount(5)
  await list.getByRole('option', { name: /All results.*7/ }).click()
  const dialog = page.getByRole('dialog', { name: /All results.*Spring/ })
  await expect(dialog.getByRole('table', { name: 'Albums' }).getByRole('link', { name: 'Spring songs' })).toBeVisible()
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
  await expect(views.locator('input[role=combobox]')).toBeHidden()
  await trigger.click()
  await expect(box).toBeFocused()
  await box.fill('Spring 5')
  await expect(list.getByRole('option', { name: /Spring 5.*Artists/ })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  const bounds = (await search.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual((await views.boundingBox())!.x)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  await expect.poll(async () => (await list.locator('..').boundingBox())!.width).toBeCloseTo(bounds.width, 0)
  await box.press('Enter')
  await expect(page).toHaveURL(target)
  await expect(page.getByRole('alert')).toContainText('Access denied or the item is no longer available')
  expect([...artistRequests]).toEqual(['/api/web/records/Artist/schema'])
  expect(queries).toBe(2)
})
