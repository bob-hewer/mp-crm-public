import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('the sidebar previews global matches, expands one group and opens a fresh record route from compact search', async ({ page, iam }) => {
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
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('combobox', { name: 'Search', exact: true }).fill('Spring')
  const list = page.getByRole('listbox', { name: 'Search' })
  await expect(list.getByRole('group', { name: 'Albums' }).getByRole('option', { name: 'Spring songs' })).toBeVisible()
  const others = list.getByRole('group', { name: 'Other objects' })
  await expect(others.locator('[data-search-record]')).toHaveCount(5)
  await others.getByRole('option', { name: /All results.*6/ }).click()
  const dialog = page.getByRole('dialog', { name: /Other objects.*Spring/ })
  await expect(dialog.getByRole('table', { name: 'Artists' }).getByRole('link')).toHaveCount(6)
  const target = '/crm/Artist/record/' + artists[5].row.id
  await expect(dialog.getByRole('link', { name: 'Spring 5' })).toHaveAttribute('href', target)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(menu.getByRole('combobox', { name: 'Search', exact: true })).toBeFocused()
  await expect(list).toBeHidden()
  expect(queries).toBe(1)
  await menu.getByRole('button', { name: 'Collapse menu' }).click()
  await menu.getByRole('combobox', { name: 'Search', exact: true }).click()
  const box = page.locator('input[role=combobox][aria-label=Search]')
  await expect(box).toBeFocused()
  await box.fill('Spring 5')
  await expect(list.getByRole('option', { name: /Spring 5.*Artists/ })).toBeVisible()
  await box.press('Enter')
  await expect(page).toHaveURL(target)
  await expect(page.getByTestId('work-area')).toContainText('Access denied or the item is no longer available')
  expect([...artistRequests]).toEqual(['/api/web/records/Artist/schema'])
  expect(queries).toBe(2)
})
