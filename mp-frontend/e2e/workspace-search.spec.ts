import { expect, test } from './iam'
import { savedDealEntry } from './object-save'
import { actions, fields, id, orderCardModes, workspaceRoutes } from './workspace-fixture'

test.use({ locale: 'en-US' })

test('local search filters only the live list while sidebar search previews all objects and opens a fresh record route on a narrow screen', async ({ page, iam }) => {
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
    const full = request.postDataJSON().group === 'snapshot'
    const search = full || queries === 0 ? 'Spring' : 'Spring 5'
    const projection = full ? { group: 'snapshot' } : { group: 'all', limit: 10 }
    expect(request.postDataJSON()).toEqual({ search, ...projection, includeAvatar: false, includeCover: false })
    if (!full) queries++
    return route.fulfill({ json: { totals: { records: search === 'Spring' ? 7 : 1, tasks: 0 }, items: search === 'Spring' ? [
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
  const group = page.getByRole('group', { name: 'Filters and search' })
  const trigger = group.getByRole('button', { name: 'Search', exact: true })
  const search = group.locator('[data-shell=search]')
  const box = search.getByRole('textbox', { name: 'Search', exact: true })
  const list = page.getByRole('listbox', { name: 'Search' })
  const menu = page.locator('[data-shell=menu]')
  const field = menu.getByRole('combobox', { name: 'Global search' })
  const global = menu.getByRole('button', { name: 'Global search' })
  const window = page.getByRole('dialog', { name: 'Global search' })
  const input = window.getByRole('combobox', { name: 'Search' })
  const filter = group.getByRole('button', { name: 'Filters' })
  await expect(filter).toHaveText('Filters')
  await expect(group.getByRole('button')).toHaveCount(2)
  const before = (await group.boundingBox())!
  const tabs = (await views.boundingBox())!
  expect(before.y).toBeGreaterThanOrEqual(tabs.y + tabs.height)
  const filterPosition = await filter.boundingBox()
  expect(filterPosition!.x).toBeLessThan((await trigger.boundingBox())!.x)
  const motion = await group.evaluateHandle(element => {
    const widths: string[] = []
    element.addEventListener('transitionrun', event => {
      if ((event as TransitionEvent).propertyName === 'width') widths.push('width')
    })
    return widths
  })
  await trigger.click()
  await expect(box).toBeFocused()
  await expect(group).toHaveCSS('outline-style', 'solid')
  await expect(search.locator('.control-frame').first()).toHaveCSS('outline-style', 'none')
  await expect(list).toBeHidden()
  await expect(search).toHaveCSS('width', '256px')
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
  await views.click({ position: { x: 12, y: 2 } })
  await expect(list).toBeHidden()
  await expect(box).toHaveValue('Spring')
  await expect(page.getByRole('row', { name: /Spring songs/ })).toBeVisible()
  expect(queries).toBe(0)
  await expect(field).toBeVisible()
  await field.fill('Spring')
  await expect(window).toHaveCount(0)
  await expect(list.getByRole('option', { name: /Show all.*7/ })).toBeVisible()
  await expect(list.getByRole('option', { name: /Spring songs/ })).toBeVisible()
  await expect(list.locator('[data-search-record]')).toHaveCount(7)
  await expect(field).not.toHaveAttribute('aria-activedescendant')
  await field.press('Enter')
  await expect(page).toHaveURL('/crm/search')
  const records = page.getByRole('table', { name: 'Records' })
  await expect(records.getByRole('link', { name: 'Spring songs' })).toBeVisible()
  await expect(records.getByRole('link')).toHaveCount(7)
  const target = '/crm/Artist/record/' + artists[5].row.id
  await expect(records.getByRole('link', { name: 'Spring 5' })).toHaveAttribute('href', target)
  await page.goBack()
  await expect(list).toBeHidden()
  await expect(box).toHaveValue('Spring')
  expect(queries).toBe(1)
  await box.press('Escape')
  await expect(trigger).toBeFocused()
  await page.setViewportSize({ width: 320, height: 640 })
  await expect(page.locator('[data-shell=menu]')).toHaveCSS('width', '48px')
  await trigger.press('Enter')
  await expect(box).toBeFocused()
  await expect(list).toBeHidden()
  const bounds = (await search.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual((await views.boundingBox())!.x)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  await box.blur()
  await expect(trigger).toBeVisible()
  await expect(box).toBeHidden()
  await global.click()
  await expect(input).toBeFocused()
  await input.fill('Spring 5')
  await expect(list.getByRole('option', { name: /Spring 5.*Artists/ })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect((await window.boundingBox())!.width).toBeLessThanOrEqual(320)
  await input.press('ArrowDown')
  await input.press('Enter')
  await expect(page).toHaveURL(target)
  await expect(page.getByRole('alert')).toContainText('Access denied or the item is no longer available')
  expect([...artistRequests]).toEqual(['/api/web/records/Artist/schema'])
  expect(queries).toBe(2)
  expect(searches).toEqual(['Spring', 'Spring'])
})

for (const byTag of [false, true]) test((byTag ? 'exact tag' : 'full text') +
  ' search pages beyond 200, filters objects and restores the exact position after opening a card', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  await page.setViewportSize({ width: 1040, height: 520 })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Album', label: 'Albums', navigation: true, actions },
    { object: 'Order', label: 'Orders', color: '#06a780', navigation: true, actions },
  ] } }))
  const updatedAt = '2026-04-05T06:07:00Z'
  const rows = Array.from({ length: 243 }, (_, index) => ({
    object: 'Order', row: {
      id: index === 229 ? id : '439d64f1-2432-4453-a3ba-' + String(index).padStart(12, '0'), version: 1,
      values: { updatedAt, name: index === 229 ? 'First' : 'First order ' + (index + 1) },
    },
  }))
  const requests: string[] = []
  await page.route('**/api/web/search', route => {
    const body = route.request().postDataJSON()
    requests.push(body.group)
    expect(body).toEqual({
      ...(byTag ? { tag: 'client' } : { search: 'First' }),
      ...(body.group === 'all' ? { group: 'all', limit: 10 } : { group: 'snapshot' }),
      includeAvatar: false, includeCover: false,
    })
    const items = [{ object: 'Album', row: { id, version: 1, values: { name: 'First album' } } }, ...rows]
    return route.fulfill({ json: {
      items: body.group === 'all' ? items.slice(0, 10) : items, totals: { records: items.length, tasks: 0 },
    } })
  })
  const label = '8 (495) 123-45-67'
  if (byTag) await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 1, items: [
    { key: 'client', label, active: true, color: 'blue' },
  ] } }))
  await page.goto('/crm/Order')
  const search = page.getByRole('combobox', { name: 'Global search' })
  if (byTag) {
    await page.getByRole('button', { name: 'Search by tag' }).click()
    await page.getByRole('combobox', { name: 'Search by tag' }).fill('495')
    await page.getByRole('option', { name: label }).click()
  } else {
    await search.fill('First')
    await page.getByRole('option', { name: /Show all.*245/ }).click()
  }
  await expect(page).toHaveURL('/crm/search')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const table = page.getByRole('table', { name: 'Records' })
  await expect(table.getByRole('columnheader')).toHaveText(['Name', 'Object', 'Date modified'])
  await expect(table.getByRole('link', { name: 'First album' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Records' })).toContainText('244')
  await expect(page.getByRole('tab', { name: 'Tasks' })).toContainText('0')
  const object = page.getByRole('combobox', { name: 'Object', exact: true })
  await object.click()
  await page.getByRole('option', { name: 'Orders', exact: true }).click()
  const pages = page.getByRole('navigation', { name: 'Record pages' })
  await expect(pages).toContainText('Total records 243')
  await expect(table.getByRole('link', { name: 'First album' })).toHaveCount(0)
  await pages.getByRole('button', { name: 'Page 5' }).click()
  await expect(table.getByRole('link')).toHaveCount(43)
  await expect(table.getByRole('link').first()).toHaveText('First order 201')
  await expect(table.getByRole('link').last()).toHaveText('First order 243')
  const row = table.getByRole('row', { name: /^First Orders/ })
  await expect(row.locator('time')).toHaveAttribute('datetime', updatedAt)
  await expect(row.locator('.tag-frame')).toHaveCSS('--color-control-accent', '#06a780')
  const link = row.getByRole('link')
  await link.scrollIntoViewIfNeeded()
  const top = () => table.evaluate(node => node.parentElement!.scrollTop)
  await expect.poll(top).toBeGreaterThan(0)
  const position = await top()
  await link.click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue('First')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/search')
  await expect(search).toHaveValue(byTag ? '' : 'First')
  if (byTag) await expect(page.getByRole('heading', { name: 'Search by tag · ' + label })).toBeVisible()
  await expect(object).toHaveText('Orders', { useInnerText: true })
  await expect(pages.getByRole('button', { name: 'Page 5' })).toHaveAttribute('aria-current', 'page')
  await expect.poll(top).toBe(position)
  const tabs = page.getByRole('tablist', { name: 'All results' }).getByRole('tab')
  const counts = await tabs.allTextContents()
  await page.getByRole('tab', { name: 'Tasks' }).click()
  await expect(page.getByRole('table', { name: 'Tasks' })).toContainText('No matches')
  await expect(tabs).toHaveText(counts)
  await page.getByRole('tab', { name: 'Settings' }).click()
  await expect(tabs).toHaveText(counts)
  await page.getByRole('tab', { name: 'Records' }).click()
  await expect.poll(top).toBe(position)
  await pages.getByRole('button', { name: 'Previous page' }).click()
  await expect(table.getByRole('link').last()).toHaveText('First order 200')
  await expect(tabs).toHaveText(counts)
  expect(requests).toEqual(byTag ? ['snapshot'] : ['all', 'snapshot'])
})

test('a failed search waits for retry and only submitting the same text again replaces the results', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  let snapshots = 0
  await page.route('**/api/web/search', route => {
    const { group, search } = route.request().postDataJSON()
    expect(search).toBe('First')
    if (group === 'snapshot' && ++snapshots === 1) {
      return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    }
    const name = snapshots > 2 ? 'First updated' : 'First'
    return route.fulfill({ json: { totals: { records: 1, tasks: 0 },
      items: [{ object: 'Order', row: { id, version: 1, values: { name } } }] } })
  })
  await page.goto('/crm/Order')
  const search = page.getByRole('combobox', { name: 'Global search' })
  await search.fill('First')
  await search.press('Enter')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('table')).toHaveCount(0)
  expect(snapshots).toBe(1)
  await page.getByRole('button', { name: 'Retry' }).click()
  const records = page.getByRole('table', { name: 'Records' })
  await expect(records.getByRole('link')).toHaveText(['First'])
  expect(snapshots).toBe(2)
  await search.press('Enter')
  await expect(records.getByRole('link')).toHaveText(['First updated'])
  expect(snapshots).toBe(3)
})

test('the narrow menu scrolls through eight records and tasks to two settings and Escape preserves the query', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 320, height: 480 })
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: {
    items: Array.from({ length: 12 }, (_, index) => ({
      object: index < 5 ? 'Order' : 'Task',
      row: { id: '439d64f1-2432-4453-a3ba-' + String(index).padStart(12, '0'), version: 1, values: { name: 'Time zone ' + index } },
    })),
  } }))
  await page.goto('/crm/profile')
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'Expand menu' }).click()
  const input = menu.getByRole('combobox', { name: 'Global search' })
  await input.fill('time zone')
  const list = page.getByRole('listbox', { name: 'Search' })
  await expect(list.getByRole('option', { name: /Time zone \d/ })).toHaveCount(8)
  await expect(list.getByRole('group', { name: 'Settings' }).getByRole('option')).toHaveCount(2)
  await expect(list).toBeInViewport({ ratio: 1 })
  await input.press('ArrowDown')
  await expect(list.getByRole('option', { name: /Time zone 0/ })).toHaveAttribute('data-highlighted')
  await input.press('Escape')
  await expect(list).toBeHidden()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('time zone')
  await input.click()
  const personal = list.getByRole('option', { name: /Time zone.*Personal settings/ })
  await expect(list.getByRole('option', { name: /Show all/ })).toBeVisible()
  await expect(input).not.toHaveAttribute('aria-activedescendant')
  for (let i = 0; i < 9; i++) await input.press('ArrowDown')
  await expect(personal).toHaveAttribute('data-highlighted')
  await expect(personal).toBeInViewport({ ratio: 1 })
  await input.press('Enter')
  await expect(page).toHaveURL('/crm/preferences#setting-timeZone')
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeInViewport()
  await expect(menu.getByRole('button', { name: 'Expand menu' })).toBeVisible()
})

test('a stale suggestion, text result or tag result cannot reopen a private task', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  const task = { id: 'ede08886-c59e-434d-bf36-30bf12e06c07', version: 1, values: { name: 'Confirm delivery' } }
  let member = true
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', actions, navigation: true },
    { object: 'Task', actions, serviceOnly: true, navigation: false },
  ] } }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 1, items: [
    { key: 'shipping', label: 'Time zone', active: true, color: 'green' },
  ] } }))
  const snapshots: string[] = []
  await page.route('**/api/web/search', route => {
    const { group, tag, search } = route.request().postDataJSON()
    if (group === 'snapshot') snapshots.push(tag ?? search)
    if (tag) {
      expect(tag).toBe('shipping')
      expect(search).toBeUndefined()
    } else expect(search).toBe('eliv')
    return route.fulfill({ json: { totals: { records: 0, tasks: Number(member) },
      items: member ? [{ object: 'Task', row: task }] : [] } })
  })
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    revision: 'r', object: 'Task', titleField: 'name', maxHops: 2, fields: { name: fields.name },
  } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: member ? [{ id: task.id, version: task.version, actions }] : [],
  } }))
  await page.route('**/api/web/records/Task/layouts/*', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: { items: [] } }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if (request.field) return
      const isTask = request.id === task.id
      if (isTask && !member) return socket.send(JSON.stringify({ type: 'revoked' }))
      const row = isTask ? task : { id, version: 1, values: { name: 'First', stage: 'new' } }
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [row], order: [row.id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const source = page.getByRole('row', { name: /First/ })
  await expect(source).toBeVisible()
  const start = page.getByRole('combobox', { name: 'Global search' })
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  const suggestion = suggestions.getByRole('option', { name: /Confirm delivery.*Task/ })
  await start.fill('eliv')
  await expect(suggestion).toBeVisible()
  await start.press('ArrowDown')
  await expect(suggestion).toHaveAttribute('data-highlighted')
  await start.press('Enter')
  const path = '/crm/Task/record/' + task.id
  await expect(page).toHaveURL(path)
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue(task.values.name)
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(source).toBeVisible()

  for (const mode of ['suggestion', 'text', 'tag']) {
    if (mode === 'tag') {
      await start.click()
      await expect(page.getByText('No matches', { exact: true })).toBeVisible()
      await expect(page.getByRole('option', { name: /Confirm delivery/ })).toHaveCount(0)
      await start.press('Escape')
      member = true
      await page.getByRole('button', { name: 'Search by tag' }).click()
      await page.getByRole('combobox', { name: 'Search by tag' }).fill('Time')
      await page.getByRole('option', { name: 'Time zone' }).click()
      await expect(start).toHaveValue('')
      await page.getByRole('tab', { name: 'Settings' }).click()
      await expect(page.getByRole('table', { name: 'Settings' })).toContainText('No matches')
      await page.getByRole('tab', { name: 'Records' }).click()
    } else {
      member = true
      await expect(start).toHaveValue('eliv')
      await start.click()
      await expect(suggestion).toBeVisible()
      if (mode === 'text') await suggestions.getByRole('option', { name: /Show all.*1/ }).click()
    }
    if (mode !== 'suggestion') {
      await expect(page.getByRole('table', { name: 'Records' })).toContainText('No matches')
      await page.getByRole('tab', { name: 'Tasks' }).click()
      const result = page.getByRole('table', { name: 'Tasks' }).getByRole('link', { name: task.values.name })
      await expect(result).toHaveAttribute('href', path)
      member = false
      await result.click()
    } else {
      member = false
      await suggestion.click()
    }
    await expect(page.getByText(/Record unavailable. Opened/)).toBeVisible()
    await expect(card).toHaveCount(0)
    if (mode !== 'suggestion') {
      await expect(page).toHaveURL('/crm/search')
      if (mode === 'tag') await expect(page.getByRole('heading', { name: 'Search by tag · Time zone' })).toBeVisible()
      await expect(page.getByRole('tab', { name: 'Tasks', selected: true })).toBeVisible()
      await expect(page.getByRole('table', { name: 'Tasks' })).toContainText('No matches')
      expect(snapshots).toEqual(mode === 'tag' ? ['eliv', 'shipping'] : ['eliv'])
      await page.goBack()
    }
    await expect(page).toHaveURL('/crm/Order')
  }
  await expect(source).toBeVisible()
})

test('sidebar search in settings resolves a translated tag to its exact key on the shared page', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.routeWebSocket('**/api/web/live', ws => {
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 0 })))
  })
  await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 2, items: [
    { key: 'priority', label: 'Важно', labels: { en: 'Urgent' }, active: true, color: 'red' },
    { key: 'later', label: 'Later', active: true, color: 'blue' },
  ] } }))
  await page.route('**/api/web/search', route => {
    expect(route.request().postDataJSON()).toEqual({
      tag: 'priority', group: 'snapshot', includeAvatar: false, includeCover: false,
    })
    return route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } })
  })
  await page.goto('/crm/profile')
  const trigger = page.locator('[data-shell=menu]').getByRole('button', { name: 'Search by tag' })
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Global search' })
  const tags = picker.getByRole('combobox', { name: 'Search by tag' })
  await expect(tags).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await page.setViewportSize({ width: 340, height: 640 })
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Global search' }).click()
  await picker.getByRole('button', { name: 'Search by tag' }).click()
  await tags.fill('urg')
  await expect(page.getByRole('option', { name: /Urgent/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /Later/ })).toHaveCount(0)
  await tags.press('Enter')
  await expect(page).toHaveURL('/crm/search')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Search by tag · Urgent' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Records' })).toContainText('No matches')
  await page.goBack()
  await expect(page).toHaveURL('/crm/profile')
})

test('a draft stays editable after cancelling navigation from either a suggestion or all results', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  await orderCardModes(page, { createCard: 'panel' })
  await page.route('**/api/web/search', route => route.fulfill({ json: {
    items: [{ object: 'Order', row: { id, version: 1, values: { name: 'First' } } }],
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const title = page.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await title.fill('Unsaved subject')
  const start = page.getByRole('combobox', { name: 'Global search' })
  const leave = page.getByRole('alertdialog', { name: 'Leave without saving changes?' })
  for (const all of [false, true]) {
    const search = page.getByRole('listbox', { name: 'Search' })
    if (all) await start.click()
    else await start.fill('Fir')
    if (all) {
      await search.getByRole('option', { name: /Show all/ }).click()
    } else {
      await search.getByRole('option', { name: 'First Orders' }).click()
    }
    await leave.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL('/crm/Order/draft/' + id)
    await expect(title).toHaveValue('Unsaved subject')
    await expect(title).toBeEditable()
  }
})

test('switching search results between objects keeps the panel while the new schema loads', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  // IDs are scoped to the object. Even equal IDs require a fresh subscription.
  const hits = ['Order', 'Person'].map(object => ({ object, row: {
    id, version: 1, values: { name: 'Found ' + object },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: hits.map(({ object }) => ({ object, label: object, navigation: true, actions })),
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: hits } }))
  let resume!: () => void
  const loading = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/web/records/Person/schema', async route => {
    await loading
    return route.fulfill({ json: { revision: 'r', maxHops: 2, object: 'Person', titleField: 'name', fields } })
  })
  await page.route('**/api/web/records/Person/capabilities', route => route.fulfill({ json: { revision: 'r', items: [{ id, version: 1, actions }] } }))
  await page.route('**/api/web/records/Person/layouts/compact', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Person/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(message => {
    const body = JSON.parse(String(message))
    const hit = hits.find(item => body.id === id && body.object === item.object)
    if (hit) ws.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
      page: { items: [hit.row], order: [id], total: 1, nextCursor: '' } }))
  }))
  await page.goto('/crm/preferences')
  const search = page.getByRole('combobox', { name: 'Global search' })
  const panel = page.locator('[data-record-panel]')
  const title = panel.locator('[data-card-title] textarea')
  await search.fill('Found')
  await page.getByRole('option', { name: /Found Order/ }).click()
  await expect(title).toHaveValue('Found Order')
  await expect(panel).toHaveCSS('transform', 'none')
  const frame = await panel.elementHandle()
  const waiting = page.waitForRequest('**/api/web/records/Person/schema')
  await search.click()
  await page.getByRole('option', { name: /Found Person/ }).click()
  await waiting
  await expect(title).toHaveValue('Found Order')
  resume()
  await expect(title).toHaveValue('Found Person')
  expect(await frame!.evaluate(element => element.isConnected)).toBe(true)
  await page.goBack()
  await expect(page).toHaveURL('/crm/preferences')
  await expect(panel).toHaveCount(0)
})

test('return from a global result restores the scrolled view, local query and saved filter', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  const view = '657f9716-cea3-49f6-80c9-08cd9a8200eb'
  const filter = { field: 'stage', op: 'eq', value: 'new' }
  const quick = { id: '657f9716-cea3-49f6-80c9-08cd9a8200ef', name: 'Named', smartFilter: true, editable: true,
    scope: 'personal', version: 1, filter: { field: 'name', op: 'ne', value: 'Draft' } }
  let narrowed = false
  const rows = Array.from({ length: 90 }, (_, i) => ({
    id: '439d64f1-2432-4453-a3ba-' + String(i + 1).padStart(12, '0'),
    version: 1, values: { name: 'Order ' + (i + 1), stage: 'new' },
  }))
  const match = { id, version: 1, values: { name: 'First', stage: 'new' } }
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: view, name: 'New orders', editable: true, scope: 'personal', version: 1, filter }, quick],
    preferences: { version: 1, defaultId: view, favorites: [quick.id] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  const searches: string[] = []
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    let record = false
    ws.onMessage(message => {
      const { query, field, id: recordID } = JSON.parse(String(message))
      if (field) return
      if (recordID === id) record = true
      if (query && !record) {
        expect(query.filter).toEqual(narrowed ? { op: 'and', args: [filter, quick.filter] } : filter)
        if (query.search) searches.push(query.search)
      }
      const result = query && !record ? query.search ? rows : [...rows, match] : [match]
      const offset = query?.offset ?? 0
      const end = offset + (query?.limit ?? result.length)
      const items = result.slice(offset, end)
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items, order: items.map(row => row.id), total: result.length, nextCursor: end < result.length ? 'next' : '' } }))
    })
  })
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [{ object: 'Order', row: match }] } }))
  await page.goto('/crm/Order')
  const area = page.getByTestId('work-area')
  const viewport = area.getByRole('table').locator('..')
  await area.getByRole('button', { name: 'Search', exact: true }).click()
  const local = area.getByRole('textbox', { name: 'Search', exact: true })
  await local.fill('Order')
  await expect.poll(() => searches).toContain('Order')
  await expect(viewport.getByRole('link', { name: 'Order 1', exact: true })).toBeInViewport()
  await viewport.evaluate(element => { element.scrollTop = 350 })
  const position = () => viewport.evaluate(element => element.scrollTop)
  await expect.poll(position).toBe(350)
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await page.getByRole('combobox', { name: 'Global search' }).fill('First')
  await suggestions.getByRole('option', { name: 'First Orders', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue('First')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(card).toHaveCount(0)
  await expect(area.getByRole('tab', { selected: true })).toHaveAccessibleName('New orders')
  await expect(local).toHaveValue('Order')
  await expect(area.getByRole('button', { name: 'Filters' })).toHaveAccessibleDescription('Filter applied')
  await expect.poll(position).toBe(350)
  expect(searches.every(value => value === 'Order')).toBe(true)
  narrowed = true
  const favorite = area.getByRole('group', { name: 'Quick filters' }).getByRole('button', { name: 'Named' })
  await favorite.click()
  await expect.poll(position).toBe(0)
  const second = page.getByRole('button', { name: 'Page 2', exact: true })
  await second.click()
  await expect(viewport.getByRole('link', { name: 'Order 51', exact: true })).toBeInViewport()
  await expect(second).toHaveAttribute('aria-current', 'page')
  await viewport.evaluate(element => { element.scrollTop = 350 })
  await page.getByRole('combobox', { name: 'Global search' }).fill('time zone')
  await suggestions.getByRole('option', { name: /Time zone.*Personal settings/ }).click()
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeInViewport()
  await page.goBack()
  await expect(area.getByRole('tab', { selected: true })).toHaveAccessibleName('New orders')
  await expect(local).toHaveValue('Order')
  await expect(favorite).toHaveAttribute('aria-pressed', 'true')
  await expect(second).toHaveAttribute('aria-current', 'page')
  await expect.poll(position).toBe(350)
  await area.getByRole('button', { name: 'Clear search' }).click()
  await expect(viewport.getByRole('link', { name: 'Order 1', exact: true })).toBeInViewport()
  await expect.poll(position).toBe(0)
})

test('administration tables keep local queries per object while global search stays independent', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const objects = ['User', 'Group', 'Role']
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { users: ['read'], roles: ['read'], groups: ['read'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: objects.map(object => ({ object, navigation: false, actions: ['read'] })),
  } }))
  await page.route('**/api/web/records/{User,Group,Role}/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    const items = ids.map((id: string) => ({ id, version: 1, actions: ['read'] }))
    return route.fulfill({ json: { revision: 'r', items } })
  })
  await page.route('**/api/web/records/*/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.route('**/api/web/records/*/schema', route => route.fulfill({ json: {
    object: new URL(route.request().url()).pathname.split('/').at(-2), titleField: 'name', revision: 'r', maxHops: 2,
    fields: { name: { type: 'short_text', multiple: false, create: false, update: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] } },
  } }))
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    let object = ''
    ws.onMessage(message => {
      const request = JSON.parse(String(message))
      if (!request.query) return ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))
      object = request.object ?? object
      const items = ['North', 'South'].map((name, index) => ({
        id: id.slice(0, -1) + index, version: 1, values: { name: object + ' ' + name },
      })).filter(row => row.values.name.includes(request.query.search ?? ''))
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/search', route => {
    expect(route.request().postDataJSON().search).toBe('outside')
    return route.fulfill({ json: { items: [] } })
  })
  await page.goto('/crm/User')
  const area = page.getByTestId('work-area')
  const tabs = area.getByRole('tablist', { name: 'Users and access' })
  const input = area.getByRole('textbox', { name: 'Search', exact: true })
  for (const object of objects) {
    await tabs.getByRole('tab', { name: object + 's' }).click()
    await expect(area.getByRole('row', { name: new RegExp(object + ' South') })).toBeVisible()
    await area.getByRole('button', { name: 'Search', exact: true }).click()
    await input.fill(object + ' North')
    await expect(area.getByRole('row', { name: /South/ })).toHaveCount(0)
    await expect(area.getByRole('row', { name: new RegExp(object + ' North') })).toBeVisible()
  }
  await tabs.getByRole('tab', { name: 'Users' }).click()
  await expect(input).toHaveValue('User North')
  await page.getByRole('combobox', { name: 'Global search' }).fill('outside')
  await expect(page.getByText('No matches', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('User North')
  await expect(area.getByRole('row', { name: /User North/ })).toBeVisible()
  await expect(area.getByRole('row', { name: /User South/ })).toHaveCount(0)
  await area.getByRole('button', { name: 'Clear search' }).click()
  await expect(area.getByRole('row', { name: /User South/ })).toBeVisible()
})

test('the same global search opens from Tasks, Calendar and Trash', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    object: 'Task', titleField: 'name', revision: 'r', maxHops: 2,
    fields: { name: { type: 'short_text', multiple: false, create: false, update: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] } },
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/web/trash', route => route.fulfill({ json: { items: [] } }))
  await page.routeWebSocket('**/api/web/live', ws => {
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 })))
  })
  await page.goto('/crm/tasks/all')
  for (const section of ['Tasks', 'Calendar', 'Trash']) {
    const button = page.locator('[data-shell=rail]').getByRole('button', { name: section, exact: true })
    if (section !== 'Tasks') await button.click()
    await expect(button).toHaveAttribute('aria-current', 'page')
    const search = page.getByRole('combobox', { name: 'Global search' })
    await search.click()
    await expect(search).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(search).toBeFocused()
    await expect(button).toHaveAttribute('aria-current', 'page')
  }
})

test('opening a global result waits through an independent metadata conflict and returns to the saved object', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await workspaceRoutes(page)
  await page.route('**/api/web/search', route => route.fulfill({ json: {
    items: [{ object: 'Order', row: { id, version: 1, values: { name: 'First' } } }],
  } }))
  let release!: () => void
  const first = new Promise<void>(resolve => { release = resolve })
  const versions = ['a', 'b', 'c'].map(letter => letter.repeat(64))
  let writes = 0
  let source = { settings: { label: 'Deal', historyEnabled: true } }
  await page.route('**/api/web/admin/metadata', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: versions[writes], relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
    } })
    const post = route.request().postDataJSON()
    expect(post.revision).toBe(versions[writes])
    if (++writes === 1) {
      await first
      source.settings.label = 'Quote'
      return route.fulfill({ status: 409, json: { error: 'metadata_revision_conflict' } })
    }
    source = post.objects.Deal
    return route.fulfill({ json: { revision: versions[writes] } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  const history = page.getByRole('switch', { name: 'History' })
  await history.click()
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await page.getByRole('combobox', { name: 'Global search' }).fill('First')
  await suggestions.getByRole('option', { name: 'First Orders', exact: true }).click()
  await expect(page).toHaveURL('/crm/settings/Deal')
  release()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue('First')
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  expect(writes).toBe(2)
  expect(source.settings).toMatchObject({ label: 'Quote', historyEnabled: false })
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(page.getByRole('textbox', { name: 'Singular name' })).toHaveValue('Quote')
  await expect(history).not.toBeChecked()
})

test('settings suggestions and all results follow the only delegated tab and reject a stale link', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let allowed = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: allowed ? { outgoing: ['read'] } : {},
  } }))
  await page.route('**/api/web/admin/outgoing?*', route => route.fulfill({ json: { items: [], more: false } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.goto('/crm/profile')
  const search = page.getByRole('combobox', { name: 'Global search' })
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  const group = suggestions.getByRole('group', { name: 'Settings' })
  for (const term of ['API', 'Metadata', 'CRM time zone']) {
    await search.fill(term)
    await expect(page.getByText('No matches', { exact: true })).toBeVisible()
    await expect(group).toHaveCount(0)
  }
  await search.fill('Integrations')
  await group.getByRole('option', { name: /Integrations.*Administration/ }).click()
  await expect(page).toHaveURL('/crm/webhooks')
  await expect(page.getByRole('tablist', { name: 'Integrations' }).getByRole('tab')).toHaveText(['Outgoing webhooks'])
  await page.goBack()
  await search.fill('webhooks')
  await expect(group.getByRole('option', { name: /Outgoing webhooks.*Integrations/ })).toBeVisible()
  await suggestions.getByRole('option', { name: /Show all.*1/ }).click()
  await page.getByRole('tab', { name: 'Settings' }).click()
  const settings = page.getByRole('table', { name: 'Settings' })
  const link = settings.getByRole('link', { name: 'Outgoing webhooks' })
  await expect(link).toHaveAttribute('href', '/crm/webhooks')
  await expect(settings).toContainText('Administration')
  await expect(settings).not.toContainText('API')
  await link.click()
  await expect(page.getByRole('tab', { name: 'Outgoing webhooks', selected: true })).toBeVisible()
  allowed = false
  await page.reload()
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  await expect(page.locator('[data-shell=menu]').getByRole('group', { name: 'Administration' })).toHaveCount(0)
  await search.fill('webhooks')
  await expect(page.getByText('No matches', { exact: true })).toBeVisible()
  await expect(group).toHaveCount(0)
})

test('search distinguishes personal and CRM time zones alongside record matches and reveals each field', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await workspaceRoutes(page)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: {
    items: [{ object: 'Order', row: { id, version: 1, values: { name: 'Time zone conversion' } } }], totals: { records: 1, tasks: 0 },
  } }))
  await page.setViewportSize({ width: 940, height: 240 })
  await page.goto('/crm/Order')
  const start = page.getByRole('combobox', { name: 'Global search' })
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  const group = suggestions.getByRole('group', { name: 'Settings' })
  await start.fill('TIME ZONE')
  await expect(suggestions.getByRole('option', { name: /Time zone conversion/ })).toBeVisible()
  await expect(group.getByRole('option')).toHaveCount(2)
  await expect(group.getByRole('option', { name: /CRM time zone.*CRM settings.*General/ })).toBeVisible()
  await group.getByRole('option', { name: /Time zone.*Personal settings.*Interface and region/ }).click()
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeInViewport()
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
  await start.fill('time zone')
  await suggestions.getByRole('option', { name: /Show all.*3/ }).click()
  await expect(page.getByRole('link', { name: 'Time zone conversion' })).toBeVisible()
  await page.getByRole('tab', { name: 'Settings' }).click()
  const settings = page.getByRole('table', { name: 'Settings' })
  await expect(settings.getByRole('row', { name: /Time zone.*Personal settings.*Interface and region/ })).toBeVisible()
  await settings.getByRole('link', { name: 'CRM time zone' }).click()
  await expect(page).toHaveURL('/crm/general#setting-crmZone')
  await expect(page.locator('[data-crm-highlight]').getByRole('combobox', { name: 'CRM time zone' })).toBeInViewport()
  await start.fill('another query')
  await start.press('Escape')
  await page.goBack()
  await expect(page.getByRole('tab', { name: 'Settings', selected: true })).toBeVisible()
  await expect(settings.getByRole('link', { name: 'CRM time zone' })).toBeVisible()
  await expect(start).toHaveValue('time zone')
})

test('opening a work preference or all results protects an unsaved draft', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  await orderCardModes(page, { createCard: 'panel' })
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const title = page.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await title.fill('Unsaved subject')
  const start = page.getByRole('combobox', { name: 'Global search' })
  const leave = page.getByRole('alertdialog', { name: 'Leave without saving changes?' })
  for (const all of [false, true]) {
    const search = page.getByRole('listbox', { name: 'Search' })
    if (all) await start.click()
    else await start.fill('kanban width')
    if (all) {
      await search.getByRole('option', { name: /Show all/ }).click()
    } else {
      await expect(search.getByRole('option', { name: /Kanban column width/ })).toBeVisible()
      await start.press('ArrowDown')
      await start.press('Enter')
    }
    await leave.getByRole('button', { name: 'Cancel' }).click()
    await expect(page).toHaveURL('/crm/Order/draft/' + id)
    await expect(title).toHaveValue('Unsaved subject')
    await expect(title).toBeEditable()
  }
})

test('parameter links reveal the requested profile, subscription and appearance controls', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.setViewportSize({ width: 980, height: 280 })
  await page.goto('/crm/preferences')
  const find = async (term: string, name: RegExp) => {
    const suggestions = page.getByRole('listbox', { name: 'Search' })
    const input = page.getByRole('combobox', { name: 'Global search' })
    await input.click()
    await input.fill(term)
    const match = suggestions.getByRole('option', { name })
    await expect(match).toBeVisible()
    await match.click()
  }
  await find('password', /Change password.*Profile/)
  const password = page.getByRole('button', { name: 'Change password' })
  await expect(password).toBeInViewport()
  await expect(password).toHaveCSS('box-shadow', /inset/, { pseudo: 'before' })
  await expect(password).not.toHaveAttribute('data-crm-highlight')
  await find('password', /Change password.*Profile/)
  await expect(password).toHaveCSS('box-shadow', /inset/, { pseudo: 'before' })
  await find('summaries', /Web Push.*Task summaries.*Notifications/)
  await expect(page.getByRole('switch', { name: 'Web Push · Task summaries' })).toBeInViewport()
  await find('language', /Interface language.*CRM settings.*General/)
  await expect(page.getByRole('combobox', { name: 'Interface language' })).toBeInViewport()
  await find('theme', /Theme.*CRM settings.*General/)
  await expect(page.getByRole('combobox', { name: 'Theme' })).toBeInViewport()
  await find('Users and access', /Users and access.*Administration/)
  await expect(page.getByRole('dialog', { name: 'Accounts' })).toBeVisible()
})

test('leaving a profile form from search requires a decision and cancelling keeps the current input', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.goto('/crm/profile')
  const name = page.getByRole('textbox', { name: 'Full Name' })
  await name.fill('Unsaved profile')
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await page.getByRole('combobox', { name: 'Global search' }).fill('Time zone')
  await suggestions.getByRole('option', { name: /Time zone.*Personal settings/ }).click()
  const leave = page.getByRole('alertdialog', { name: 'Leave without saving changes?' })
  await expect(leave).toBeVisible()
  await leave.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL('/crm/profile')
  await expect(name).toHaveValue('Unsaved profile')
  await page.getByRole('button', { name: 'Interface and region' }).click()
  await leave.getByRole('button', { name: 'Leave without saving' }).click()
  await expect(page).toHaveURL('/crm/preferences')
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeVisible()
  await page.goBack()
  await expect(name).toHaveValue(iam.profile.name)
})

test('a search within General reveals language and retains unsaved preview sizes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.goto('/crm/general')
  const customize = page.getByRole('button', { name: 'Customize appearance' })
  await customize.click()
  await page.getByRole('tab', { name: 'Menu', exact: true }).click()
  const width = page.getByRole('slider', { name: 'Sidebar width' })
  await width.press('ArrowRight')
  const size = await width.inputValue()
  await expect(page.getByRole('button', { name: 'Save appearance' })).toBeEnabled()
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await page.getByRole('combobox', { name: 'Global search' }).fill('language')
  await suggestions.getByRole('option', { name: /Interface language.*CRM settings.*General/ }).click()
  const language = page.getByRole('combobox', { name: 'Interface language' })
  await expect(language).toBeInViewport()
  await language.click()
  await page.getByRole('option', { name: /English/ }).click()
  await customize.click()
  await expect(width).toHaveValue(size)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(language).not.toContainText('English')
})

test('search opens nested appearance tabs and scrolls to the chosen size without changing it', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.setViewportSize({ width: 980, height: 360 })
  await page.goto('/crm/profile')
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await page.getByRole('combobox', { name: 'Global search' }).fill('menu item spacing')
  const result = suggestions.getByRole('option', { name: /Menu item spacing.*Personal settings.*Sizes.*Menu/ })
  await expect(result).toBeVisible()
  await result.click()
  await expect(page.getByRole('tab', { name: 'Sizes, px', selected: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Menu', selected: true })).toBeVisible()
  // Base UI's accessible range input is clipped inside the visible thumb.
  const slider = page.getByRole('slider', { name: 'Menu item spacing' })
  await expect(page.locator('[data-slot=slider-thumb]').filter({ has: slider })).toBeInViewport({ ratio: 1 })
  const highlighted = page.locator('[data-crm-highlight]')
  await expect(highlighted).toHaveCount(1)
  await expect(highlighted.getByRole('slider')).toHaveAccessibleName('Menu item spacing')
  await expect(highlighted).toHaveCSS('box-shadow', /inset/, { pseudo: 'before' })
  await expect(highlighted).toHaveCount(0)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('button', { name: 'Customize appearance' })).toBeVisible()
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(0)
})

test('an authorized settings reader opens the object archive and tag catalog directly', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { metadata: ['read'], catalogs: ['read'] },
  } }))
  await page.route('**/api/web/admin/metadata**', route => route.fulfill({ json: {
    revision: 'a'.repeat(64), relationTargets: [], fieldTypes: [],
    objects: [savedDealEntry({ settings: { label: 'Contract', archived: true } })],
  } }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: [{ key: 'repeat', label: 'Returning', color: 'neutral', active: true }],
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.goto('/crm/profile')
  const start = page.getByRole('combobox', { name: 'Global search' })
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await start.fill('Archived')
  const archive = suggestions.getByRole('option', { name: /Archived.*Objects/ })
  await expect(archive).toBeVisible()
  await archive.click()
  await expect(page.getByRole('tab', { name: 'Archived', selected: true })).toBeVisible()
  await expect(page.getByRole('row', { name: /Contract/ })).toBeVisible()
  await expect(page.locator('[data-crm-highlight]').getByRole('tab', { selected: true })).toHaveAccessibleName('Archived')
  await start.fill('Tags')
  await suggestions.getByRole('option', { name: /Tags.*Catalogs/ }).click()
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Value', exact: true })).toHaveAttribute('readonly')
  await expect(page.getByRole('dialog').locator('[data-crm-highlight]')).toContainText('List name')
})

test('local settings remain searchable during a slow or failed record lookup and retry restores both groups', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let fail!: () => void
  let attempt = 0
  const pending = new Promise<void>(resolve => { fail = resolve })
  await page.route('**/api/web/search', async route => {
    if (++attempt === 1) {
      await pending
      return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    }
    return route.fulfill({ json: { items: [{ object: 'Order', row: { id, version: 1, values: { name: 'Time zone support' } } }] } })
  })
  await page.goto('/crm/profile')
  const suggestions = page.getByRole('listbox', { name: 'Search' })
  await page.getByRole('combobox', { name: 'Global search' }).fill('time zone')
  const setting = suggestions.getByRole('option', { name: /Time zone.*Personal settings/ })
  await expect(setting).toBeVisible()
  await expect(suggestions.getByRole('option', { name: /Show all/ })).toHaveCount(0)
  fail()
  const retry = page.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  await expect(setting).toBeVisible()
  await retry.click()
  await expect(suggestions.getByRole('option', { name: /Show all.*2/ })).toBeVisible()
  await expect(setting).toBeVisible()
})

test('Russian settings search preserves an unsubmitted CRM default on cancellation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { locale: 'ru' }
  iam.canManageTheme = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { timeZone: 'Asia/Tokyo' } },
    personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [], totals: { records: 0, tasks: 0 } } }))
  await page.goto('/crm/general')
  const shared = page.getByRole('combobox', { name: 'Часовой пояс CRM' })
  await shared.fill('Moscow')
  await page.getByRole('option', { name: 'Europe/Moscow', exact: true }).click()
  const search = page.getByRole('listbox', { name: 'Поиск' })
  await page.getByRole('combobox', { name: 'Глобальный поиск' }).fill('ЧАСОВОЙ ПОЯС')
  const group = search.getByRole('group', { name: 'Настройки' })
  await expect(group.getByRole('option', { name: /Часовой пояс CRM.*Настройки CRM.*Общие/ })).toBeVisible()
  await group.getByRole('option', { name: /Часовой пояс.*Личные настройки.*Интерфейс и регион/ }).click()
  const confirmation = page.getByRole('alertdialog')
  await expect(confirmation).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(confirmation).toHaveCount(0)
  await expect(page).toHaveURL('/crm/general')
  await expect(shared).toHaveValue('Europe/Moscow')
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(0)
})
