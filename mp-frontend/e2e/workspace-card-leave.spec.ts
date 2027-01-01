import type { Page, Route } from '@playwright/test'
import { expect, test } from './iam'
import { actions, columnWorkspace, fields, id, orderCardModes, schema, setupWorkspace } from './workspace-fixture'

setupWorkspace()

const second = '07bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
const person = '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
const path = '/api/web/records/Order/' + id
const one = {
  type: 'relation', multiple: false, create: true, update: true, relation: 'one', targets: ['Person'],
  attributes: [
    { key: 'ownerId', role: 'id', kind: 'uuid', sortable: false },
    { key: 'ownerName', role: 'name', kind: 'text', sortable: false },
  ],
}
const many = { ...one, type: 'relation_many', multiple: true, relation: 'many', attributes: [
  { key: 'peopleIds', role: 'id', kind: 'json', sortable: false },
  { key: 'peopleNames', role: 'name', kind: 'json', sortable: false },
] }

type Mode = 'table' | 'list' | 'dialog'

async function showOrders(page: Page, mode: Mode = 'table') {
  const first = { id, version: 1, values: {
    name: 'First', stage: 'new', ownerId: person, ownerName: 'Alex',
    people: [{ id: person, name: 'Alex', canOpen: true }],
  }, relationAccess: { owner: { canOpen: true } } }
  const next = { id: second, version: 1, values: { name: 'Second', stage: 'new' } }
  const records = [first, next, { ...next, id: '07bd98a1-2db0-4b54-a757-b7afbc4eeb0b', values: { ...next.values, name: 'Third' } }]
  const rows = [...records]
  if (mode === 'dialog') await orderCardModes(page, { openCard: 'dialog' })
  const view = '657f9716-cea3-49f6-80c9-08cd9a8200eb'
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: view, name: 'New orders', scope: 'personal', version: 1, editable: true,
      filter: { field: 'stage', op: 'eq', value: 'new' } }],
    preferences: { version: 1, defaultId: view, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  if (mode === 'list') await columnWorkspace(page, {}, { 'recordViews.Order': { tabs: { [view]: { mode: 'list' } } } })
  const model = { ...schema, fields: { ...fields, name: { ...fields.name,
    settings: { ...fields.name.settings, required: true } }, owner: one, people: many } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Person/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Order/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: records.map(({ id, version }) => ({ id, version, actions })),
  } }))
  let refresh!: () => void
  let revoke!: () => void
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    let cursor = 0
    let record: string | undefined
    function send() {
      const items = record ? records.filter(row => row.id === record) : rows
      socket.send(JSON.stringify({ type: cursor ? 'update' : 'ready', cursor: ++cursor, selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    }
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if (!body.query) return
      record ??= body.id
      if (!record) refresh = send
      else revoke = () => socket.send(JSON.stringify({ type: 'revoked' }))
      selection++
      send()
    })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('tab', { name: 'New orders', selected: true })).toBeVisible()
  // While the combobox is open Base UI hides other accessible names.
  // Click the visible controls without dismissing the popup first.
  const row = (name: string) => page.locator(mode === 'list' ? 'li[data-record] [data-record-title]' : 'table a')
    .filter({ hasText: name })
  await expect(row('First')).toBeVisible()
  const card = page.getByRole(mode === 'dialog' ? 'dialog' : 'region', { name: 'Record', exact: true })
  const title = card.getByRole('textbox', { name: 'Subject' })
  const close = page.locator('[data-card-canvas] > header button[aria-label=Close]')
  return { card, title, close, row, first, next, revoke: () => revoke(), hideSecond() {
    rows.splice(1, 1)
    refresh()
  }, reorder() {
    rows.push(rows.splice(1, 1)[0])
    refresh()
  } }
}

async function openOrders(page: Page, mode: Mode = 'table') {
  const orders = await showOrders(page, mode)
  await orders.row('First').click()
  await expect(orders.title).toHaveValue('First')
  if (mode !== 'dialog') await expect(page.locator('[data-record-panel]')).toHaveCSS('transform', 'none')
  return orders
}

test('switches table records in place during the opening transition', async ({ page }) => {
  const { row, title } = await showOrders(page)
  // Activate the next row in the same browser turn as the first click,
  // before the router can finish the transition on a fast machine.
  await row('Second').evaluate((link: HTMLAnchorElement) => {
    document.addEventListener('click', () => queueMicrotask(() => link.click()), { once: true })
  })
  await row('First').click()
  await expect(page).toHaveURL('/crm/Order/record/' + second)
  await expect(title).toHaveValue('Second')
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
})

test('switching rows keeps the return destination of a direct record URL', async ({ page }) => {
  const { row, title } = await showOrders(page)
  await page.goto('/crm/Order/record/' + id)
  await expect(title).toHaveValue('First')
  await row('Second').click()
  await expect(title).toHaveValue('Second')
  await expect(page).toHaveURL('/crm/Order/record/' + second)
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
})

const edits = {
  title: { version: 1, values: { name: 'Updated' } },
  owner: { version: 1, values: { ownerId: null } },
  people: { version: 1, add: [], remove: [{ object: 'Person', id: person }] },
}
async function holdFirstSave(page: Page, respond: (route: Route) => Promise<void>) {
  const changes: unknown[] = []
  let release!: () => void
  const delay = new Promise<void>(resolve => { release = resolve })
  await page.route('**' + path + '{,/relations/people/delta}', async route => {
    changes.push(route.request().postDataJSON())
    if (changes.length > 1) return route.fallback()
    await delay
    await respond(route)
  })
  return { changes, release }
}

for (const field of ['title', 'owner', 'people'] as const) {
  for (const destination of ['close', 'table', 'list'] as const) {
    test('one click on ' + destination + ' waits for a slow ' + field + ' save', async ({ page }) => {
      const { card, title, close, row, first, reorder } = await openOrders(page, destination === 'list' ? 'list' : 'table')
      const updated = field === 'people' ? { people: [] } : field === 'owner' ? { ownerId: null, ownerName: null } : edits.title.values
      const { changes, release } = await holdFirstSave(page, route => route.fulfill({ json: {
        ...first, version: 2, values: { ...first.values, ...updated },
      } }))
      if (field === 'title') await title.fill('Updated')
      else {
        const relation = card.locator('[data-placement=' + field + ']')
        const clear = relation.getByRole('button', { name: /Clear|Remove Alex/ })
        await expect(clear).toBeVisible()
        await clear.click()
        await expect(relation.getByRole('combobox')).toBeFocused()
      }
      expect(changes).toEqual([])
      try {
        await (destination === 'close' ? close : row('Second')).click()
        await expect.poll(() => changes).toEqual([edits[field]])
        await expect(card).toBeVisible()
        await expect(page).toHaveURL('/crm/Order/record/' + id)
        if (destination !== 'close') {
          await row('Third').click()
          await close.click()
          reorder()
          await expect.poll(async () => (await row('Third').boundingBox())!.y < (await row('Second').boundingBox())!.y).toBe(true)
        }
      } finally {
        release()
      }
      if (destination === 'close') await expect(card).toBeHidden()
      else {
        await expect(title).toHaveValue('Second')
        await expect(page).toHaveURL('/crm/Order/record/' + second)
        await page.goBack()
        await expect(page).toHaveURL('/crm/Order')
        await expect(page.getByRole('tab', { name: 'New orders', selected: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Filters' })).toHaveAccessibleDescription('Filter applied')
      }
      expect(changes).toHaveLength(1)
    })
  }
}

test('the selected table record can leave the live window while saving', async ({ page }) => {
  const { title, row, hideSecond } = await openOrders(page)
  const { changes, release } = await holdFirstSave(page, route => route.fallback())
  await title.fill('Updated')
  try {
    await row('Second').click()
    await expect.poll(() => changes).toEqual([edits.title])
    hideSecond()
    await expect(row('Second')).toHaveCount(0)
  } finally {
    release()
  }
  await expect(page).toHaveURL('/crm/Order/record/' + second)
  await expect(title).toHaveValue('Second')
  expect(changes).toHaveLength(1)
})

test('local rejection cancels the original close, even after correction', async ({ page }) => {
  const { title, card, close } = await openOrders(page)
  const changes: unknown[] = []
  await page.route('**' + path, route => {
    changes.push(route.request().postDataJSON())
    return route.fallback()
  })
  await title.fill('')
  await close.click()
  const field = card.locator('[data-card-title]')
  await expect(field.getByRole('alert')).toContainText('Fill in this field')
  await expect(field.locator('[data-field-help=issue]')).toBeVisible()
  await expect(title).toHaveValue('')
  expect(changes).toEqual([])
  await expect(title).toBeEditable()
  await title.fill('Updated')
  await title.press('Enter')
  await expect.poll(() => changes).toEqual([edits.title])
  await expect(field.getByRole('alert')).toHaveCount(0)
  await expect(title).toHaveValue('Updated')
  await expect(card).toBeVisible()
})

for (const [status, message] of [
  [400, 'Fill in this field'], [403, 'You do not have permission for this action'], [409, 'The data has changed. Check the latest version before trying again.'], [500, 'Service unavailable. Check the result when the service recovers.'],
] as const) {
  test('a rejected save (' + status + ') drops the requested row and keeps the input', async ({ page }) => {
    const { title, card, row } = await openOrders(page)
    const json = status === 400 ? { error: 'validation_failed',
      issues: [{ object: 'Order', id, field: 'name', code: 'required', severity: 'error' }],
    } : { error: status === 403 ? 'forbidden' : status === 409 ? 'conflict' : 'internal' }
    const { changes, release } = await holdFirstSave(page, route => route.fulfill({ status, json }))
    await title.fill('Rejected')
    try {
      await row('Second').click()
      await expect.poll(() => changes).toEqual([{ version: 1, values: { name: 'Rejected' } }])
    } finally {
      release()
    }
    const heading = card.locator('[data-card-title]')
    if (status === 400) {
      await expect(heading.getByRole('alert')).toContainText(message)
      await expect(heading.locator('[data-field-help=issue]')).toBeVisible()
    } else {
      await expect(heading.locator('[data-field-help=warning]')).toHaveAccessibleName(message)
      await expect(heading.locator('[data-field-help=issue]')).toHaveCount(0)
      await expect(title).not.toHaveAttribute('aria-invalid', 'true')
    }
    await expect(title).toHaveValue('Rejected')
    await expect(title).toBeEditable()
    if (status !== 400) {
      // A conflict, lost authority or uncertain write retires this queue.
      // Confirm a fresh read before deliberately reapplying the edit.
      const refresh = card.getByRole('button', { name: 'Refresh', exact: true })
      await expect(refresh).toBeVisible()
      await refresh.click()
      const prompt = page.getByRole('alertdialog', { name: 'Leave without saving changes?' })
      await prompt.getByRole('button', { name: 'Leave without saving' }).click()
      await expect(title).toHaveValue('First')
      expect(changes).toHaveLength(1)
    }
    await title.fill('Updated')
    const corrected = page.waitForResponse('**' + path)
    await title.press('Enter')
    expect((await corrected).status()).toBe(200)
    await expect(title).toHaveValue('Updated')
    await expect(card.locator('[data-card-title] [data-field-help=issue]')).toHaveCount(0)
    await expect(page).toHaveURL('/crm/Order/record/' + id)
    expect(changes).toHaveLength(2)
    await page.goBack()
    await expect(page).toHaveURL('/crm/Order')
  })
}

for (const destination of ['dialog', 'neighbor', 'suggestion'] as const) {
  test(destination + ' navigation waits for the save and preserves the source', async ({ page }) => {
    const { title, card, close, next, reorder } = await openOrders(page, destination === 'dialog' ? 'dialog' : 'table')
    const { changes, release } = await holdFirstSave(page, route => route.fallback())
    await title.fill('Updated')
    try {
      if (destination === 'dialog') await close.click()
      else if (destination === 'neighbor') {
        await card.getByRole('button', { name: 'Next record' }).click()
        reorder()
      } else {
        await page.route('**/api/web/search', route => route.fulfill({ json: { totals: { records: 1, tasks: 0 }, items: [{ object: 'Order', row: next }] } }))
        const input = page.getByRole('combobox', { name: 'Global search' })
        await input.fill('Sec')
        await expect(page.getByRole('option', { name: /Second/ })).toBeVisible()
        await input.press('ArrowDown')
        await input.press('Enter')
      }
      await expect.poll(() => changes).toEqual([edits.title])
      await expect(page).toHaveURL('/crm/Order/record/' + id)
    } finally {
      release()
    }
    if (destination === 'dialog') {
      await expect(card).toBeHidden()
      await expect(page).toHaveURL('/crm/Order')
      await page.goForward()
      await expect(page).toHaveURL('/crm/Order/record/' + id)
      await expect(card).toBeVisible()
    } else {
      await expect(page).toHaveURL('/crm/Order/record/' + second)
      if (destination === 'suggestion') {
        await page.goBack()
        await expect(page).toHaveURL('/crm/Order/record/' + id)
        await expect(title).toHaveValue('Updated')
      }
    }
    expect(changes).toHaveLength(1)
  })
}

test('reloading while focused leaves the record and draft collection untouched', async ({ page }) => {
  const { title } = await openOrders(page)
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() === 'PATCH' || request.url().includes('/drafts')) writes.push(request.url())
  })
  await title.fill('Never submitted')
  await expect(title).toBeFocused()
  await page.reload()
  await expect(title).toHaveValue('First')
  expect(writes).toEqual([])
})

for (const early of [true, false]) test('a minimal receipt confirms a revoked card save, early revocation: ' + early, async ({ page }) => {
  const { title, card, revoke } = await openOrders(page)
  const writes: { key: string; body: unknown }[] = []
  let checks = 0
  await page.route('**/api/web/records/Order/capabilities', route => {
    if (route.request().postDataJSON().ids.includes(id)) checks++
    return route.fulfill({ json: { revision: 'r', items: [] } })
  })
  await page.route('**' + path, async route => {
    const req = route.request()
    expect(req.method()).toBe('PATCH')
    writes.push({ key: req.headers()['idempotency-key'], body: req.postDataJSON() })
    if (writes.length === 1) return route.abort()
    expect(req.headers().prefer).toBe('return=minimal')
    if (early) {
      revoke()
      await expect(card).toHaveCount(0)
    }
    return route.fulfill({ status: 204, headers: { 'Preference-Applied': 'return=minimal' } })
  })
  await title.fill('Accepted')
  await title.press('Enter')
  await expect(page.getByText(/Changes saved/)).toBeVisible()
  await expect(page).toHaveURL('/crm/Order')
  await expect(card).toHaveCount(0)
  // Live revocation may refresh the workspace before the receipt arrives.
  if (early) expect(checks).toBeLessThanOrEqual(1)
  else expect(checks).toBe(1)
  expect(writes).toEqual([{ key: expect.any(String), body: { version: 1, values: { name: 'Accepted' } } }, writes[0]])
})

test('an administrator without delegated grants leaves missing objects, records and trash sections on direct visits and reload', async ({ page }) => {
  const reads: string[] = []
  page.on('request', request => {
    if (request.url().includes('/records/Removed/')) reads.push(request.url())
  })
  await page.route('**/api/web/trash', route => route.fulfill({ json: { items: [] } }))
  for (const path of ['Removed', 'Removed/record/' + id, 'trash/Removed']) {
    await page.goto('/crm/' + path)
    await expect(page).toHaveURL('/crm/' + (path.startsWith('trash') ? 'trash' : 'Order'))
    await expect(page.getByText(/Opened /)).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { level: 1 })).toBeAttached()
    await expect(page).toHaveURL('/crm/' + (path.startsWith('trash') ? 'trash' : 'Order'))
  }
  expect(reads).toEqual([])
})

for (const back of [false, true]) test('deleting a linked card skips duplicate parents on ' + (back ? 'Back' : 'Close'), async ({ page }) => {
  const rows = [id, second, person].map((id, index, ids) => ({
    id, version: 1, values: { name: 'Order ' + index, ownerId: ids[index + 1], ownerName: 'Next ' + (index + 1) },
    relationAccess: { owner: { canOpen: index < 2 } },
  }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, owner: { ...one, targets: ['Order'] } },
  } }))
  await page.route('**/api/web/records/Order/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: rows.filter(row => route.request().postDataJSON().ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions })),
  } }))
  const requests: string[] = []
  const closed: string[] = []
  await page.routeWebSocket('**/api/web/live', socket => {
    let record: string | undefined
    let selection = 0
    socket.onClose(() => { if (record) closed.push(record) })
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if (!body.query) return
      if (body.id) requests.push(body.id)
      record ??= body.id
      const items = record ? rows.filter(row => row.id === record) : rows
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/records/Order/' + person + '/lifecycle-preview', route =>
    route.fulfill({ json: { total: 1, counts: { Order: 1 } } }))
  await page.route('**/api/web/records/Order/' + person + '?version=1', route => route.fulfill({ status: 204 }))
  await page.goto('/crm/Order/record/' + id)
  await page.getByRole('link', { name: 'Next 1' }).click()
  await page.getByRole('link', { name: 'Next 2' }).click()
  await expect(page).toHaveURL('/crm/Order/record/' + person)
  const card = page.getByRole('dialog', { name: 'Record', exact: true })
  await expect(card.getByRole('textbox', { name: 'Subject' })).toHaveValue('Order 2')
  await card.getByRole('button', { name: 'Record actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order/record/' + second)
  await expect.poll(() => closed).toContain(person)
  if (back) await page.goBack()
  else await page.locator('[data-card-canvas] > header button[aria-label=Close]').last().click()
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await expect.poll(() => closed).toContain(second)
  expect(requests.filter(record => record === person)).toHaveLength(1)
})
