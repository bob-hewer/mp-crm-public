import { routeLive, type LiveStream } from './live-route'
import { expect, test } from './iam'
import { expectDanger } from './danger'
import type { Locator, Page } from '@playwright/test'
import {
  actions, columnWorkspace, expectColumns, expectListFit, fields, id, schema, scrollAndPaint, steps, setupWorkspace,
} from './workspace-fixture'

setupWorkspace()

async function filterView(page: Page, text: string) {
  const bar = page.getByRole('group', { name: 'Filters and search' })
  await bar.getByRole('button', { name: 'Search', exact: true }).click()
  const input = bar.getByRole('textbox', { name: 'Search', exact: true })
  await input.fill(text)
  await input.press('Tab')
  await expect(input).toHaveValue(text)
}

async function expectViewMenuOrigin(menu: Locator, trigger: { x: number; y: number; width: number; height: number }) {
  await expect(menu).toHaveAttribute('data-align', 'start')
  await expect(menu).toHaveAttribute('data-side', 'bottom')
  await expect(menu).toHaveCSS('border-radius', '18px')
  expect(trigger).toMatchObject({ width: 32, height: 32 })
  // The 36px opening circle is centered on the 32px tab button.
  const popup = (await menu.boundingBox())!
  expect(popup.x + 18).toBeCloseTo(trigger.x + trigger.width / 2, 0)
  expect(popup.y + 18).toBeCloseTo(trigger.y + trigger.height / 2, 0)
  expect(popup.height).toBeGreaterThan(trigger.height)
}

test('the view menu filters and restores columns without losing personal widths or pinning', async ({ page, iam }) => {
  iam.preferences = { mode: 'light' }
  const personal = { 'recordViews.Order': { columnLayouts: { table: [
    { field: 'name', width: 213, pinned: 'left' }, { field: 'stage', width: 251 },
  ] } } }
  const snapshot = await columnWorkspace(page, {}, personal)
  await page.goto('/crm/Order')
  const subject = page.getByRole('columnheader', { name: /Subject/ })
  await expect(subject).toHaveCSS('position', 'sticky')
  const width = (await subject.boundingBox())!.width
  await page.getByRole('tab', { name: 'Table' }).hover()
  const options = page.getByRole('button', { name: 'View options' })
  await expect(options).toHaveCSS('height', '32px')
  const origin = await options.boundingBox()
  const [restingColor, popupColor] = await options.evaluate(button => {
    const style = getComputedStyle(button)
    return ['--secondary', '--popover'].map(token => style.getPropertyValue(token).trim())
  })
  await expect(options).toHaveCSS('background-color', restingColor)
  await options.hover()
  await expect(options).toHaveCSS('background-color', popupColor)
  await options.click()
  const menu = page.locator('[data-expanding-menu=vertical]')
  await expect(menu).toHaveCSS('animation-name', 'menu-unfold')
  expect(await options.boundingBox()).toEqual(origin)
  await expectViewMenuOrigin(menu, origin!)
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const popup = page.locator('[data-visible-fields]')
  const surfaceColor = await menu.evaluate(node => getComputedStyle(node).backgroundColor)
  expect(surfaceColor).toBe(popupColor)
  expect(surfaceColor).not.toBe('rgba(0, 0, 0, 0)')
  await expect(popup).toHaveCSS('background-color', surfaceColor)
  const rows = menu.locator('[role^=menuitem]')
  expect(await rows.count()).toBeGreaterThan(1)
  expect(await rows.evaluateAll(items => [...new Set(items.map(item => item.clientHeight))])).toEqual([32])
  await expect(popup.locator('[data-field-key]').first()).toHaveCSS('height', '32px')
  const search = popup.getByRole('textbox')
  const name = popup.getByRole('button', { name: 'Subject', exact: true })
  const stage = popup.getByRole('button', { name: 'Stage', exact: true })
  await search.fill('subj')
  await expect(stage).toHaveCount(0)
  await name.click()
  await expect(subject).toHaveCount(0)
  await expect(name).toHaveAttribute('aria-pressed', 'false')
  await search.clear()
  await expect(stage).toBeDisabled()
  await expect(popup.locator('[data-field-key]').first()).toHaveText('Stage')
  expect(snapshot.workspace.values).toEqual({ 'recordViews.Order': { tabs: { table: { visibleFields: ['stage'] } } } })
  await name.click()
  await expect(name).toHaveAttribute('aria-pressed', 'true')
  await expect(subject).toHaveCSS('position', 'sticky')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(subject).toHaveCSS('position', 'sticky')
  expect((await subject.boundingBox())!.width).toBe(width)
  expect(snapshot.personal.values).toEqual(personal)
  expect(snapshot.workspace.values).toEqual({ 'recordViews.Order': { tabs: { table: { visibleFields: ['name', 'stage'] } } } })
})

test('save columns, favorite and select the default view, then delete it', async ({ page }) => {
  const snapshot = await columnWorkspace(page)
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  let stored: object | undefined
  let preferences: { version: number; favorites: string[]; defaultId?: string } = { version: 0, favorites: [] }
  await page.route('**/api/web/records/Order/views**', async route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: stored ? [stored] : [], preferences, canCreatePersonal: true, canCreateShared: false,
    } })
    if (req.method() === 'POST') {
      expect(req.postDataJSON()).toEqual({ name: 'Table 2', scope: 'personal' })
      stored = { ...req.postDataJSON(), version: 1, id: viewId, editable: true }
      return route.fulfill({ status: 201, json: stored })
    }
    if (req.method() === 'PUT') {
      expect(req.url()).toContain('/views/preferences')
      const data = req.postDataJSON()
      expect(data.version).toBe(preferences.version)
      expect(data.favorites).toEqual([viewId])
      preferences = { ...data, version: data.version + 1 }
      return route.fulfill({ json: preferences })
    }
    expect(req.method()).toBe('DELETE')
    expect(req.url()).toContain('/views/' + viewId + '?version=1')
    stored = undefined
    preferences = { version: 3, favorites: [] }
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'Table' }).hover()
  const menu = page.getByRole('button', { name: 'View options' })
  await menu.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Stage' }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
  expect(snapshot.workspace.values).toEqual({ 'recordViews.Order': { tabs: { table: { visibleFields: ['name'] } } } })
  await page.getByRole('tab', { name: 'Table' }).hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Table', exact: true }).click()
  const saved = page.getByRole('tab', { name: 'Table 2' })
  await expect(saved).toHaveAttribute('aria-selected', 'true')
  await menu.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Stage' }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
  // Restoring Stage on the built-in tab must leave the named view alone.
  await page.getByRole('tab', { name: 'Table', exact: true }).click()
  await page.getByRole('tab', { name: 'Table', exact: true }).hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Stage' }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toBeVisible()
  await saved.click()
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
  await saved.hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Add to favorite views' }).click()
  await expect.poll(() => preferences.version).toBe(1)
  await saved.hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Set as default' }).click()
  await expect.poll(() => preferences.defaultId).toBe(viewId)
  await page.reload()
  await expect(saved).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toHaveCount(0)
  await saved.hover()
  await menu.click()
  const remove = page.getByRole('menuitem', { name: 'Delete view' })
  await expectDanger(remove)
  await remove.press('Enter')
  const confirm = page.getByRole('button', { name: 'Delete view' })
  await expectDanger(confirm, 'background-color')
  await confirm.click()
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
  await expect(saved).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Table' })).toHaveAttribute('aria-selected', 'true')
})

test('names stay visible while the amount is available only on an owned row and its card', async ({ page }) => {
  const amount = { type: 'currency', multiple: false, create: true, update: true, settings: { label: 'Amount' },
    attributes: [
      { key: 'amountValue', role: 'value', kind: 'decimal', sortable: true, operators: ['eq'] },
      { key: 'amountCurrency', role: 'currency', kind: 'text', sortable: true, operators: ['eq'] },
    ] }
  const rows = [
    { id, version: 1, values: { name: 'My order', amountValue: '5.25', amountCurrency: 'USD' } },
    { id: '95e42062-6aa6-4f4b-88be-bb32837def93', version: 1, values: { name: 'Other order' } },
  ]
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { name: fields.name, amount },
  } }))
  await page.route('**/api/web/records/Order/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: route.request().postDataJSON().ids.map((id: string) => ({ id, version: 1, actions })),
  } }))
  await routeLive(page, ws => {
    let selection = 0
    let record: string | undefined
    ws.onMessage(message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      record ??= body.id
      const items = rows.filter(row => !record || record === row.id)
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('row', { name: /My order/ })).toContainText('5.25')
  const other = page.getByRole('row', { name: /Other order/ })
  await expect(other).toBeVisible()
  await expect(other).not.toContainText(/5\.25|USD/)
  const card = page.getByRole('region', { name: 'Record' })
  const price = card.getByRole('textbox', { name: 'Amount' })
  for (const row of rows) {
    await page.getByRole('link', { name: row.values.name }).click()
    await expect(card.getByRole('textbox', { name: 'Subject' })).toHaveValue(row.values.name)
    await expect(page.locator('[data-record-panel]')).toHaveCSS('transform', 'none')
    if (row.id === id) await expect(price).toHaveValue('5.25')
    else {
      await expect(price).toHaveCount(0)
      await expect(card).not.toContainText(/5\.25|USD/)
    }
    await card.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.locator('[data-record-panel]')).toHaveCount(0)
  }
})

test('table totals use the complete filtered search and refresh outside the live window', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  const filter = { field: 'stage', op: 'eq', value: 'new' }
  const amount = { type: 'currency', multiple: false, create: true, update: true,
    settings: { label: 'Price', currency: 'EUR' },
    attributes: [{ key: 'amountValue', role: 'value', kind: 'decimal', sortable: true, operators: ['eq'] }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, amount } } }))
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: viewId, name: 'Prices', editable: true, scope: 'personal', version: 1, filter }],
    preferences: { version: 1, defaultId: viewId, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  // Existing aggregate preferences keep working after the column dialog is retired.
  const snapshot = await columnWorkspace(page, {}, {
    'recordViews.Order': { tabs: { [viewId]: { totals: { amount: 'sum' } } } },
  })
  let push: LiveStream | undefined
  let cursor = 17
  let current = '9007199254740993.125'
  const requests: object[] = []
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query, after } = JSON.parse(String(message))
      if (!query) {
        push = ws
        ws.send(JSON.stringify({ type: 'ready', cursor: after }))
        return
      }
      const row = { id, version: 1, values: { name: 'First', stage: 'new', amountValue: '12' } }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor, selection: ++selection,
        page: { items: [row], order: [id], total: 7000, nextCursor: 'another' } }))
    })
  })
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    return route.fulfill({ json: {
      scope: { revision: 'r', acl: 2, objects: ['Order'], cursor },
      groups: [{ keys: [], values: [current], drilldown: body.query }],
    } })
  })
  await page.goto('/crm/Order')
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  requests.length = 0
  await filterView(page, 'First')
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  const totals = page.getByRole('rowgroup', { name: 'Totals for all matching records' })
  await expect(totals).toHaveAttribute('data-slot', 'table-footer')
  await expect(totals).toContainText('Sum · 9,007,199,254,740,993.125 EUR')
  const body = { kind: 'metric', object: 'Order', query: { filter, search: 'First' }, measures: [{ field: 'amountValue', op: 'sum' }] }
  await expect.poll(() => !!push).toBe(true)
  expect(requests.length).toBeGreaterThan(0)
  requests.forEach(request => expect(request).toEqual(body))
  const reads = requests.length
  current = '63.8'
  push!.send(JSON.stringify({ type: 'update', cursor: ++cursor, changes: [{ object: 'Order' }] }))
  await expect(totals).toContainText('Sum · 63.8 EUR')
  expect(requests.length).toBeGreaterThan(reads)
  expect(requests.at(-1)).toEqual(body)
  expect(snapshot.personal.revision).toBe(2)
  await page.reload()
  await expect(totals).toContainText('Sum · 63.8 EUR')
  expect(requests.at(-1)).toEqual({ ...body, query: { filter } })
})

async function editableTable(page: Page, defaults: Record<string, unknown> = {}) {
  await page.setViewportSize({ width: 2200, height: 900 })
  const values = { name: 'First', memo: 'Original', unitsValue: 124, stage: 'new', email: 'mail@example.org',
    phone: '+12025550129', url: 'http://example.org', decimal: '10.05', duration: 3600 }
  const row = { id, version: 1, values }
  const editable = (key: string, type = 'short_text') => ({ ...fields.name, type, settings: { label: key },
    attributes: [{ ...fields.name.attributes[0], key }] })
  const columns = { ...fields, memo: editable('memo'), units: editable('unitsValue', 'integer'),
    email: editable('email', 'email'), url: editable('url', 'url'), decimal: editable('decimal', 'decimal'),
    duration: editable('duration', 'duration'),
    phone: { ...editable('phone', 'phone'), settings: { label: 'Phone', displayFormat: 'parentheses', defaultCountry: 'US' } } }
  await columnWorkspace(page, { ...defaults, 'recordViews.Order': { tabs: { table: {
    columns: Object.keys(columns).map(field => ({ field, width: 200 })),
  } } } })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: columns } }))
  let capabilities = 0
  let writable = true
  await page.route('**/api/web/records/Order/capabilities', route => {
    capabilities++
    return route.fulfill({ json: { revision: 'r', items: [{ id, version: row.version, actions: writable ? actions : ['read'] }] } })
  })
  let revoke!: () => void
  let push: () => void
  await routeLive(page, socket => {
    let count = 0
    push = () => socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: 1, cursor: ++count,
      page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    revoke = () => socket.send(JSON.stringify({ type: 'revoked' }))
    socket.onMessage(push)
  })
  const writes: unknown[] = []
  await page.route('**/api/web/records/Order/' + id, route => {
    const req = route.request()
    expect(req.method()).toBe('PATCH')
    writes.push(req.postDataJSON())
    Object.assign(values, req.postDataJSON().values)
    row.version++
    push()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  return { table, input: table.getByRole('textbox'), writes,
    publish(patch: Partial<typeof values>) {
      Object.assign(values, patch)
      row.version++
      push()
    },
    revoke: () => revoke(), capabilities: () => capabilities, deny: () => { writable = false } }
}

test('a live table highlights only a changed compound column and preserves focus, errors and cell size', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  const { table, input, publish } = await editableTable(page)
  const marked = table.locator('[data-crm-highlight]')
  const old = table.getByRole('cell', { name: '124' })
  await expect(old).toBeVisible()
  await expect(marked).toHaveCount(0)
  const size = await old.boundingBox()
  await table.getByRole('cell', { name: '10.05' }).dblclick()
  await input.fill('invalid')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  publish({ unitsValue: 125 })
  await expect(marked).toHaveText('125')
  await expect(marked).toHaveCSS('box-shadow', /inset/, { pseudo: 'before' })
  expect(await marked.evaluate(node => node.getAnimations().length)).toBe(0)
  expect(await marked.boundingBox()).toEqual(size)
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('invalid')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(marked).toHaveCount(0)
})

test('a second live edit restarts the table highlight and clears it without a page error', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const errors: Error[] = []
  page.on('pageerror', error => errors.push(error))
  const { table, publish } = await editableTable(page)
  await expect(table.getByRole('cell', { name: '124' })).toBeVisible()
  const marked = table.locator('[data-crm-highlight]')
  publish({ unitsValue: 125 })
  await expect(marked).toHaveText('125')
  const first = await marked.evaluateHandle(node => node.getAnimations({ subtree: true })[0])
  publish({ unitsValue: 126 })
  await expect(marked).toHaveText('126')
  expect(await first.evaluate(animation => animation.playState)).toBe('idle')
  await expect(marked).toHaveCount(0)
  expect(errors).toEqual([])
})

test('table mounts one inline input on demand, keeps cell metrics and writes only the edited attribute', async ({ page }) => {
  const { table, input, writes, capabilities, deny, publish } = await editableTable(page)
  const memo = table.getByRole('cell', { name: 'Original' })
  await table.getByRole('cell', { name: 'new', exact: true }).dblclick()
  await memo.click()
  await expect(input).toHaveCount(0)
  await expect.poll(capabilities).toBe(1)
  await expect(page).toHaveURL('/crm/Order')
  const metrics = (node: Locator) => node.evaluate(element => {
    const style = getComputedStyle(element)
    const cell = element.closest('td')!
    return [style.fontFamily, style.fontWeight, style.fontSize, style.lineHeight, style.color,
      element.getBoundingClientRect().x + parseFloat(style.paddingLeft), cell.offsetHeight, cell.offsetWidth]
  })
  const before = await metrics(memo)
  await memo.dblclick()
  await expect(input).toHaveCount(1)
  await expect(input).toBeFocused()
  await expect.poll(() => metrics(input)).toEqual(before)
  await input.fill('Cancelled')
  await input.press('Escape')
  await expect(memo).toBeVisible()
  expect(writes).toEqual([])
  await memo.press('F2')
  await expect(input).toHaveValue('Original')
  await input.fill('Updated')
  await input.press('Enter')
  await expect(table.getByRole('cell', { name: 'Updated' })).toBeVisible()
  expect(writes).toEqual([{ version: 1, values: { memo: 'Updated' } }])
  await expect(table.locator('[data-crm-highlight]')).toHaveCount(0, { timeout: 300 })
  await table.getByRole('cell', { name: '124' }).dblclick()
  await input.fill('not a number')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  expect(writes).toHaveLength(1)
  await input.fill('123')
  await table.getByRole('cell', { name: 'Updated' }).click()
  await expect(table.getByRole('cell', { name: '123' })).toBeVisible()
  expect(writes[1]).toEqual({ version: 2, values: { unitsValue: 123 } })
  await expect(table.locator('[data-crm-highlight]')).toHaveCount(0, { timeout: 300 })
  await expect.poll(capabilities).toBe(3)
  deny()
  publish({ memo: 'Restricted' })
  await table.getByRole('cell', { name: 'Restricted' }).dblclick()
  await expect.poll(capabilities).toBe(4)
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(input).toHaveCount(0)
  expect(writes).toHaveLength(2)
})

test('an inline write failure keeps a valid draft without marking it invalid', async ({ page }) => {
  const { table, input } = await editableTable(page)
  for (const status of [403, 503]) {
    await page.route('**/api/web/records/Order/' + id, route =>
      route.fulfill({ status, json: { error: status === 403 ? 'forbidden' : 'unavailable' } }), { times: 1 })
    await table.getByRole('cell', { name: 'Original' }).dblclick()
    await input.fill('Valid input')
    await input.press('Enter')
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(input).toHaveValue('Valid input')
    await expect(input).not.toHaveAttribute('aria-invalid', 'true')
    await input.press('Escape')
    await expect(page.getByRole('alert')).toHaveCount(0)
  }
})

test('rejected cell edits keep a single anchored explanation and the original row height', async ({ page }) => {
  const { table, input } = await editableTable(page)
  await page.route('**/api/web/records/Order/' + id, route => route.fulfill({ status: 400,
    json: { error: 'invalid_record', issues: ['required', 'invalid_value'].map(code => ({ object: 'Order', id, field: 'memo', code })) },
  }), { times: 1 })
  const row = table.getByRole('row').filter({ hasText: 'First' })
  const height = (await row.boundingBox())!.height
  await table.getByRole('cell', { name: 'Original' }).dblclick()
  await input.fill('Rejected')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveValue('Rejected')
  await expect(input).toBeFocused()
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toHaveCount(1)
  await expect(input).toHaveAccessibleDescription((await tooltip.innerText()).trim())
  expect((await row.boundingBox())!.height).toBe(height)
  await input.fill('Corrected')
  await expect(tooltip).toHaveCount(0)
  await input.press('Enter')
  await expect(table.getByRole('cell', { name: 'Corrected' })).toBeVisible()
})

test('inline table editing preserves the rendered text and saves canonical contact and numeric values', async ({ page }) => {
  const { table, input, writes } = await editableTable(page)
  const cases = [
    ['email', 'mail@example.org', 'sales@EXAMPLE.ORG', 'sales@example.org'],
    ['phone', '+1 (202) 555-0129', '(202) 555-0123', '+12025550123'],
    ['url', 'http://example.org', 'example.org/path', 'http://example.org/path'],
    ['decimal', '10.05', '3,14', '3.14'],
    ['duration', '3600', '120', 120],
    ['unitsValue', '124', '0', 0],
    ['memo', 'Original', 'Changed', 'Changed'],
  ] as const
  for (const [index, [key, shown, text, saved]] of cases.entries()) {
    const cell = table.getByRole('cell', { name: shown, exact: true })
    await cell.hover()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    // The native input can shift glyphs even when computed font and cell bounds match.
    // The floating row menu overlaps the last cell. Its shadow can change
    // on focus even though the text and the cell are identical.
    const options = { caret: 'hide', animations: 'disabled', style: `
      tbody td:last-child button[aria-haspopup=menu] { visibility: hidden !important; }
      td .control-frame:focus-within { outline-color: transparent !important; }
    ` } as const
    const before = await cell.screenshot(options)
    await cell.dblclick()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(shown)
    const active = table.getByRole('cell').filter({ has: page.getByRole('textbox') })
    // Focus adds its own ring. Check it before comparing the text pixels
    // and native input baseline against the unfocused readout.
    await expect(active.locator('.control-frame')).toHaveCSS('outline-style', 'solid')
    await expect(active.locator('.control-frame')).toHaveCSS('outline-width', '1px')
    const after = await active.screenshot(options)
    expect(after.equals(before), key).toBe(true)
    await input.fill(text)
    await input.press('Enter')
    await expect(input).toHaveCount(0)
    expect(writes[index]).toEqual({ version: index + 1, values: { [key]: saved } })
  }
})

test('inline table phone input falls back to the shared region for national numbers only', async ({ page }) => {
  const { table, input, writes } = await editableTable(page, { availableCountries: ['FR'], defaultCountry: 'FR' })
  await table.getByRole('cell', { name: '+1 (202) 555-0129' }).dblclick()
  await input.fill('0123456789')
  await input.press('Enter')
  await expect.poll(() => writes).toEqual([{ version: 1, values: { phone: '+33123456789' } }])
  await table.getByRole('cell', { name: '+33 (1) 23-45-67-89' }).dblclick()
  await input.fill('+44 (20) 7946 0958')
  await input.press('Enter')
  await expect.poll(() => writes.at(1)).toEqual({ version: 2, values: { phone: '+442079460958' } })
})

async function localeRecord(page: Page, key: string, field: object, values: Record<string, string>, defaults: object) {
  const row = { id, version: 1, values: { name: 'First', ...values } }
  const writes: unknown[] = []
  await columnWorkspace(page, { ...defaults,
    'recordViews.Order': { tabs: { table: { visibleFields: ['name', key] } } } })
  await page.route('**/api/web/records/Order/schema', route =>
    route.fulfill({ json: { ...schema, fields: { name: fields.name, [key]: field } } }))
  await page.route('**/api/web/records/Order/capabilities', route =>
    route.fulfill({ json: { revision: 'r', items: [{ id, version: row.version, actions }] } }))
  await routeLive(page, socket => {
    let count = 0
    socket.onMessage(message => {
      if ('field' in JSON.parse(String(message))) return
      socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/records/Order/' + id, route => {
    const body = route.request().postDataJSON()
    writes.push(body)
    row.version++
    Object.assign(row.values, body.values)
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order')
  return writes
}

test('a hidden phone region remains visible in the table and card and is detected on typing and paste', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const phone = { ...fields.name, type: 'phone', settings: { label: 'Mobile', displayFormat: 'compact', defaultCountry: 'RU' },
    attributes: [{ ...fields.name.attributes[0], key: 'mobile' }] }
  const writes = await localeRecord(page, 'mobile', phone, { mobile: '+33123456789' },
    { availableCountries: ['RU', 'DE'], defaultCountry: 'DE' })
  await expect(page.getByRole('cell', { name: '+33123456789' })).toBeVisible()
  await page.getByRole('link', { name: 'First' }).click()
  const card = page.locator('[data-record-panel]')
  const input = card.getByRole('textbox', { name: 'Mobile' })
  const country = card.getByRole('combobox', { name: 'Country' })
  await expect(input).toHaveValue('+33123456789')
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await title.fill('Updated')
  await title.press('Enter')
  await expect.poll(() => writes).toEqual([{ version: 1, values: { name: 'Updated' } }])
  await expect(input).toHaveValue('+33123456789')
  await input.click()
  await expect(country).toHaveAccessibleDescription('France +33')
  await country.click()
  await expect(page.getByRole('option')).toHaveText(['Russia +7', 'Germany +49'])
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('+33123456789')
  await input.click()
  await input.clear()
  await expect(input).toHaveValue('')
  await expect(input).toBeFocused()
  await input.pressSequentially('+77771234567')
  await expect(country).toHaveAccessibleDescription('Kazakhstan +7')
  await page.evaluate(() => navigator.clipboard.writeText('+44 (20) 7946 0958'))
  await page.keyboard.press('Control+v')
  await expect(country).toHaveText('+44')
  await expect(input).toHaveValue('20 7946 0958')
  await input.press('Enter')
  await expect.poll(() => writes.at(1)).toEqual({ version: 2, values: { mobile: '+442079460958' } })
})

test('a currency excluded from manual choices stays visible in the table and card during another edit', async ({ page }) => {
  const price = { ...fields.name, type: 'currency', settings: { label: 'Price', defaultCurrency: 'EUR' }, attributes: [
    { key: 'priceValue', role: 'value', kind: 'decimal', sortable: true },
    { key: 'priceCurrency', role: 'currency', kind: 'text', sortable: true },
  ] }
  const writes = await localeRecord(page, 'price', price, { priceValue: '13.50', priceCurrency: 'EUR' },
    { availableCurrencies: ['RUB', 'USD'], defaultCurrency: 'USD' })
  await expect(page.getByRole('cell', { name: '13.50 EUR' })).toBeVisible()
  await page.getByRole('link', { name: 'First' }).click()
  const card = page.locator('[data-record-panel]')
  const unit = card.getByRole('combobox', { name: 'Currency' })
  await expect(card.getByRole('textbox', { name: 'Price' })).toHaveValue('13.50')
  await expect(unit).toHaveText('€')
  await expect(unit).toHaveAccessibleDescription(/EUR/)
  await unit.click()
  await expect(page.getByRole('option')).toHaveCount(2)
  await expect(page.getByRole('option', { name: /EUR/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await title.fill('Updated')
  await title.press('Enter')
  await expect.poll(() => writes).toEqual([{ version: 1, values: { name: 'Updated' } }])
  await expect(card.getByRole('textbox', { name: 'Price' })).toHaveValue('13.50')
  await expect(unit).toHaveText('€')
})

test('docking a card keeps covered phone and URL cells in the live projection', async ({ page, iam }) => {
  iam.preferences = { mode: 'light' }
  await page.setViewportSize({ width: 1460, height: 900 })
  const values = { name: 'First', email: 'mail@example.org', integer: 123, phone: '+12025550129', url: 'https://example.org' }
  const columns = Object.keys(values).map(field => ({ field, width: 255 }))
  const custom = Object.fromEntries(columns.map(({ field }) => [field, {
    ...fields.name, type: field === 'name' ? 'short_text' : field, settings: { label: field },
    attributes: [{ ...fields.name.attributes[0], key: field }],
  }]))
  await columnWorkspace(page, { 'recordViews.Order': { tabs: { table: { columns } } } })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: custom, observeView: true } }))
  const views: string[] = []
  await page.route('**/api/web/records/Order/' + id + '/view', route => {
    expect(route.request().method()).toBe('POST')
    views.push(route.request().headers()['idempotency-key'])
    return route.fulfill({ status: 204 })
  })
  const projections: string[][] = []
  let release: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  await routeLive(page, socket => {
    let count = 0
    let record = false
    socket.onMessage(async message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      record ||= !!body.id
      if (record) await ready
      else projections.push(body.query.fields)
      const row = { id, version: 1, values: record ? values :
        Object.fromEntries(body.query.fields.map((key: keyof typeof values) => [key, values[key]])) }
      socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  // The table prefetches versioned decisions and the card reuses them.
  const rights = page.waitForResponse('**/api/web/records/Order/capabilities')
  await page.goto('/crm/Order')
  const table = page.getByRole('table').first()
  const url = table.getByRole('cell', { name: /https:/ })
  const panel = page.locator('[data-record-panel]')
  await url.click()
  await expect(page).toHaveURL('/crm/Order')
  expect((await rights).ok()).toBeTruthy()
  await table.getByRole('link', { name: 'First' }).click()
  const loader = page.locator('.workspace-progress')
  await expect(loader).toBeVisible()
  expect((await loader.boundingBox())!.x).toEqual((await page.locator('.workspace-content').boundingBox())!.x)
  await expect(panel).toHaveCount(0)
  expect(views).toEqual([])
  release!()
  await expect(panel.locator('[data-field-type=phone] input').first()).toBeVisible()
  await expect(panel.locator('a[href^="https://example.org"]').first()).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  await expect(panel).toHaveCSS('transform', 'none')
  await expect(loader).toBeHidden()
  await expect(url).toHaveText(/https:/)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(url).toHaveText(/https:/)
  expect(projections).toEqual([Object.keys(values)])
  expect(views).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)])
})

test('the side card narrows the scroll area but only a window resize redistributes table columns', async ({ page }) => {
  await page.setViewportSize({ width: 2040, height: 800 })
  await page.goto('/crm/Order')
  const table = page.locator('[data-table-frame] table').first()
  const widths = () => table.getByRole('columnheader', { name: /Subject|Stage/ })
    .evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width))
  const overflow = () => table.evaluate(grid => grid.parentElement!.scrollWidth - grid.parentElement!.clientWidth)
  const first = table.getByRole('row', { name: /First/ })
  await expect(first).toBeVisible()
  await expect.poll(overflow).toBe(0)
  const initial = await widths()
  expect(initial).toHaveLength(2)
  await first.getByRole('link', { name: 'First' }).click()
  const panel = page.locator('[data-record-panel]')
  await expect(panel).toHaveCSS('transform', 'none')
  await expect.poll(widths).toEqual(initial)
  await expect.poll(overflow).toBe(660)
  await panel.getByRole('separator', { name: 'Side panel width' }).press('ArrowLeft')
  await expectColumns(panel, 2)
  await expect.poll(overflow).toBe(1305)
  expect(await widths()).toEqual(initial)
  expect(await table.evaluate(grid => {
    const viewport = grid.parentElement!
    viewport.scrollLeft = viewport.scrollWidth
    return viewport.scrollLeft
  })).toBe(1305)
  await page.setViewportSize({ width: 1920, height: 800 })
  const resized = initial.map(width => width - 60)
  await expect.poll(widths).toEqual(resized)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(overflow).toBe(0)
  expect(await widths()).toEqual(resized)
})

test('table overlay thumbs survive alternating wheels, expire independently and stay separate at the bottom right', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  await page.route('**/api/web/records/Order/views**', route => route.fulfill({ json: {
    items: [{ id: viewId, name: 'Wide', editable: true, scope: 'personal', version: 1,
      columns: [{ field: 'name', width: 900 }, { field: 'stage', width: 900 }] }],
    preferences: { version: 1, defaultId: viewId, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  const items = Array.from({ length: 40 }, (_, index) => ({
    id: '439d64f1-2432-4453-a3ba-' + String(index + 1).padStart(12, '0'),
    version: 1, values: { name: 'Order ' + (index + 1), stage: 'new' },
  }))
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(() => socket.send(JSON.stringify({
      type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
      page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' },
    })))
  })
  await page.setViewportSize({ width: 960, height: 560 })
  await page.goto('/crm/Order')
  const viewport = page.getByRole('table').locator('..')
  const horizontal = page.locator('[data-scroll-thumb=horizontal]')
  const vertical = page.locator('[data-scroll-thumb=vertical]')
  await expect(viewport.getByRole('link', { name: 'Order 1', exact: true })).toBeInViewport()
  await viewport.hover()
  const box = (await viewport.boundingBox())!
  const position = () => viewport.evaluate(el => [el.scrollLeft, el.scrollTop])
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1000)
  const wheel = (dx: number, dy: number) => scrollAndPaint(viewport, () => page.mouse.wheel(dx, dy), 400)
  await wheel(120, 0)
  await expect(horizontal).toBeVisible()
  expect(await vertical.isVisible()).toBe(false)
  expect(await position()).toEqual([120, 0])
  const firstX = await horizontal.elementHandle()

  await wheel(0, 120)
  await expect(vertical).toBeVisible()
  await expect(horizontal).toBeVisible()
  expect(await position()).toEqual([120, 120])
  const firstY = await vertical.elementHandle()

  await wheel(120, 0)
  expect(await position()).toEqual([240, 120])
  // Y has been idle for 800 ms and X for 400 ms since its second turn.
  expect(await firstX.isVisible()).toBe(true)
  expect(await firstY.isVisible()).toBe(true)
  await page.clock.runFor(300)
  await expect(vertical).toHaveCount(0)
  expect(await firstX.isVisible()).toBe(true)
  await page.clock.runFor(400)
  await expect(horizontal).toHaveCount(0)
  await page.clock.resume()

  const [right, bottom] = await viewport.evaluate(el => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight])
  await page.mouse.wheel(right, bottom)
  await expect(horizontal).toBeVisible()
  await expect(vertical).toBeVisible()
  expect(await position()).toEqual([right, bottom])
  const x = (await horizontal.boundingBox())!
  const y = (await vertical.boundingBox())!
  expect(x.y + x.height).toBeLessThanOrEqual(box.y + box.height)
  expect(y.x + y.width).toBeLessThanOrEqual(box.x + box.width)
  expect(x.x + x.width).toBeGreaterThan(box.x + box.width - 3 * y.width)
  expect(y.y + y.height).toBeGreaterThan(box.y + box.height - 3 * x.height)
  expect(x.x + x.width).toBeLessThan(y.x)
  expect(y.y + y.height).toBeLessThan(x.y)

  await expect(page.locator('[data-scroll-thumb]')).toHaveCount(0)
  await page.mouse.wheel(-120, 0)
  await expect(horizontal).toBeVisible()
  expect(await vertical.isVisible()).toBe(false)
  expect(await position()).toEqual([right - 120, bottom])
  expect((await horizontal.boundingBox())!.x).toBeLessThan(x.x)
})

test('the last table column fills available space and grows with the scroll position at the right edge', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  await page.route('**/api/web/records/Order/views**', route => route.fulfill({ json: {
    items: [{ id: viewId, name: 'Sized', editable: true, scope: 'personal', version: 1,
      columns: [{ field: 'name', width: 180 }, { field: 'stage', width: 200 }] }],
    preferences: { version: 1, defaultId: viewId, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const first = table.getByRole('columnheader', { name: /Subject/ })
  const last = table.getByRole('columnheader', { name: /Stage/ })
  const grip = last.getByRole('separator')
  const width = () => last.evaluate(th => Math.round(th.getBoundingClientRect().width))
  const overflow = () => table.evaluate(grid => grid.parentElement!.scrollWidth - grid.parentElement!.clientWidth)
  const scroll = () => table.evaluate(grid => grid.parentElement!.scrollLeft)
  const gap = () => last.evaluate(th => Math.round(th.closest('table')!.parentElement!.getBoundingClientRect().right -
    th.getBoundingClientRect().right))
  await expect(first).toHaveCSS('width', '180px')
  await expect.poll(gap).toBe(0)
  const initial = await width()
  expect(initial).toBeGreaterThan(200)
  await page.setViewportSize({ width: 1120, height: 720 })
  await expect.poll(width).toBeLessThan(initial)
  await expect.poll(gap).toBe(0)
  await expect(first).toHaveCSS('width', '180px')
  const rowMenu = table.getByRole('button', { name: 'Record actions · First' })
  const menuX = (await rowMenu.boundingBox())!.x
  const fitted = await width()
  await grip.press('ArrowLeft')
  await expect.poll(width).toBe(fitted)
  await grip.press('ArrowRight')
  await expect.poll(overflow).toBe(10)
  await table.evaluate(grid => { grid.parentElement!.scrollLeft = 10 })
  await grip.click({ trial: true })
  const edge = (await grip.boundingBox())!
  const x = edge.x + edge.width / 2
  const y = edge.y + edge.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 100, y, { steps: 4 })
  await page.mouse.up()
  await expect.poll(overflow).toBe(0)
  await expect.poll(gap).toBe(0)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + edge.width, y)
  await expect.poll(scroll).toBeGreaterThan(36)
  await page.mouse.up()
  const released = await width()
  const position = await scroll()
  expect(released).toBeGreaterThan(fitted + 36)
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  expect(await width()).toBe(released)
  expect(await scroll()).toBe(position)
  expect((await rowMenu.boundingBox())!.x).toBeCloseTo(menuX, 0)
})

test('dragging a column previews its cells, cancels and reorders without sorting or resizing', async ({ page }) => {
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const title = table.getByRole('button', { name: 'Subject', exact: true })
  const subject = table.getByRole('columnheader', { name: /Subject/ })
  const stage = table.getByRole('columnheader', { name: /Stage/ })
  const cell = table.getByRole('cell').filter({ has: page.getByRole('link', { name: 'First', exact: true }) })
  await expect(cell).toBeVisible()
  await title.focus()
  const start = (await title.boundingBox())!
  const destination = (await stage.boundingBox())!
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  const initial = (await cell.boundingBox())!.x
  const drag = async () => {
    await expect(subject).toHaveAttribute('aria-grabbed', 'false')
    await title.hover()
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(destination.x + destination.width - 14, y, { steps: 10 })
    await expect.poll(async () => (await cell.boundingBox())!.x).toBeGreaterThan(initial + 60)
    await expect(subject).toHaveAttribute('aria-colindex', '2')
    await expect.poll(async () => (await stage.boundingBox())!.x).toBeLessThan(destination.x - 60)
  }
  await drag()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(async () => (await cell.boundingBox())!.x).toBeCloseTo(initial, 0)
  await expect(subject).toHaveAttribute('aria-colindex', '2')
  await expect(title).toBeFocused()
  await drag()
  await page.mouse.up()
  await expect(subject).toHaveAttribute('aria-colindex', '3')
  await expect(cell).toHaveAttribute('aria-colindex', '3')
  await expect(title).toBeFocused()
  await title.press('Alt+ArrowLeft')
  await expect(subject).toHaveAttribute('aria-colindex', '2')
  await expect(title).toBeFocused()
  const divider = subject.getByRole('separator')
  const edge = (await divider.boundingBox())!
  expect(edge.width).toBe(6)
  const grip = () => subject.evaluate(element => {
    const style = getComputedStyle(element, '::after')
    return [style.width, style.opacity, style.top, style.bottom, style.backgroundColor]
  })
  // The final row has a transparent bottom border inside the table frame.
  const rule = await subject.evaluate(element => getComputedStyle(element).borderBottomColor)
  await page.mouse.move(0, 0)
  expect(await grip()).toEqual(['1px', '1', '8px', '8px', rule])
  await subject.hover()
  expect(await grip()).toEqual(['1px', '1', '8px', '8px', rule])
  expect(await cell.evaluate(element => getComputedStyle(element, '::after').content)).toBe('none')
  const width = Number(await divider.getAttribute('aria-valuenow'))
  await page.mouse.move(edge.x + edge.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(edge.x + edge.width / 2 + 35, y, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => Number(await divider.getAttribute('aria-valuenow'))).toBeGreaterThan(width)
  await expect(subject).toHaveAttribute('aria-colindex', '2')
  await expect(subject).not.toHaveAttribute('aria-sort')
  await title.click()
  await expect(subject).toHaveAttribute('aria-sort', 'ascending')
})

test('dragging a column keeps its source through a jump across virtual columns', async ({ page }) => {
  const extra = Object.fromEntries(Array.from({ length: 16 }, (_, index) => {
    const key = 'field' + index
    return [key, { ...fields.name, settings: { label: key }, attributes: [{ ...fields.name.attributes[0], key }] }]
  }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, ...extra },
  } }))
  await page.setViewportSize({ width: 720, height: 700 })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const title = table.getByRole('button', { name: 'Subject', exact: true })
  const heading = table.getByRole('columnheader', { name: /Subject/ })
  await title.hover()
  const start = (await title.boundingBox())!
  const width = (await heading.boundingBox())!.width
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.down()
  await page.mouse.move(x + width, y, { steps: 10 })
  await expect(heading).toHaveAttribute('aria-grabbed', 'true')
  await table.evaluate((table, offset) => { table.parentElement!.scrollLeft = offset }, 8 * width)
  await expect(table.locator('th[aria-colindex="11"]')).toBeVisible()
  await expect(title).toBeInViewport()
  await page.mouse.move(x + width * 1.25, y)
  await page.mouse.up()
  await expect(heading).toHaveAttribute('aria-colindex', '11')
  await expect(title).toBeFocused()
})

test('switching the scope keeps the same named tab and its settings through conflicts and reloads', async ({ page, iam }) => {
  iam.preferences = { locale: 'ru' }
  const tabId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  let definition = { id: tabId, name: 'Short', editable: true, scope: 'personal', version: 1, columns: [{ field: 'name' }] }
  const picker = page.getByRole('button', { name: 'Настройки представления', exact: true })
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Общая', exact: true })
  const tab = page.getByRole('tab', { name: 'Short', exact: true })
  await columnWorkspace(page, {}, { 'recordViews.Order': { tabs: { [tabId]: { mode: 'table', lines: 'twoLines' } } } })
  await page.route('**/api/web/records/Order/views**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: [definition], preferences: { version: 1, defaultId: tabId, favorites: [] },
      canCreatePersonal: true, canCreateShared: true,
    } })
    expect(req.method()).toBe('PUT')
    expect(req.url()).toContain('/views/' + tabId)
    const body = req.postDataJSON()
    expect(body).toEqual({ name: definition.name, scope: definition.scope === 'shared' ? 'personal' : 'shared',
      columns: definition.columns, version: definition.version, display: { mode: 'table', lines: 'twoLines' } })
    if (definition.version === 1) {
      definition.version++
      return route.fulfill({ status: 409, json: { error: 'record_version_conflict' } })
    }
    definition = { ...definition, ...body, version: definition.version + 1 }
    return route.fulfill({ json: definition })
  })
  await page.goto('/crm/Order')
  for (const [version, shared] of [[1, false], [2, false], [3, true]] as const) {
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(tab.locator('svg')).toHaveCount(1)
    await picker.click()
    await expect(toggle).toHaveAttribute('aria-checked', String(shared))
    await expect(toggle.locator('svg')).toHaveCount(shared ? 1 : 0)
    await toggle.click()
    await expect.poll(() => definition.version).toBe(version + 1)
    if (version === 1) await expect(page.getByRole('alert')).toBeVisible()
    else await page.reload()
  }
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab')).toHaveCount(2)
  expect(definition.scope).toBe('personal')
})

test('a saved table restores sticky columns and a keyboard-adjusted width', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  const columns = [{ field: 'name', width: 180, pinned: 'left' }, { field: 'stage', width: 1900 }]
  const definition = { id: viewId, name: 'Large', editable: true, scope: 'personal', version: 1, columns }
  const snapshot = await columnWorkspace(page)
  await page.route('**/api/web/records/Order/views**', route => route.fulfill({ json: {
    items: [definition], preferences: { version: 1, defaultId: viewId, favorites: [] },
    canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.goto('/crm/Order')
  const name = page.getByRole('columnheader', { name: /Subject/ })
  await expect(name).toHaveCSS('position', 'sticky')
  await expect(name).toHaveCSS('width', '180px')
  await name.getByRole('separator').press('ArrowLeft')
  await expect(name).toHaveCSS('width', '170px')
  const left = (await name.boundingBox())!.x
  await page.getByRole('table').evaluate(table => { table.parentElement!.scrollLeft = 800 })
  expect((await name.boundingBox())!.x).toBe(left)
  await expect.poll(() => snapshot.personal.values).toMatchObject({
    'recordViews.Order': { columnLayouts: { [viewId]: [{ ...columns[0], width: 170 }, columns[1]] } },
  })
  await page.reload()
  await expect(name).toHaveCSS('position', 'sticky')
  await expect(name).toHaveCSS('width', '170px')
})

const listId = 'c5739b93-a4c6-40c9-9822-331b7a56da5a'
const galleryId = '13c5e1f4-bbda-4c25-907e-cb7614c9f710'
async function savedRowViews(page: Page, extra: { id: string; name: string }[] = []) {
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: listId, name: 'List' }, { id: galleryId, name: 'Gallery' }, ...extra].map(view =>
      ({ ...view, scope: 'personal', version: 1, editable: true })),
    preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  return columnWorkspace(page, {}, { 'recordViews.Order': { tabs: {
    [listId]: { mode: 'list' }, [galleryId]: { mode: 'gallery' },
  } } })
}

for (const [tab, status, heading] of [
  ['Table', 404, 'Could not complete the request'],
  ['List', 403, 'Access denied or the item is no longer available'],
  ['Gallery', 503, 'Service unavailable'],
] as const) test(tab + ' replaces a failed read with a recoverable error in the data area', async ({ page, iam }) => {
  iam.preferences = { mode: tab === 'Table' ? 'dark' : 'light' }
  await savedRowViews(page)
  let failed = true
  await page.routeWebSocket('**/api/web/live', socket => socket.close({ code: 1013 }))
  await page.route('**/api/web/live/snapshot', route => {
    if (failed) return route.fulfill({ status })
    const row = { id, version: 1, values: { name: 'Recovered', stage: 'new' } }
    return route.fulfill({ json: { type: 'ready', cursor: 1, selection: 1,
      page: { items: [row], order: [id], total: 1, nextCursor: '' } } })
  })
  await page.goto('/crm/Order')
  const selected = page.getByRole('tab', { name: tab, exact: true })
  if (tab !== 'Table') await selected.click()
  const panel = page.getByRole('tabpanel')
  const failure = panel.getByRole('alert')
  await expect(failure.getByRole('heading', { name: heading })).toBeVisible()
  await expect(failure).not.toContainText('404')
  if (tab === 'Table') {
    const header = panel.getByRole('columnheader', { name: /Subject/ })
    await expect(header).toBeVisible()
    expect((await header.boundingBox())!.y).toBeLessThan((await failure.boundingBox())!.y)
    await expect(panel.getByRole('row')).toHaveCount(1)
  }
  await expect(panel.locator('[data-table-backdrop]')).not.toBeVisible()
  await expect(page.getByRole('group', { name: 'Filters and search' })).toBeVisible()
  const retry = failure.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  failed = false
  if (status !== 503) await retry.click()
  await expect(panel.getByText('Recovered', { exact: true })).toBeVisible()
  await expect(failure).toHaveCount(0)
  await expect(selected).toHaveAttribute('aria-selected', 'true')
})

test('row views open their own record filter in Configure and cancel without changing the tab', async ({ page }) => {
  await savedRowViews(page)
  await page.goto('/crm/Order')
  for (const name of ['Table', 'List', 'Gallery']) {
    const tab = page.getByRole('tab', { name, exact: true })
    await tab.click()
    await page.getByRole('button', { name: 'View options' }).click()
    await expect(page.getByRole('menuitem', { name: 'View filter' })).toHaveCount(0)
    await page.getByRole('menuitem', { name: 'Configure', exact: true }).click()
    const settings = page.getByRole('dialog', { name: 'Configure' })
    const open = settings.getByRole('button', { name: 'View filter' })
    await open.click()
    const editor = page.getByRole('dialog', { name: 'View filter' })
    await expect(editor.getByRole('region', { name: 'Smart filters' })).toHaveCount(0)
    const value = editor.getByRole('combobox', { name: 'Value', exact: true })
    await value.fill('Unsaved')
    await editor.getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('alertdialog', { name: 'Save changes?' }).getByRole('button', { name: 'No' }).click()
    await expect(open).toHaveAttribute('aria-pressed', 'false')
    await open.click()
    await expect(value).toHaveValue('')
    await page.keyboard.press('Escape')
    await expect(open).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
  }
})

test('Schedule is visible without scrolling past audit fields in a long Russian table picker', async ({ page, iam }) => {
  iam.preferences = { locale: 'ru' }
  await page.setViewportSize({ width: 1292, height: 900 })
  const prefs = await columnWorkspace(page, { 'recordViews.Order': { tabs: {
    table: { visibleFields: ['name', 'assignee'] },
  } } })
  const schedule = { start: 'scheduleStart', end: 'scheduleEnd', duration: 'scheduleDuration',
    deadline: 'scheduleDeadline', allDay: 'scheduleAllDay' }
  const component = (key: string, type = 'datetime') => ({ ...fields.name, type, componentOnly: true,
    attributes: [{ key, role: 'value', kind: type === 'duration' ? 'integer' : type, sortable: true }] })
  const ordinary = (key: string) => ({ ...fields.name, settings: { label: key },
    attributes: [{ key, role: 'value', kind: 'text', sortable: true }] })
  // The wire map arrives in key order. All five members used to disappear
  // from that position, with their composite appended below the scroll fold.
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, schedule, fields: {
      assignee: ordinary('assignee'), contacts: ordinary('contacts'), createdAt: ordinary('createdAt'),
      createdBy: ordinary('createdBy'), name: fields.name, projects: ordinary('projects'),
      scheduleAllDay: component('scheduleAllDay', 'boolean'), scheduleDeadline: component('scheduleDeadline'),
      scheduleDuration: component('scheduleDuration', 'duration'), scheduleEnd: component('scheduleEnd'),
      scheduleStart: component('scheduleStart'), services: ordinary('services'), stage: fields.stage,
      tags: ordinary('tags'), updatedAt: ordinary('updatedAt'), updatedBy: ordinary('updatedBy'),
    },
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Настройки представления', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Отображаемые поля' }).hover()
  const dates = page.locator('[data-visible-fields]').getByRole('button', { name: 'Сроки', exact: true })
  await expect(dates).toHaveCount(1)
  await expect(dates).toBeInViewport({ ratio: 1 })
  await dates.click()
  await expect.poll(() => prefs.workspace.values).toMatchObject({
    'recordViews.Order': { tabs: { table: { visibleFields: ['name', 'assignee', 'schedule'] } } },
  })
  await page.reload()
  await expect(page.getByRole('columnheader', { name: /Сроки/ })).toBeVisible()
})

test('table and gallery render one schedule per object and request only the underlying fields', async ({ page }) => {
  await page.setViewportSize({ width: 2090, height: 900 })
  await savedRowViews(page)
  const legacy = { visibleFields: ['name', 'pickup', 'buyer.due', 'arrival'] }
  await columnWorkspace(page, { 'recordViews.Order': { tabs: { table: legacy } } },
    { 'recordViews.Order': { tabs: { [galleryId]: { ...legacy, mode: 'gallery' } } } })
  const date = (key: string) => ({ ...fields.name, type: 'date', componentOnly: true, settings: { label: 'Raw ' + key },
    attributes: [{ key, role: 'value', kind: 'date', sortable: true, operators: ['gte'] }] })
  const buyer = { ...fields.name, type: 'relation', settings: { label: 'Buyer' }, relation: 'one', targets: ['Person'],
    attributes: [{ key: 'buyerId', role: 'id', kind: 'uuid', sortable: false }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, schedule: { start: 'pickup', end: 'arrival' }, fields: { ...fields, buyer, pickup: date('pickup'), arrival: date('arrival') },
  } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', schedule: { deadline: 'due' }, fields: { name: fields.name, due: date('due') },
  } }))
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      expect(query.fields).not.toContain('schedule')
      expect(query.relatedFields ?? []).not.toContain('buyer.schedule')
      const row = { id, version: 1, values: { name: 'Shipment',
        pickup: query.fields.includes('pickup') ? '2026-03-08' : null,
        arrival: query.fields.includes('arrival') ? '2026-03-09' : null },
        relatedValues: query.relatedFields?.includes('buyer.due') ? { 'buyer.due': '2026-03-12' } : undefined }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 1, selection: ++selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  for (const gallery of [false, true]) {
    if (gallery) await page.getByRole('tab', { name: 'Gallery' }).click()
    await expect(page.getByText('03/08/2026 – 03/09/2026', { exact: true })).toBeVisible()
    await expect(page.getByText('Deadline 03/12/2026', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
    const picker = page.locator('[data-visible-fields]')
    for (const name of ['Schedule', 'Buyer.Schedule']) {
      await expect(picker.getByRole('button', { name, exact: true, pressed: true })).toBeVisible()
    }
    await expect(picker.getByText(/^Raw /)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
})

test('a related fields submenu follows focus and closes when its parent scrolls', async ({ page }) => {
  await columnWorkspace(page)
  const extra = Object.fromEntries(Array.from({ length: 18 }, (_, index) => {
    const key = 'note' + index
    return [key, { ...fields.name, settings: { label: key }, attributes: [{ ...fields.name.attributes[0], key }] }]
  }))
  const buyer = { ...fields.name, type: 'relation', settings: { label: 'Buyer' }, relation: 'one', targets: ['Person'],
    attributes: [{ key: 'buyerId', role: 'id', kind: 'uuid', sortable: false }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, ...extra, buyer },
  } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { ...fields, ...extra },
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const picker = page.locator('[data-visible-fields]')
  const trigger = picker.getByRole('menuitem', { name: 'Buyer' })
  const submenu = page.getByRole('menu', { name: 'Buyer', exact: true })
  const search = picker.getByRole('textbox')
  await trigger.hover()
  await expect(submenu.getByRole('textbox')).toBeVisible()
  await search.focus()
  await expect(submenu).toBeHidden()
  await expect(search).toBeFocused()

  await search.hover()
  await trigger.hover()
  await expect(submenu).toBeVisible()
  await picker.locator('[data-field-key]').last().hover()
  await expect(submenu).toBeHidden()

  await trigger.hover()
  await expect(submenu).toBeVisible()
  await page.mouse.wheel(0, -450)
  await expect(trigger).not.toBeInViewport()
  await expect(submenu).toBeHidden()
  await expect(picker).toBeVisible()
  await trigger.hover()
  const last = submenu.locator('[data-field-key]').last()
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
  await expect(submenu).toBeVisible()
})

test('table and gallery pick related fields from the same menu and preserve independent selections', async ({ page }) => {
  await page.setViewportSize({ width: 2090, height: 900 })
  const snapshot = await savedRowViews(page)
  const buyer = { ...fields.name, type: 'relation', settings: { label: 'Buyer' }, relation: 'one', targets: ['Person'],
    attributes: [{ key: 'buyerId', role: 'id', kind: 'uuid', sortable: false }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, buyer } } }))
  let reads = 0
  await page.route('**/api/web/records/Person/schema', route => {
    reads++
    return route.fulfill({ json: { ...schema, object: 'Person', fields: {
      city: { ...fields.name, settings: { label: 'City' }, attributes: [{ key: 'city', role: 'value', kind: 'text', sortable: true }] },
      number: { ...fields.name, settings: { label: 'Phone' }, attributes: [{ key: 'number', role: 'value', kind: 'text', sortable: true }] },
      private: { ...fields.name, settings: { presentation: { list: false } } },
    } } })
  })
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      expect(query.fields.every((name: string) => !name.includes('.'))).toBe(true)
      const relatedValues = query.relatedFields?.includes('buyer.number') ? { 'buyer.number': '555-123' } : undefined
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 1, selection: ++selection,
        page: { items: [{ id, version: 1, values: { name: 'First', stage: 'new' }, relatedValues }], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const picker = page.locator('[data-visible-fields]')
  const submenu = page.getByRole('menu', { name: 'Buyer', exact: true })
  async function pick() {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
    const relation = picker.getByRole('menuitem', { name: 'Buyer' })
    await expect(relation).toBeVisible()
    const before = (await picker.boundingBox())!
    await relation.hover()
    const phone = submenu.getByRole('button', { name: 'Phone', pressed: false })
    await expect(phone).toBeVisible()
    await expect(submenu.getByText('private')).toHaveCount(0)
    await expect.poll(async () => {
      const child = (await submenu.boundingBox())!
      return Math.max(child.x - before.x - before.width, before.x - child.x - child.width)
    }).toBeGreaterThanOrEqual(0)
    expect(await picker.boundingBox()).toEqual(before)
    await phone.click()
    await expect(submenu.getByRole('button', { name: 'Phone', pressed: true })).toBeVisible()
    await expect(submenu.getByRole('button')).toHaveText(['Phone', 'City'])
    await expect(picker.getByRole('button', { name: 'Buyer.Phone', pressed: true })).toBeVisible()
    await expect(picker.getByRole('button', { name: 'Phone', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(submenu).toBeHidden()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(page.getByText('555-123', { exact: true })).toBeVisible()
  }
  await expect(page.getByRole('link', { name: 'First', exact: true })).toBeVisible()
  expect(reads).toBe(0)
  await pick()
  await expect(page.getByRole('columnheader', { name: /Buyer.Phone/ })).toBeVisible()
  expect(snapshot.workspace.values).toMatchObject({ 'recordViews.Order': { tabs: {
    table: { visibleFields: ['name', 'stage', 'buyer', 'buyer.number'] },
  } } })
  await page.getByRole('tab', { name: 'Gallery' }).click()
  await expect(page.getByText('555-123', { exact: true })).toHaveCount(0)
  await pick()
  expect(snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [galleryId]: { mode: 'gallery', visibleFields: ['name', 'stage', 'buyer', 'buyer.number'] },
  } } })
  await page.reload()
  await expect(page.getByText('555-123', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await picker.getByRole('button', { name: 'Buyer.Phone', pressed: true }).click()
  await picker.getByRole('menuitem', { name: 'Buyer' }).hover()
  await expect(submenu.getByRole('button', { name: 'Phone', pressed: false })).toBeVisible()
  await expect(page.getByText('555-123', { exact: true })).toHaveCount(0)
})

test('adds a named gallery immediately, then renames it from the grouped tab menu', async ({ page }) => {
  const snapshot = await columnWorkspace(page)
  let view: { name: string; version: number } | undefined
  await page.route('**/api/web/records/Order/views**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: view ? [view] : [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: true,
    } })
    const body = req.postDataJSON()
    if (req.method() === 'POST') expect(body).toEqual({ name: 'Gallery', scope: 'personal' })
    else {
      expect(req.method()).toBe('PUT')
      expect(req.url()).toContain('/views/' + galleryId)
      expect(body).toEqual({ name: 'Orders', scope: 'personal', version: 1 })
    }
    view = { ...body, id: galleryId, editable: true, version: (view?.version ?? 0) + 1 }
    return route.fulfill({ json: view })
  })
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const more = bar.getByRole('button', { name: 'View options' })
  await expect(bar).toHaveCSS('border-bottom-width', '0px')
  await expect(more.locator('.tabler-icon-dots-vertical')).toBeVisible()
  await expect(bar.locator('[data-tab-pill]')).toBeVisible()
  await more.click()
  await expect(bar.getByRole('tab', { name: 'Table', selected: true })).toBeVisible()
  await expect(page.getByRole('menuitem').first()).toHaveText('Add')
  await expect(page.getByRole('menuitem', { name: /^(Columns|Import and export|Search records|Filters|Select records)$/ })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await expect(page.getByRole('menu', { name: 'Add' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Calendar' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Gallery' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const gallery = bar.getByRole('tab', { name: 'Gallery', selected: true })
  await expect(gallery.locator('svg')).toHaveCount(1)
  await expect(page.getByRole('article')).toContainText('First')
  await expect.poll(() => snapshot.personal.revision).toBe(3)
  const primary = ['Select records', 'New record']
  const exchange = ['Export', 'Import']
  async function expectToolbar(commands: string[]) {
    const actions = commands.map(name => bar.getByRole('button', { name, exact: true }))
    for (const control of actions) await expect(control).toBeInViewport({ ratio: 1 })
    const boxes = await Promise.all([...actions, more].map(control => control.boundingBox()))
    expect(new Set(boxes.map(box => box!.height))).toEqual(new Set([32]))
    expect(new Set(boxes.map(box => box!.y + box!.height / 2)).size).toBe(1)
  }
  await expectToolbar([...primary, ...exchange])
  const download = bar.getByRole('button', { name: 'Export', exact: true })
  const upload = bar.getByRole('button', { name: 'Import', exact: true })
  await expect(download).toHaveText('Export')
  await expect(upload).toHaveText('')
  await page.setViewportSize({ width: 560, height: 720 })
  await expectToolbar([...primary, ...exchange])
  await expect(download.locator('[data-expanded-action]')).toBeHidden()
  const pair = bar.getByRole('group', { name: 'Import and export' })
  await expect(pair).toHaveCSS('width', '74px')
  const start = (await pair.boundingBox())!.x
  expect((await download.locator('svg:visible').boundingBox())!.x - start).toBe(11)
  expect((await upload.locator('svg:visible').boundingBox())!.x - start).toBe(45)
  await page.setViewportSize({ width: 390, height: 720 })
  await expect(more).toBeInViewport({ ratio: 1 })
  await expect(bar.getByRole('button', { name: /^(Filters|Search|Sort order)$/ })).toHaveCount(0)
  const group = page.getByRole('group', { name: 'Filters and search' })
  await expect(group).toBeInViewport({ ratio: 1 })
  await expect(group.getByRole('button')).toHaveCount(2)
  await expectToolbar(primary)
  for (const name of exchange) await expect(bar.getByRole('button', { name, exact: true })).toBeHidden()
  await more.click()
  for (const name of exchange) await expect(page.getByRole('menuitem', { name, exact: true })).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('menuitem').first()).toHaveText('Add')
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Rename')
  for (const caption of ['Add', 'Rename', 'Visible fields']) {
    await expect(page.getByRole('menuitem', { name: caption, exact: true })).toHaveCSS('font-size', '15px')
  }
  await expect(page.getByRole('menuitem', { name: 'Columns' })).toHaveCount(0)
  await expect(page.getByRole('menu').getByRole('separator').first()).toBeVisible()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const name = bar.getByRole('textbox', { name: 'View name' })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(name).toBeFocused()
  await expect(name).toHaveValue('Gallery')
  await expect(name).toHaveCSS('font-size', await gallery.evaluate(tab => getComputedStyle(tab).fontSize))
  await name.fill('iiiiiiii')
  const narrow = (await name.boundingBox())!.width
  await name.fill('WWWWWWWW')
  expect((await name.boundingBox())!.width).toBeGreaterThan(narrow)
  await name.press('Escape')
  await expect(gallery).toBeFocused()
  await more.click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await expect(name).toHaveValue('Gallery')
  await name.fill('Orders')
  const renamed = page.waitForResponse(response => response.url().endsWith('/views/' + galleryId) && response.request().method() === 'PUT')
  await name.press('Enter')
  expect((await renamed).ok()).toBeTruthy()
  await expect(bar.getByRole('tab', { name: 'Orders', selected: true })).toBeVisible()
  await page.reload()
  await expect(bar.getByRole('tab', { name: 'Orders', selected: true })).toBeVisible()
  await expect(page.getByRole('article')).toContainText('First')
})

test('CRM List keeps the selection, order and position across short pages and adjacent cards', async ({ page }) => {
  await page.setViewportSize({ width: 1850, height: 820 })
  await savedRowViews(page)
  const orders = Array.from({ length: 215 }, (_, index) => ({
    id: String(index).padStart(8, '0') + id.slice(8), version: 1, values: { name: 'Order ' + index },
  }))
  const cursors: string[] = []
  await page.route('**/api/web/records/Order/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Order/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    expect(ids.length).toBeLessThanOrEqual(200)
    return route.fulfill({ json: { revision: 'r', items: orders.filter(row => ids.includes(row.id)).map(({ id, version }) => ({ id, version, actions })) } })
  })
  await routeLive(page, socket => {
    let record: string | undefined
    let selection = 0
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if (!body.query) return
      record ??= body.id
      const items = record ? orders.filter(order => order.id === record) : orders.slice(0, 36)
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), nextCursor: record ? '' : 'after36' } }))
    })
  })
  await page.route('**/api/web/records/Order/query', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ includeRuleStates: true, limit: 50 })
    expect(body).not.toHaveProperty('offset')
    cursors.push(body.cursor)
    const start = Number(body.cursor.slice(5))
    const end = start + (start === 86 ? 28 : 50)
    return route.fulfill({ json: { items: orders.slice(start, end), nextCursor: end < orders.length ? 'after' + end : undefined } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'List' }).click()
  const list = page.getByRole('tabpanel', { name: 'List' })
  const rows = list.locator('li[data-record]')
  await expect(rows).toHaveCount(36)
  await page.getByRole('button', { name: 'Select records' }).click()
  await rows.first().getByRole('checkbox').check()
  for (const count of [86, 114, 164, 214, 215]) {
    await rows.last().scrollIntoViewIfNeeded()
    await expect(rows).toHaveCount(count)
  }
  expect(await rows.evaluateAll(items => items.map(row => row.getAttribute('data-record')))).toEqual(orders.map(order => order.id))
  const row = rows.nth(163)
  await row.scrollIntoViewIfNeeded()
  await row.getByRole('checkbox').check()
  const position = () => row.evaluate(element => element.getBoundingClientRect().top)
  const top = await position()
  await row.getByRole('button', { name: 'Order 163' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox')
  await expect(title).toHaveValue('Order 163')
  await card.getByRole('button', { name: 'Next record' }).click()
  await expect(title).toHaveValue('Order 164')
  await page.goBack()
  await expect(card).toHaveCount(0)
  await expect.poll(position).toBe(top)
  await expect(row.getByRole('checkbox')).toBeChecked()
  await expect(rows.first().getByRole('checkbox')).toBeChecked()
  expect(cursors).toEqual(['after36', 'after86', 'after114', 'after164', 'after214'])
  // A settings route unmounts the list. Back must use fresh authorized pages
  // to restore the position, without reviving the former bulk selection.
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [] } }))
  await page.getByRole('combobox', { name: 'Global search' }).fill('time zone')
  await page.getByRole('option', { name: /Time zone.*Personal settings/ }).click()
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeInViewport()
  await page.goBack()
  await expect(row).toBeInViewport()
  await expect.poll(position).toBe(top)
  await expect(rows.first().getByRole('checkbox')).toHaveCount(0)
})

for (const mode of ['light', 'dark']) test('clearing current filters keeps object and tab favorites and the saved order in ' + mode, async ({ page, iam }) => {
  iam.preferences = { mode }
  const local = { id: galleryId, name: 'Current stage', filter: { field: 'stage', op: 'eq', value: 'new' } }
  const global = { id, name: 'First order', filter: { field: 'name', op: 'eq', value: 'First' } }
  const sort = [{ field: 'name', desc: true }]
  const base = { op: 'or', args: [local.filter, { ...local.filter, value: 'work' }] }
  await columnWorkspace(page, {}, { 'recordViews.Order': { tabs: { [listId]: { filterFavorites: [local.id, global.id] } } } })
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: listId, name: 'Saved', scope: 'personal', editable: true, version: 1, sort, filter: base },
      ...[global, local].map(item => ({ ...item, scope: 'shared', version: 1, editable: false, smartFilter: true }))],
    preferences: { version: 1, defaultId: listId, favorites: [global.id] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  let query: unknown
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const input = JSON.parse(String(message))
      if (!input.query) return
      query = input.query
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items: [], order: [], total: 0, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const tags = page.getByRole('group', { name: 'Quick filters' })
  await tags.getByRole('button', { name: local.name }).click()
  await tags.getByRole('button', { name: global.name }).click()
  await expect(tags.getByRole('button', { pressed: true })).toHaveCount(2)
  await expect.poll(() => query).toMatchObject({ sort, filter: { op: 'and', args: [base, { op: 'and', args: [global.filter, local.filter] }] } })
  await page.getByRole('button', { name: 'Filters' }).click()
  await page.getByRole('dialog', { name: 'Filter' }).getByRole('button', { name: 'Clear', exact: true }).click()
  for (const { name } of [local, global]) await expect(tags.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => query).toMatchObject({ sort, filter: base })
})

test('CRM List changes search, filters and sort without admitting an old continuation', async ({ page }) => {
  await savedRowViews(page)
  const quick = { id: galleryId, name: 'Named', smartFilter: true, filter: { field: 'stage', op: 'eq', value: 'new' } }
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: listId, name: 'List' }, quick].map(view => ({ ...view, scope: 'personal', version: 1, editable: true })),
    preferences: { version: 0, defaultId: listId, favorites: [quick.id] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  const orders = Array.from({ length: 32 }, (_, index) => ({
    id: String(index).padStart(8, '0') + id.slice(8), version: 1, values: { name: 'Order ' + index },
  }))
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      expect(query.offset).toBe(0)
      expect(query.cursor).toBeUndefined()
      const active = query.sort?.length ? 'sorted' : query.filter ? 'filtered' : query.search ? 'found' : 'initial'
      const items = orders.map(row => ({ ...row, values: { name: row.values.name + ' ' + active } }))
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), nextCursor: active } }))
    })
  })
  const requests: string[] = []
  let finish!: () => void
  const hold = new Promise<void>(resolve => { finish = resolve })
  await page.route('**/api/web/records/Order/query', async route => {
    const { cursor, search, sort, filter } = route.request().postDataJSON()
    requests.push(cursor)
    if (cursor !== 'initial') expect(search).toBe('Order')
    if (cursor === 'initial') await hold
    if (cursor === 'filtered' || cursor === 'sorted') expect(filter).toEqual(quick.filter)
    if (cursor === 'sorted') expect(sort).toEqual([{ field: 'name' }])
    return route.fulfill({ json: { items: [{ id, version: 1, values: { name: 'Tail ' + cursor } }] } })
  })
  await page.goto('/crm/Order')
  const list = page.getByRole('tabpanel', { name: 'List' })
  const rows = list.locator('li[data-record]')
  const tail = async (key: string) => {
    await expect(rows.first()).toHaveText('Order 0 ' + key)
    await expect(rows.first()).toBeInViewport()
    await expect(rows).toHaveCount(32)
    await rows.last().scrollIntoViewIfNeeded()
    await expect.poll(() => requests.at(-1)).toBe(key)
    if (key !== 'initial') await expect(rows.last()).toHaveText('Tail ' + key)
  }
  await tail('initial')
  await filterView(page, 'Order')
  await tail('found')
  finish()
  await page.getByRole('group', { name: 'Quick filters' }).getByRole('button', { name: 'Named' }).click()
  await tail('filtered')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Sort order' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add field' }).click()
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await tail('sorted')
  await expect(rows).toHaveCount(33)
  expect(requests).toEqual(['initial', 'found', 'filtered', 'sorted'])
})

test('a CRM list groups by a single choice, keeps empty rows and reorders only within a group', async ({ page }) => {
  const snapshot = await savedRowViews(page)
  const stage = { ...fields.stage, settings: { label: 'Order stage', options: [
    { key: 'z', label: 'In progress' }, { key: 'a', label: 'Finished' },
  ] } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: {
    name: fields.name, stage, tags: { ...stage, type: 'multi_enum', multiple: true,
      settings: { ...stage.settings, label: 'Tags' }, attributes: [{ ...stage.attributes[0], key: 'tags' }] },
  } } }))
  const rows = [
    { name: 'First', stage: 'a' }, { name: 'Second', stage: 'z' },
    { name: 'Third', stage: 'z' }, { name: 'Fourth', stage: null },
  ].map((values, index) => ({ id: id.slice(0, -1) + index, version: 1, values }))
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const items = query.fields.includes('stage') ? rows : rows.map(row => ({ ...row, values: { name: row.values.name } }))
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: rows.map(row => row.id), total: rows.length, nextCursor: '' } }))
    })
  })
  async function groupBy(previous: string, value: string) {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
    const dialog = page.getByRole('dialog', { name: 'Configure' })
    const picker = dialog.getByRole('combobox', { name: 'Group by' })
    await expect(picker).toHaveText(previous)
    await picker.click()
    await expect(page.getByRole('option', { name: 'Tags' })).toHaveCount(0)
    await page.getByRole('option', { name: value, exact: true }).click()
    await dialog.getByRole('button', { name: 'Apply' }).click()
  }
  const visible = page.locator('li[data-record]')
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  await expect(visible).toHaveCount(4)
  await groupBy('No grouping', 'Order stage')
  const active = page.getByRole('region', { name: 'In progress' })
  const finished = page.getByRole('region', { name: 'Finished' })
  await expect(active.getByRole('listitem')).toHaveText(['Second', 'Third'])
  await expect(finished.getByRole('listitem')).toHaveText('First')
  await expect(page.getByRole('region', { name: 'No value' }).getByRole('listitem')).toHaveText('Fourth')
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [listId]: { listGroupBy: 'stage' },
  } } })
  const revision = snapshot.personal.revision
  const source = active.getByRole('listitem', { name: 'Move record Second' })
  const box = (await source.boundingBox())!
  await page.mouse.move(box.x + 5, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 4 })
  await expect(page.locator('[data-row-preview]')).toBeVisible()
  await finished.getByRole('listitem').hover()
  await expect(finished.locator('[data-drop-slot]')).toHaveCount(0)
  await page.mouse.up()
  // The rejected move keeps the same row order while dnd-kit still owns
  // the pointer slot. Wait for release before starting a keyboard drag.
  await expect(source).not.toHaveAttribute('data-drop-slot', 'true')
  await expect(page.locator('[data-row-preview]')).toHaveCount(0)
  await expect(visible).toHaveText(['Second', 'Third', 'First', 'Fourth'])
  expect(snapshot.personal.revision).toBe(revision)
  await source.press('Space')
  await expect(active.locator('[data-drop-slot]')).toBeVisible()
  await expect(source).toHaveAttribute('data-drop-slot', 'true')
  await expect(source).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(active.getByRole('listitem').last()).toHaveAttribute('data-record', rows[1].id)
  await page.keyboard.press('Space')
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': {
    rowOrder: { [listId]: [rows[0].id, rows[2].id, rows[1].id, rows[3].id] },
  } })
  await page.reload()
  await expect(visible).toHaveText(['Third', 'Second', 'First', 'Fourth'])
  await groupBy('Order stage', 'No grouping')
  await expect(page.locator('[data-group]')).toHaveCount(0)
  await expect(visible).toHaveText(['First', 'Third', 'Second', 'Fourth'])
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [listId]: { listGroupBy: null },
  } } })
})

test('grouped List aligns nested fields, retains selection and respects grants when a group continues', async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 820 })
  await savedRowViews(page)
  const listFields = { top: ['due', 'artist'], bottom: ['amount', 'genre'], detail: 'kind', badge: 'rank', endBadge: 'stage' }
  const view = { mode: 'list', listGroupBy: 'stage', parentField: 'parent', listFields }
  const snapshot = await columnWorkspace(page, {}, { 'recordViews.Order': { tabs: { [listId]: view } } })
  const extra = Object.fromEntries(['due', 'artist', 'genre', 'kind'].map(key => [key, {
    ...fields.name, settings: { label: key }, attributes: [{ ...fields.name.attributes[0], key }],
  }]))
  const parent = { ...fields.name, type: 'relation', relation: 'one', targets: ['Order'], attributes: [
    { key: 'parentId', role: 'id', kind: 'uuid', sortable: false }, { key: 'parentName', role: 'name', kind: 'text', sortable: false },
  ] }
  const stage = { ...fields.stage, settings: { label: 'Stage', options: [
    { key: 'new', label: 'Recording', color: '#8b5cf6' }, { key: 'won', label: 'Released' },
  ] } }
  const rank = { ...fields.stage, settings: { label: 'Rank', options: ['High'] },
    attributes: [{ ...fields.stage.attributes[0], key: 'rank' }] }
  const amount = { ...fields.name, type: 'currency', settings: { label: 'Budget', currency: 'USD' }, attributes: [
    { ...fields.name.attributes[0], key: 'amountValue', kind: 'decimal' },
    { ...fields.name.attributes[0], key: 'amountCurrency', role: 'currency' },
  ] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, ...extra, parent, stage, rank, amount },
  } }))
  const orders = Array.from({ length: 32 }, (_, index) => ({
    id: String(index).padStart(8, '0') + id.slice(8), version: 1, relationAccess: { parent: { canOpen: true } },
    values: {
      name: 'Track ' + index, parentId: [1, 2, 30].includes(index) ? '00000000' + id.slice(8) : null,
      stage: index === 2 ? 'won' : 'new', rank: 'High', kind: 'Album', artist: 'Quartet', genre: 'Jazz', due: 'July',
      amountValue: '10.05', amountCurrency: 'USD',
    },
  }))
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      const items = orders.slice(0, 30)
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), nextCursor: 'tail' } }))
    })
  })
  await page.route('**/api/web/records/Order/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ cursor: 'tail', includeRuleStates: true })
    return route.fulfill({ json: { items: [{ ...orders[29], version: 2 }, ...orders.slice(30)] } })
  })
  await page.route('**/api/web/records/Order/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    // The repeated row no longer has a grant on the newer page.
    const allowed = ids.includes(orders[30].id) ? ids.filter((id: string) => id !== orders[29].id) : ids
    return route.fulfill({ json: { revision: 'r', items: allowed.map((id: string) => ({
      id, version: 1, actions: id === orders[30].id ? ['read'] : [...actions, 'relate'],
    })) } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'List' }).click()
  const group = page.getByRole('region', { name: 'Recording', exact: true })
  const rows = group.getByRole('listitem')
  await expect(rows).toHaveCount(29)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  const sum = settings.getByRole('combobox', { name: 'Group sum' })
  await expect(sum).toHaveText('No total')
  await sum.click()
  await page.getByRole('option', { name: 'Budget' }).click()
  await settings.getByRole('button', { name: 'Apply' }).click()
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [listId]: { listGroupBy: 'stage', listGroupSum: 'amount' },
  } } })
  await page.reload()
  await expect(group.getByRole('button', { name: 'Recording 29 Loaded rows only 291.45 USD' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Released' }).getByRole('listitem')).toHaveAttribute('aria-level', '1')
  await page.getByRole('button', { name: 'Select records' }).click()
  const child = rows.nth(1)
  await child.getByRole('checkbox').check()
  await page.setViewportSize({ width: 390, height: 820 })
  const heading = group.getByRole('button', { name: /Recording 29/ })
  await expect(heading.getByText('291.45 USD')).toBeInViewport({ ratio: 1 })
  const fullWidth = (el: Locator) => el.evaluate(node => node.scrollWidth <= node.clientWidth)
  expect(await fullWidth(heading.getByText('Recording', { exact: true }))).toBe(true)
  await page.setViewportSize({ width: 1536, height: 820 })
  await expect(child).toHaveAttribute('aria-level', '2')
  const x = async (el: Locator) => (await el.boundingBox())!.x
  expect(await x(child.getByRole('checkbox')) - await x(rows.first().getByRole('checkbox'))).toBe(28)
  expect(await x(child) - await x(rows.first())).toBe(28)
  await expect(child.getByText('artist')).toHaveCount(0)
  await expect(child).toHaveCSS('border-top-width', '1px')
  await expect(child).toHaveCSS('border-inline-start-width', '0px')
  await expect(child).toHaveCSS('border-bottom-width', '0px')
  const repeated = group.locator('[data-record="' + orders[29].id + '"]')
  await expect(repeated).toHaveAttribute('tabindex', '0')
  await rows.first().getByRole('button', { expanded: true }).click()
  await rows.last().scrollIntoViewIfNeeded()
  await expect(group.getByRole('button', { name: 'Recording 31 311.55 USD' })).toBeVisible()
  await expect(rows).toHaveCount(29)
  await rows.first().getByRole('button', { expanded: false }).click()
  await expect(rows).toHaveCount(31)
  await expect(child.getByRole('checkbox')).toBeChecked()
  await expect(rows.nth(2)).toHaveAttribute('data-parent', orders[0].id)
  await expect(rows.nth(2)).not.toHaveAttribute('tabindex')
  await expect(rows.last()).toHaveAttribute('tabindex', '0')
  await expect(repeated).not.toHaveAttribute('tabindex')
  await expect(child).toHaveAttribute('tabindex', '0')
  await child.press('Space')
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(2)).toHaveAttribute('data-record', orders[1].id)
  await page.keyboard.press('Enter')
  const expected = orders.map(row => row.id)
  expected.splice(1, 1)
  expected.splice(expected.indexOf(orders[30].id) + 1, 0, orders[1].id)
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': {
    rowOrder: { [listId]: expected },
  } })
  await expect(rows.nth(2).getByRole('checkbox')).toBeChecked()
  await page.setViewportSize({ width: 390, height: 820 })
  await expect(rows.nth(2)).toBeInViewport({ ratio: 1 })
  await expect(rows.nth(2).getByText('artist')).toHaveCount(0)
  expect(await group.evaluate(node => node.scrollWidth)).toBe(await group.evaluate(node => node.clientWidth))
})

test('List preserves legacy settings without displaying their fields and fits a narrow panel after reload', async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 900 })
  await savedRowViews(page)
  const pairs = { top: ['due', 'artist'], bottom: ['budget', 'genre'] }
  const saved = { mode: 'list', listOrder: 'automatic', layout: 'twoLines', listFields: pairs }
  const snapshot = await columnWorkspace(page, {}, { 'recordViews.Order': { tabs: { [listId]: saved } } })
  const extra = Object.fromEntries(['due', 'artist', 'budget', 'genre', 'kind'].map(key => [key, {
    ...fields.name, settings: { label: key }, attributes: [{ ...fields.name.attributes[0], key }],
  }]))
  const rank = { ...fields.stage, settings: { label: 'Rank', options: [{ key: 'high', label: 'High' }] },
    attributes: [{ ...fields.stage.attributes[0], key: 'rank' }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, ...extra, rank, hidden: { ...rank, settings: { label: 'Private', presentation: { list: false } } } },
  } }))
  const values = { name: 'Concert', stage: 'new', rank: 'high', kind: 'Tour', due: 'July', artist: 'Quartet', budget: '100', genre: 'Jazz' }
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const projected = Object.fromEntries(Object.entries(values).filter(([key]) => query.fields.includes(key)))
      const items = [{ id, version: 1, values: projected }, {
        id: listId, version: 1, values: { ...projected, name: 'Long title '.repeat(60), artist: 'Long artist '.repeat(70) },
        ruleStates: { rank: { visible: false }, kind: { visible: false } },
      }]
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  const rows = page.locator('li[data-record]')
  const first = rows.first()
  await expect(first).toHaveText('Concert')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  await expect(settings.getByRole('button', { name: 'Visible fields' })).toHaveCount(0)
  await settings.getByRole('button', { name: 'Apply' }).click()
  expect(snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: { [listId]: saved } } })
  await page.reload()
  await expect(first).toHaveText('Concert')
  await expect(rows.last()).not.toContainText(/Tour|High|Long artist/)
  const box = async (text: string) => (await first.getByText(text, { exact: true }).boundingBox())!
  const frame = (await first.boundingBox())!
  expect(frame.height).toBeGreaterThanOrEqual(55)
  await expect(first.locator(':scope > div')).toHaveCSS('padding', '4px 6px')
  expect((await rows.last().boundingBox())!.y - frame.y - frame.height).toBe(6)
  const title = await box('Concert')
  expect(title.x - frame.x).toBe(7)
  await page.setViewportSize({ width: 390, height: 768 })
  await expectListFit(page.locator('[data-shell=filters]'), first, rows.last())
})

test('tab order and list layout survive a reload without persisting search or row values', async ({ page }) => {
  const snapshot = await savedRowViews(page)
  const tabs = page.getByRole('tablist', { name: 'Views' })
  const list = tabs.getByRole('tab', { name: 'List' })
  await page.goto('/crm/Order')
  await list.click()
  await list.focus()
  await page.keyboard.press('Shift+ArrowLeft')
  await expect(tabs.getByRole('tab').first()).toHaveAccessibleName('List')
  await expect.poll(() => snapshot.personal.revision).toBe(3)
  await list.hover()
  await filterView(page, 'Sensitive text')
  await list.hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await expect(page.getByRole('menuitem', { name: 'Single line' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(snapshot.personal.values).toEqual({ 'recordViews.Order': {
    order: [listId, 'table', galleryId], tabs: { [listId]: { mode: 'list' }, [galleryId]: { mode: 'gallery' } },
  } })
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('Sensitive text')
  await page.reload()
  await expect(tabs.getByRole('tab').first()).toHaveAccessibleName('List')
  await expect(list).toHaveAttribute('aria-selected', 'true')
  await list.hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await expect(page.getByRole('menuitem', { name: 'Two lines' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const rail = page.locator('[data-shell=rail]')
  await rail.getByRole('button', { name: 'Settings' }).click()
  await expect(page).toHaveURL('/crm/profile')
  await page.getByRole('button', { name: 'Interface and region', exact: true }).click()
  await expect(page).toHaveURL('/crm/preferences')
  await expect(page.getByRole('combobox', { name: 'Kanban column width' })).toBeVisible()
  await rail.getByRole('button', { name: 'CRM', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(list).toHaveAttribute('aria-selected', 'true')
  await rail.getByRole('button', { name: 'Settings' }).click()
  await expect(page).toHaveURL('/crm/preferences')
})

test('other views restore the selected fifth tab and persist the full order only after a move', async ({ page }) => {
  const extra = ['North', 'South', 'West', 'East'].map((name, index) => ({
    id: '439d64f1-2432-4453-a3ba-911d5c9ca0c' + index, name,
  }))
  const snapshot = await savedRowViews(page, extra)
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const tabs = bar.getByRole('tab')
  const other = bar.getByRole('button', { name: 'Other views' })
  const settings = bar.getByRole('button', { name: 'View options' })
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'North', 'South'])
  await expect(other.locator('.tabler-icon-chevron-down')).toBeVisible()
  expect((await other.boundingBox())!.x).toBeLessThan((await settings.boundingBox())!.x)
  await other.press('Enter')
  await expect(page.getByRole('menuitem')).toHaveText(['West', 'East'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  const east = bar.getByRole('tab', { name: 'East', selected: true })
  await expect(east).toBeVisible()
  await page.reload()
  await expect(east).toBeVisible()
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'North', 'East'])
  await tabs.first().click()
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'North', 'South'])
  expect(snapshot.personal.revision).toBe(2)
  await other.click()
  await page.getByRole('menuitem', { name: 'East' }).click()
  await east.press('Shift+ArrowLeft')
  const order = ['table', listId, galleryId, extra[3].id, extra[0].id, extra[1].id, extra[2].id]
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { order } })
  await page.reload()
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'East', 'North'])
  await expect(east).toBeVisible()
  await other.click()
  await expect(page.getByRole('menuitem')).toHaveText(['South', 'West'])
})

test('deleting a view follows the full order across favorite and hidden tabs', async ({ page }) => {
  let items = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'].map((name, index) => ({
    id: '439d64f1-2432-4453-a3ba-911d5c9ca0c' + index, name, scope: 'personal', version: 1, editable: true,
  }))
  const ids = items.map(view => view.id)
  let favorites = [ids[1], ids[0], ids[4], ids[3]]
  const order = [ids[0], ids[1], 'table', ...ids.slice(2)]
  const snapshot = await columnWorkspace(page, {}, { 'recordViews.Order': { order } })
  await page.route('**/api/web/records/Order/views**', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: {
      items, preferences: { version: 1, favorites }, canCreatePersonal: true, canCreateShared: false,
    } })
    expect(request.method()).toBe('DELETE')
    const id = new URL(request.url()).pathname.split('/').at(-1)
    items = items.filter(view => view.id !== id)
    favorites = favorites.filter(value => value !== id)
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const tabs = bar.getByRole('tab')
  const remove = async (target: string, next: string, revision: number) => {
    await expect(bar.getByRole('tab', { name: target, selected: true })).toBeVisible()
    await bar.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Delete view' }).click()
    await page.getByRole('button', { name: 'Delete view' }).click()
    const selected = bar.getByRole('tab', { name: next, selected: true })
    await expect(selected).toBeVisible()
    await expect.poll(() => snapshot.personal.revision).toBe(revision)
    await page.reload()
    await expect(selected).toBeVisible()
  }
  await expect(tabs).toHaveText(['Second', 'First', 'Table', 'Third', 'Fifth'])
  await bar.getByRole('button', { name: 'Other views' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Fourth', 'Sixth'])
  await page.getByRole('menuitem', { name: 'Sixth' }).click()
  await remove('Sixth', 'Fourth', 3)
  await tabs.first().click()
  await remove('Second', 'First', 4)
  await expect(tabs).toHaveText(['First', 'Table', 'Third', 'Fifth', 'Fourth'])
})

test('one Shell view bar navigates saved table presets with the keyboard and respects read-only access', async ({ page }) => {
  const shared = '13f096b2-d09c-4e31-84b4-9ac9d575a3cc'
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: shared, name: 'Team', scope: 'shared', version: 3, editable: false, columns: [{ field: 'name' }] }],
    preferences: { version: 1, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  await expect(bar).toHaveCount(1)
  await expect(bar.getByRole('button', { name: 'Add view' })).toHaveCount(0)
  const tabs = bar.getByRole('tablist', { name: 'Views' })
  const table = tabs.getByRole('tab', { name: 'Table' })
  const team = tabs.getByRole('tab', { name: 'Team' })
  await expect(table).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
  await table.focus()
  await expect(tabs.getByRole('tab')).toHaveCount(2)
  await page.keyboard.press('ArrowRight')
  await expect(team).toBeFocused()
  await expect(team).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toHaveCount(0)
  await page.keyboard.press('Tab')
  const settings = page.getByRole('button', { name: 'View options' })
  await expect(settings).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Visible fields' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Add', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Set as default' })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Delete view' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(settings).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Home')
  await expect(table).toBeFocused()
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
})

test('a long table keeps numbered pages visible, changes size and restores its confirmed window', async ({ page }) => {
  const requests: { offset: number; limit: number; includeTotal: boolean }[] = []
  const total = 351
  let hold = false
  let release: (() => void) | undefined
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      requests.push(query)
      const items = Array.from({ length: Math.min(query.limit, total - query.offset) }, (_, index) => {
        const n = index + query.offset + 1
        return { version: 1, id: '439d64f1-2432-4453-a3ba-' + String(n).padStart(12, '0'), values: { name: 'Order ' + n } }
      })
      const respond = () => socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total, nextCursor: query.offset + items.length < total ? 'next' : '' } }))
      if (hold) release = respond
      else respond()
    })
  })
  await page.goto('/crm/Order')
  const grid = page.getByRole('table')
  const viewport = grid.locator('..')
  const pages = page.getByRole('navigation', { name: 'Record pages' })
  const number = (n: number) => pages.getByRole('button', { name: 'Page ' + n, exact: true })
  const size = pages.getByRole('combobox', { name: 'Records per page' })
  const confirm = async (n: number, limit: number) => {
    const offset = (n - 1) * limit
    await expect(grid.getByRole('link', { name: 'Order ' + (offset + 1), exact: true })).toBeInViewport()
    await expect(number(n)).toHaveAttribute('aria-current', 'page')
    await expect(size).toHaveText(String(limit), { useInnerText: true })
    expect(requests.at(-1)).toMatchObject({ offset, limit, includeTotal: true })
    expect(await viewport.evaluate(el => el.scrollTop)).toBe(0)
  }
  await expect(pages).toContainText('Total records 351')
  await expect(pages).not.toContainText('1–50')
  await confirm(1, 50)
  await expect(pages).toBeInViewport()
  const bounds = await pages.boundingBox()
  const filters = (await page.locator('[data-shell=filters]').boundingBox())!
  const heading = grid.locator('thead')
  expect((await heading.boundingBox())!.y).toBe(filters.y + filters.height + 5)
  const area = (await page.getByTestId('work-area').boundingBox())!
  expect(bounds!.y + bounds!.height).toBeCloseTo(area.y + area.height - 5, 0)
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(grid.getByRole('link', { name: 'Order 50' })).toBeInViewport()
  expect(await pages.boundingBox()).toEqual(bounds)
  expect((await heading.boundingBox())!.y).toBe(filters.y + filters.height + 5)
  await number(3).press('Enter')
  await confirm(3, 50)
  await expect(number(3)).toBeFocused()
  await pages.getByRole('button', { name: 'Previous page' }).click()
  await confirm(2, 50)
  await pages.getByRole('button', { name: 'Next page' }).click()
  await confirm(3, 50)
  await number(8).click()
  await confirm(8, 50)
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await size.click()
  await expect(page.getByRole('option')).toHaveText(['25', '50', '100', '200'])
  hold = true
  await page.getByRole('option', { name: '25', exact: true }).click()
  await expect.poll(() => !!release).toBe(true)
  await expect(number(8)).toHaveAttribute('aria-current', 'page')
  await expect(size).toBeDisabled()
  await expect(size).toHaveText('50', { useInnerText: true })
  await expect(grid.getByRole('link', { name: 'Order 351' })).toBeVisible()
  hold = false
  release!()
  await confirm(1, 25)
  await number(3).click()
  await confirm(3, 25)
  await page.reload()
  await confirm(3, 25)
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Sort order' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add field' }).click()
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await confirm(1, 25)
  expect(requests.at(-1)).toMatchObject({ sort: [{ field: 'name' }] })
  for (const limit of [100, 200]) {
    await size.click()
    await page.getByRole('option', { name: String(limit), exact: true }).click()
    await confirm(1, limit)
  }
  await page.setViewportSize({ width: 360, height: 720 })
  await size.click()
  await page.getByRole('option', { name: '25', exact: true }).click()
  await confirm(1, 25)
  await number(3).click()
  await confirm(3, 25)
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeInViewport({ ratio: 1 })
  expect(await pages.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
})

test('select all covers other live windows and keeps unchecked rows out of bulk operations', async ({ page }) => {
  const second = '07bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const row = { version: 1, id: query.offset ? second : id, values: { name: query.offset ? 'Second' : 'First', stage: 'new' } }
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items: [row], order: [row.id], total: 2, nextCursor: query.offset ? '' : 'next' } }))
    })
  })
  const selections: object[] = []
  await page.route('**/api/web/records/Order/selections', route => {
    selections.push(route.request().postDataJSON())
    return route.fulfill({ json: { count: 1, token: second } })
  })
  await page.goto('/crm/Order')
  const grid = page.getByRole('table')
  const all = grid.getByRole('checkbox', { name: 'Select all' })
  const pages = page.getByRole('navigation', { name: 'Record pages' })
  await expect(pages).toContainText('Total records 2')
  await expect(pages).toContainText('1–1')
  await all.check()
  await expect(grid.getByRole('row', { name: /First/ })).toHaveAttribute('data-state', 'selected')
  await expect(grid.getByRole('checkbox', { name: 'First' })).toBeChecked()
  await page.getByRole('button', { name: 'Next page' }).click()
  const row = grid.getByRole('checkbox', { name: 'Second' })
  await expect(row).toBeChecked()
  await expect(grid.getByRole('row', { name: /Second/ })).toHaveAttribute('data-state', 'selected')
  await expect(pages).toContainText('2–2')
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await row.uncheck()
  await expect(grid.getByRole('row', { name: /Second/ })).not.toHaveAttribute('data-state', 'selected')
  await expect(all).toHaveAttribute('aria-checked', 'mixed')
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Bulk operations' }).click()
  await expect(page.getByRole('dialog')).toContainText('Selected records · 1')
  expect(selections).toEqual([{ exclude: [second] }])
  const writes: unknown[] = []
  let finish: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  await page.route('**/api/web/records/Order/bulk', async route => {
    writes.push(route.request().postDataJSON())
    await pending
    await route.fulfill({ json: {} })
  })
  const bulk = page.getByRole('dialog', { name: 'Bulk operations' })
  await bulk.getByRole('combobox', { name: 'Field' }).click()
  await page.getByRole('option', { name: 'Subject' }).click()
  const value = bulk.getByLabel('Subject', { exact: true })
  await value.fill('Approved')
  const confirm = bulk.getByRole('button', { name: 'Confirm' })
  await confirm.click()
  try {
    await expect.poll(() => writes.length).toBe(1)
    await expect(value).toBeDisabled()
    await expect(confirm).toBeDisabled()
    expect(writes).toEqual([{ mode: 'atomic', action: 'update', token: second, values: { name: 'Approved' } }])
  } finally { finish!() }
  await expect(bulk).toBeHidden()
})

test('a pending search cannot select records from the previous table result', async ({ page }) => {
  let release: (() => void) | undefined
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const row = { version: 1, id, values: { name: query.search || 'First', stage: 'new' } }
      const publish = () => socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection,
        cursor: selection, page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
      if (query.search) release = publish
      else publish()
    })
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const first = table.getByRole('checkbox', { name: 'First' })
  const all = table.getByRole('checkbox', { name: 'Select all' })
  await expect(first).toBeEnabled()
  await page.getByRole('tab', { name: 'Table' }).hover()
  await filterView(page, 'Updated')
  await expect.poll(() => !!release).toBe(true)
  const progress = page.locator('.workspace-progress')
  await expect(progress).toBeVisible()
  await expect(first).toBeDisabled()
  await expect(all).toBeDisabled()
  release!()
  await expect(table.getByRole('checkbox', { name: 'Updated' })).toBeEnabled()
  await expect(progress).toBeHidden()
  await expect(all).toBeEnabled()
  await expect(all).not.toBeChecked()
})

test('table actions prefetch each displayed version once and target one record independently of selection', async ({ page, iam }) => {
  iam.preferences = { mode: 'dark', locale: 'en' }
  const second = 'c7361842-725b-4871-9e03-bcffb9e188ef'
  const run = '4efac0b4-a9bf-4c2b-9e5e-838bb27d3771'
  const first = { id, version: 5, values: { name: 'First', stage: 'new' } }
  const other = { id: second, version: 2, values: { name: 'Other', stage: 'new' } }
  const checks: object[] = []
  const submitted: object[] = []
  let removed = false
  let publish!: () => void
  await routeLive(page, ws => {
    let selection = 0
    let cursor = 0
    publish = () => {
      const items = removed ? [other] : [first, other]
      ws.send(JSON.stringify({ type: cursor ? 'update' : 'ready', cursor: ++cursor, selection,
        page: { items, total: items.length, order: items.map(item => item.id), nextCursor: '' } }))
    }
    ws.onMessage(() => { selection++; publish() })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'ship', label: 'Ship order', object: 'Order', scope: 'record', placements: ['button'], version: 3 },
    { key: 'bulk', label: 'Process orders', object: 'Order', scope: 'selection', placements: ['button'], version: 1 },
  ] } }))
  await page.route('**/api/web/actions/ship/*', route => {
    const req = route.request()
    submitted.push(req.postDataJSON())
    if (req.url().endsWith('/preview')) return route.fulfill({ json: { version: 3 } })
    expect(req.headers()['idempotency-key']).toBeTruthy()
    return route.fulfill({ status: 202, json: { id: run, version: 3 } })
  })
  await page.route('**/api/web/records/Order/capabilities', route => {
    checks.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: 'r', items: [
      { id: second, version: 3, actions: ['read', 'delete'] }, { id, version: 5, actions: ['read', 'delete'] },
    ] } })
  })
  await page.route('**/api/web/records/Order/' + id + '/lifecycle-preview', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 5, action: 'delete' })
    return route.fulfill({ json: { total: 3, counts: { Order: 1, Note: 2 } } })
  })
  await page.route('**/api/web/records/Order/' + id + '?version=5', async route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    removed = true
    await route.fulfill({ status: 204 })
    publish()
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const firstMenu = table.getByRole('button', { name: 'Record actions · First' })
  const otherMenu = table.getByRole('button', { name: 'Record actions · Other' })
  await expect(firstMenu).toBeVisible()
  const options = page.getByRole('button', { name: 'View options' })
  const [buttonColor, hoverColor] = await options.evaluate(button => {
    const style = getComputedStyle(button)
    return ['--popover', '--muted'].map(token => style.getPropertyValue(token).trim())
  })
  expect(hoverColor).not.toBe(buttonColor)
  await expect(options).toHaveCSS('background-color', buttonColor)
  await options.hover()
  await expect(options).toHaveCSS('background-color', hoverColor)
  const all = table.getByRole('checkbox', { name: 'Select all' })
  const title = table.getByRole('link', { name: 'First' })
  await expect(title).toHaveAttribute('href', '/crm/Order/record/' + id)
  await expect(title).toHaveCSS('font-weight', '500')
  await expect(title).toHaveCSS('text-decoration-line', 'none')
  const cells = table.getByRole('row', { name: /First/ }).getByRole('cell')
  await expect(table.locator('thead')).toHaveAttribute('data-slot', 'table-header')
  await expect(table.getByRole('columnheader', { name: 'Subject' })).toHaveAttribute('data-slot', 'table-head')
  await expect(table.getByRole('row', { name: /First/ })).toHaveAttribute('data-slot', 'table-row')
  await expect(cells.nth(2)).toHaveAttribute('data-slot', 'table-cell')
  await expect(cells.nth(0).getByRole('checkbox')).toBeVisible()
  await expect(cells.nth(1).getByRole('link')).toHaveText('First')
  await expect(cells.nth(2)).toHaveText('new')
  await expect(cells.last().getByRole('button')).toBeVisible()
  const fills = () => cells.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor))
  await page.mouse.move(0, 0)
  const box = (await cells.first().getByRole('checkbox').locator('span').first().boundingBox())!
  const dots = (await firstMenu.boundingBox())!
  const text = (await title.boundingBox())!
  expect(text.x).toBeGreaterThan(box.x + box.width)
  expect((await all.locator('span').first().boundingBox())!.x).toBe(box.x)
  expect(dots.width).toBe(32)
  expect(dots.height).toBe(32)
  const viewport = (await table.locator('..').boundingBox())!
  expect(dots.x + dots.width).toBeCloseTo(viewport.x + viewport.width - 6, 0)
  await expect(firstMenu).toHaveCSS('opacity', '0')
  const idle = (await fills())[0]
  await title.hover()
  await expect(options).toHaveCSS('background-color', buttonColor)
  await expect(firstMenu).toHaveCSS('background-color', buttonColor)
  await expect(firstMenu).toHaveCSS('opacity', '1')
  await expect(otherMenu).toHaveCSS('opacity', '0')
  expect((await title.boundingBox())!.x).toBe(text.x)
  await expect.poll(async () => (await fills())[0]).not.toBe(idle)
  await expect.poll(async () => new Set(await fills()).size).toBe(1)
  await firstMenu.hover()
  await expect.poll(async () => new Set(await fills()).size).toBe(1)
  await cells.first().hover()
  await expect(table.getByRole('row', { name: /First/ })).not.toHaveCSS('background-color', idle)
  await page.mouse.move(0, 0)
  await cells.first().getByRole('checkbox').focus()
  await page.keyboard.press('Tab')
  await expect(title).toBeFocused()
  await expect(firstMenu).toHaveCSS('opacity', '1')
  await table.getByRole('checkbox', { name: 'Other' }).focus()
  await page.keyboard.press('Shift+Tab')
  await expect(firstMenu).toBeFocused()
  await expect(firstMenu).toHaveCSS('opacity', '1')
  const checked = table.getByRole('checkbox', { name: 'Other' })
  await checked.check()
  await expect(all).toHaveAttribute('aria-checked', 'mixed')
  await all.click()
  await expect(all).toBeChecked()
  await expect(table.getByRole('checkbox', { name: 'First' })).toBeChecked()
  await all.click()
  await expect(checked).not.toBeChecked()
  await checked.check()
  const started = await page.evaluate(() => performance.now())
  await otherMenu.hover()
  await expect(otherMenu).not.toHaveAttribute('title')
  const hint = page.getByRole('tooltip')
  await expect(hint).toHaveCount(0)
  await expect(hint).toHaveText('Record actions · Other', { timeout: 2200 })
  await expect(otherMenu).toHaveCSS('filter', 'none')
  await expect(otherMenu).toHaveCSS('background-color', hoverColor)
  expect(await page.evaluate(() => performance.now()) - started).toBeGreaterThanOrEqual(950)
  expect(await hint.evaluate(node => {
    const style = getComputedStyle(node)
    return style.backgroundColor === style.getPropertyValue('--muted').trim()
  })).toBe(true)
  expect(checks).toEqual([{ ids: [id, second] }])
  await otherMenu.press('ArrowDown')
  const remove = page.getByRole('menuitem', { name: 'Move to trash' })
  await expect(page.getByRole('menuitem', { name: /The data has changed/ })).toBeDisabled()
  await expect(remove).toHaveCount(0)
  await page.keyboard.press('Escape')
  await firstMenu.click()
  await expectDanger(remove)
  await page.mouse.move(0, 0)
  await expect(firstMenu).toHaveCSS('opacity', '1')
  const trigger = (await firstMenu.boundingBox())!
  const surface = page.locator('[data-expanding-menu][aria-label="Record actions · First"]')
  const expanded = (await surface.boundingBox())!
  expect(expanded.x + expanded.width).toBeCloseTo(trigger.x + trigger.width / 2 + 18, 0)
  expect(expanded.y).toBeCloseTo(trigger.y + trigger.height / 2 - 18, 0)
  expect(expanded.width).toBeGreaterThan(trigger.width)
  await expect(surface).toHaveCSS('border-radius', '18px')
  await expect(surface).toHaveCSS('background-color', buttonColor)
  await expect(surface).toHaveCSS('animation-name', 'menu-unfold')
  const dotsPreview = surface.locator('.menu-dots')
  await expect(dotsPreview).toHaveCSS('animation-name', 'menu-dots')
  await expect(hint).toHaveCount(0)
  const firstItem = page.getByRole('menuitem', { name: 'Ship order' })
  expect((await firstItem.boundingBox())!.y).toBeLessThan(trigger.y + trigger.height / 2)
  const delays = () => surface.getByRole('menuitem').evaluateAll(items =>
    items.map(item => parseFloat(getComputedStyle(item).animationDelay)))
  const [firstDelay, lastDelay] = await delays()
  expect(firstDelay).toBeGreaterThan(0)
  expect(lastDelay).toBeGreaterThan(firstDelay)
  await expect(dotsPreview).toHaveCSS('opacity', '0')
  await expect(firstItem).toHaveCSS('opacity', '1')
  const spring = await surface.evaluateHandle(node => {
    const scales: number[] = []
    node.addEventListener('animationstart', event => {
      if (!(event instanceof AnimationEvent) || event.animationName !== 'menu-fold') return
      const fold = node.getAnimations().find(animation => animation instanceof CSSAnimation && animation.animationName === 'menu-fold')
      if (fold?.effect instanceof KeyframeEffect) {
        for (const frame of fold.effect.getKeyframes()) if (frame.scale !== undefined) scales.push(Number(frame.scale))
      }
    })
    return scales
  })
  await page.keyboard.press('Escape')
  await expect(surface).toHaveCount(0)
  const scales = await spring.jsonValue()
  expect(scales.at(-3)).toBeLessThan(1)
  expect(scales.at(-2)).toBeCloseTo(1.08)
  expect(scales.at(-1)).toBe(1)
  await page.setViewportSize({ width: 1280, height: 190 })
  await firstMenu.click()
  await expect(surface).toHaveAttribute('data-side', 'top')
  await expect(remove).toBeInViewport()
  expect(await delays()).toEqual([lastDelay, firstDelay])
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await firstMenu.click()
  await expect(surface).toHaveCSS('animation-name', 'none')
  await expect(remove).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Process orders' })).toHaveCount(0)
  const launched = page.waitForResponse('**/api/web/actions/ship/run')
  await page.getByRole('menuitem', { name: 'Ship order' }).click()
  expect((await launched).status()).toBe(202)
  await expect(page.getByRole('button', { name: 'Ship order', exact: true })).toBeEnabled()
  await expect(page.getByText('Process started', { exact: true })).toHaveCount(0)
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toHaveCount(0)
  expect(submitted).toEqual([{ id }])
  await expect(checked).toBeChecked()
  await firstMenu.press('ArrowDown')
  await expect(remove).toBeVisible()
  await page.keyboard.press('End')
  await expect(remove).toBeFocused()
  await expectDanger(remove)
  await page.keyboard.press('Enter')
  await expect(dialog).toContainText('Affected records · 3')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(removed).toBe(false)
  await firstMenu.click()
  await remove.click()
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(firstMenu).toHaveCount(0)
  await expect(checked).toBeChecked()
  await expect(page).toHaveURL('/crm/Order')
  expect(checks).toEqual([{ ids: [id, second] }])
})

test('opens authorized views in parallel with a slow schema and keeps the shell mounted on return', async ({ page }) => {
  const rail = page.locator('[data-shell=rail]')
  await page.goto('/crm/general')
  const before = await rail.elementHandle()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  await page.route('**/api/web/records/Order/schema', async route => {
    await gate
    await route.fallback()
  })
  // StrictMode can cancel and restart a read before it receives a response.
  page.on('response', response => {
    if (response.url().endsWith('/api/web/records/Order/views') && response.ok()) reads++
  })
  await rail.getByRole('button', { name: 'CRM', exact: true }).click()
  try {
    await expect(page).toHaveURL('/crm/Order')
    await expect.poll(() => reads).toBe(1)
    expect(await before.evaluate(node => node.isConnected)).toBe(true)
    await expect(page.getByTestId('work-area').getByRole('status').filter({ hasText: 'Loading' })).toHaveCSS('clip-path', 'inset(50%)')
    await expect(page.getByRole('tablist', { name: 'Views' })).toHaveCount(0)
  } finally { release() }
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
  expect(reads).toBe(1)
})

for (const width of [1280, 360]) test('switches objects without dropping the view bar or retaining the previous records at ' + width, async ({ page }) => {
  await page.setViewportSize({ width, height: 720 })
  const menu = page.locator('[data-shell=menu]')
  const area = page.getByTestId('work-area')
  const bar = page.locator('[data-shell=views]')
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions },
    { object: 'Client', navigation: true, label: 'Clients', actions },
  ] } }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/records/Client/schema', async route => {
    await gate
    await route.fulfill({ json: { ...schema, object: 'Client' } })
  })
  await page.route('**/api/web/records/Client/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.route('**/api/web/records/Client/capabilities', route => {
    expect(route.request().postDataJSON()).toEqual({ ids: [id] })
    return route.fulfill({ json: { revision: 'r', items: [{ id, version: 1, actions }] } })
  })
  let sendRows: (() => void) | undefined
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { object } = JSON.parse(String(message))
      const send = () => socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [{ id, version: 1, values: { name: object === 'Order' ? 'Old order' : 'New client' } }],
          order: [id], total: 1, nextCursor: '' } }))
      if (object === 'Client') sendRows = send
      else send()
    })
  })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/crm/Order')
  const row = page.getByRole('row', { name: /Old order/ })
  await expect(row).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const bounds = await bar.boundingBox()
  const shell = await area.elementHandle()
  const head = page.locator('thead')
  const before = (await head.boundingBox())!
  const surface = page.getByRole('table').locator('..')
  const surfaceBox = await surface.boundingBox()
  const background = await row.evaluate(element => getComputedStyle(element).backgroundColor)
  const backdrop = page.locator('[data-table-backdrop]')
  const footer = (await page.getByRole('navigation', { name: 'Record pages' }).boundingBox())!
  const paintedHeight = footer.y + footer.height - before.y
  const checkBackdrop = async () => {
    await expect(backdrop).toHaveCSS('background-color', background)
    await expect(backdrop).toHaveCSS('border-radius', '10px')
    expect(await backdrop.boundingBox()).toEqual({ ...before, width: surfaceBox!.width, height: paintedHeight })
  }
  const exchange = bar.locator('[aria-label="Import and export"]')
  const exchangeBounds = await exchange.boundingBox()
  expect(exchangeBounds).toBeTruthy()
  const heading = await head.evaluate(element => getComputedStyle(element).backgroundColor)
  try {
    await menu.getByRole('button', { name: 'Clients' }).click()
    await expect(area.getByRole('heading', { name: 'Clients', level: 1 })).toBeVisible()
    await expect(row).toHaveCount(0)
    await expect(bar).toBeVisible()
    await expect(bar.locator('[data-tab-pill]')).toBeVisible()
    expect(await bar.boundingBox()).toEqual(bounds)
    await expect(area.getByRole('status').filter({ hasText: 'Loading' })).toHaveCSS('clip-path', 'inset(50%)')
    expect(await exchange.boundingBox()).toEqual(exchangeBounds)
    await expect(exchange.locator('button:visible')).toHaveCount(width === 360 ? 0 : 2)
    const pendingHeader = page.locator('[data-table-backdrop] + div')
    await expect(pendingHeader).toHaveCSS('border-top-left-radius', '10px')
    await expect(pendingHeader).toHaveCSS('border-top-right-radius', '10px')
    // The toolbar and column backdrop stay put even before the schema is available.
    const color = await page.evaluate(({ x, y, height }) =>
      getComputedStyle(document.elementFromPoint(x + 10, y + height / 2)!).backgroundColor, before)
    expect(color).toBe(heading)
    await checkBackdrop()
  } finally { release() }
  await expect.poll(() => !!sendRows).toBe(true)
  await expect(bar.getByRole('tab', { name: 'Table' })).toBeVisible()
  await expect(head).toContainText('Subject')
  await expect(page.locator('tbody tr')).toHaveCount(0)
  await expect(page.getByRole('table')).toHaveAttribute('aria-busy', 'true')
  await expect(page.locator('.workspace-progress')).toBeVisible()
  await expect(surface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await checkBackdrop()
  const mounted = await head.elementHandle()
  sendRows!()
  await expect(page.getByRole('row', { name: /New client/ })).toBeVisible()
  expect(await exchange.boundingBox()).toEqual(exchangeBounds)
  await expect(surface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(backdrop).toBeHidden()
  await expect(page.getByRole('table')).not.toHaveAttribute('aria-busy', 'true')
  await expect(page.locator('.workspace-progress')).toBeHidden()
  expect(await mounted.evaluate(node => node.isConnected)).toBe(true)
  expect(await head.boundingBox()).toEqual(before)
  expect(await bar.boundingBox()).toEqual(bounds)
  expect(await shell.evaluate(node => node.isConnected)).toBe(true)
})

test('switches named views without flashing loading or showing rows from another view', async ({ page }) => {
  await savedRowViews(page)
  const photo = { type: 'image', multiple: false, create: true, update: true, settings: { mode: 'avatar' }, attributes: [] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, photo } } }))
  let pageConnections = 0
  let sendGallery: (() => void) | undefined
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!selection && !query.includeTotal) pageConnections++
      const frame = JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [{ id, version: selection, values: { name: query.includeAvatar ? 'Gallery row' : 'List row' } }],
          order: [id], total: 1, nextCursor: '' } })
      if (query.includeAvatar) sendGallery = () => socket.send(frame)
      else socket.send(frame)
    })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('row', { name: /List row/ })).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const tabs = page.getByRole('tablist', { name: 'Views' })
  const gallery = tabs.getByRole('tab', { name: 'Gallery' })
  const initial = await gallery.boundingBox()
  await tabs.getByRole('tab', { name: 'List' }).click()
  await expect(page.getByRole('listitem').filter({ hasText: 'List row' })).toBeVisible()
  expect(await gallery.boundingBox()).toEqual(initial)
  const firstFrame = await gallery.evaluate(tab => new Promise<string>(resolve => {
    if (!(tab instanceof HTMLElement)) throw new Error('Expected an HTML tab')
    tab.click()
    requestAnimationFrame(() => {
      const status = document.querySelector('[role=tabpanel] [role=status]')
      resolve(status ? getComputedStyle(status).clipPath : 'absent')
    })
  }))
  expect(firstFrame).toBe('inset(50%)')
  const panel = page.getByRole('tabpanel', { name: 'Gallery' })
  await expect(panel.getByRole('status')).toHaveCSS('clip-path', 'inset(50%)')
  await expect(panel).not.toContainText('List row')
  await expect.poll(() => !!sendGallery).toBe(true)
  expect(pageConnections).toBe(2)
  sendGallery!()
  await expect(panel.getByRole('article')).toContainText('Gallery row')
  await expect(panel.getByRole('status')).toHaveCount(0)
  expect(await gallery.boundingBox()).toEqual(initial)
})

test('List keeps its left edge and fits beside a docked card and on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 1650, height: 900 })
  await savedRowViews(page)
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const table = page.getByRole('table')
  await expect(table).toBeVisible()
  expect((await table.boundingBox())!.width).toBeGreaterThan(960)
  await bar.getByRole('tab', { name: 'List' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'First' })
  const filters = page.locator('[data-shell=filters]')
  await expectListFit(filters, row)
  const frame = (await bar.boundingBox())!
  // The background extends past the last row to the edge of the work area.
  expect((await page.getByRole('tabpanel', { name: 'List' }).boundingBox())!.width).toBe(frame.width)
  for (const available of [961, 960, 959]) {
    await page.setViewportSize({ width: frame.x + 20 + available, height: 900 })
    await expectListFit(filters, row)
  }
  await page.setViewportSize({ width: 1650, height: 900 })
  await row.getByRole('button', { name: 'First' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card).toBeVisible()
  await expect.poll(async () => (await bar.boundingBox())!.width).toBeLessThan(960)
  await expectListFit(filters, row)
  const options = bar.getByRole('button', { name: 'View options' })
  const trigger = (await options.boundingBox())!
  await options.click()
  const menu = page.getByRole('menu')
  await expect(menu).toBeInViewport({ ratio: 1 })
  expect(await options.boundingBox()).toEqual(trigger)
  await expectViewMenuOrigin(menu, trigger)
  await menu.getByRole('menuitem', { name: 'Configure' }).click()
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  await expect(dialog).toBeInViewport({ ratio: 1 })
  const bounds = (await dialog.boundingBox())!
  expect(bounds.x + bounds.width / 2).toBeCloseTo(1650 / 2, 0)
  expect(bounds.y + bounds.height / 2).toBeCloseTo(900 / 2, 0)
  await page.keyboard.press('Escape')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(card).toBeHidden()
  await page.setViewportSize({ width: 360, height: 760 })
  await expectListFit(filters, row)
  await bar.getByRole('button', { name: 'Select records' }).click()
  await expect(row.getByRole('checkbox')).toBeInViewport()
})

test('one live row can be selected in a table and opened from the line or gallery presentation', async ({ page, iam }) => {
  iam.preferences = { mode: 'light', 'light.roles.primary': 'teal',
    'light.colors.recordLink': { palette: 'red', shade: '700' }, 'light.colors.accent': { palette: 'orange', shade: '500' } }
  await page.setViewportSize({ width: 1650, height: 900 })
  await savedRowViews(page)
  await page.goto('/crm/Order')
  const tabs = page.getByRole('tablist', { name: 'Views' })
  const menu = page.getByRole('button', { name: 'View options' })
  const table = tabs.getByRole('tab', { name: 'Table' })
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
  const panel = page.getByRole('tabpanel').filter({ has: page.locator('article, table, [role=listitem]') }).first()
  await expect(panel).toHaveCSS('padding-top', '5px')
  await expect(panel).toHaveCSS('padding-left', '10px')
  const fullWidth = (await panel.boundingBox())!.width
  const inset = await panel.evaluate(node => getComputedStyle(node).paddingBottom)
  expect(inset).toBe('5px')
  const link = page.getByRole('link', { name: 'First', exact: true })
  await expect(link).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  await expect(link).toHaveCSS('font-weight', '500')
  await link.hover()
  await expect(link).toHaveCSS('color', 'oklch(0.563 0.23968 259.815)')
  await expect(link).toHaveCSS('text-decoration-line', 'none')
  // Return as soon as the URL changes. The card session can have started
  // even when the router has yet to commit the record page.
  await link.press('Enter')
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
  await page.getByRole('row', { name: /First/ }).getByRole('checkbox').check()
  await expect(table).toHaveText('Table')
  await link.focus()
  await expect(link).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  const list = tabs.getByRole('tab', { name: 'List' })
  await list.click()
  const row = page.getByRole('listitem').filter({ hasText: 'First' })
  await expect(row).toBeVisible()
  await expect(page.locator('[data-record-panel]')).toHaveCount(0)
  await expect(panel).toHaveCSS('padding-top', inset)
  await expect(row.getByRole('checkbox')).toHaveCount(0)
  await list.hover()
  await page.getByRole('button', { name: 'Select records' }).click()
  await expect(row.getByRole('checkbox')).not.toBeChecked()
  await row.getByRole('checkbox').check()
  await expect(page).toHaveURL('/crm/Order')
  await expect(list).toHaveText('List')
  await list.hover()
  await menu.click()
  await expect(page.getByRole('menuitem', { name: 'Single line' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const title = row.getByRole('button', { name: 'First' })
  await title.hover()
  await expect(title).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  await expect(title).toHaveCSS('font-weight', '500')
  await expect(title).toHaveCSS('text-decoration-line', 'none')
  await row.click({ position: { x: 4, y: 4 } })
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
  await tabs.getByRole('tab', { name: 'Gallery' }).click()
  const card = page.getByRole('article').filter({ hasText: 'First' })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button', { name: 'First', exact: true })).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  const idleBackground = await card.evaluate(tile => getComputedStyle(tile).backgroundColor)
  const idleOutline = await card.evaluate(tile => getComputedStyle(tile).outline)
  await expect(panel).toHaveCSS('padding-top', inset)
  await expect(card.locator('img')).toHaveCount(0)
  await expect(card.getByRole('checkbox')).toHaveCount(0)
  await tabs.getByRole('tab', { name: 'Gallery' }).hover()
  await page.getByRole('button', { name: 'Select records' }).click()
  await expect(card.getByRole('checkbox')).not.toBeChecked()
  await card.getByRole('checkbox').check()
  await expect(tabs.getByRole('tab', { name: 'Gallery' })).toHaveText('Gallery')
  await expect(card).not.toHaveAttribute('aria-current')
  await card.getByRole('checkbox').uncheck()
  await expect(card).not.toContainText(id.slice(0, 8))
  const { width, height } = (await card.boundingBox())!
  await expect(page.locator('[data-record-panel]')).toHaveCount(0)
  const area = (await panel.boundingBox())!.width
  expect(area).toEqual(fullWidth)
  await card.getByRole('button', { name: 'First' }).click()
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await expect(page.getByRole('region', { name: 'Record' })).toBeVisible()
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeLessThan(area)
  await expect(card).toHaveCSS('width', width + 'px')
  await expect(card).toHaveCSS('height', height + 'px')
  const close = page.getByRole('region', { name: 'Record' }).getByRole('button', { name: 'Close', exact: true })
  await close.hover()
  await close.focus()
  await expect(card).toHaveAttribute('aria-current', 'true')
  await expect(card).toHaveCSS('background-color', idleBackground)
  await expect(card).toHaveCSS('outline-style', 'solid')
  await expect(card).toHaveCSS('outline-width', '2px')
  const outline = await card.evaluate(tile => getComputedStyle(tile).outline)
  await card.hover()
  await expect(card).not.toHaveCSS('background-color', idleBackground)
  await expect(card).toHaveCSS('outline', outline)
  await expect(close).toBeFocused()
  await close.click()
  await expect(card).not.toHaveAttribute('aria-current')
  await expect(card).toHaveCSS('outline', idleOutline)
})

test('gallery keeps all 18 tiles the same size across six and four columns when docking a record', async ({ page }) => {
  await page.setViewportSize({ width: 2277, height: 1000 })
  await savedRowViews(page)
  const delivery = { ...fields.name, settings: { label: 'Delivery instructions' },
    attributes: [{ ...fields.name.attributes[0], key: 'delivery' }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, delivery },
  } }))
  const rows = Array.from({ length: 18 }, (_, i) => ({
    id: i ? '439d64f1-2432-4453-a3ba-' + String(i).padStart(12, '0') : id, version: 1,
    values: { name: i === 2 ? 'Order for the warehouse at the second distribution center' : 'Order ' + (i + 1),
      stage: steps[i % steps.length], delivery: i === 4
      ? 'Call the warehouse before delivery and leave the signed documents with the supervisor at the east entrance.'
      : 'Reception' },
  }))
  await routeLive(page, socket => {
    let selection = 0
    let record: string | undefined
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if ('field' in request) return
      record ??= request.id
      const items = record ? rows.filter(row => row.id === record) : rows
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'Gallery', exact: true }).click()
  const tiles = page.getByRole('tabpanel', { name: 'Gallery' }).getByRole('article')
  await expect(tiles).toHaveCount(rows.length)
  await page.evaluate(() => document.fonts.ready)
  async function measure(columns: number) {
    await expect.poll(() => tiles.evaluateAll(nodes => new Set(nodes.map(node => node.getBoundingClientRect().left)).size)).toBe(columns)
    const layout = await tiles.evaluateAll((nodes, columns) => {
      const area = nodes[0].closest('section')!.getBoundingClientRect()
      const boxes = nodes.map(node => node.getBoundingClientRect())
      const { width, height } = boxes[0]
      const ends = boxes.filter((_, index) => (index + 1) % columns === 0)
      const instructions = (index: number) => nodes[index].querySelectorAll('dd')[1].getBoundingClientRect()
      return {
        width, height, area: area.width, count: boxes.length,
        headings: nodes.map(node => {
          const heading = node.querySelector('h3')!
          return { width: heading.getBoundingClientRect().width, height: heading.closest('header')!.getBoundingClientRect().height }
        }),
        uniform: boxes.every(box => box.width === width && box.height === height),
        rightGap: Math.max(...ends.map(box => Math.abs(area.right - box.right))),
        stacked: nodes.every(node => {
          const [first, second] = Array.from(node.querySelectorAll('dl > div'), field => field.getBoundingClientRect())
          return first.left === second.left && first.bottom <= second.top
        }),
        // The tall fifth tile moves to a different row in the narrower layout.
        wrapped: instructions(4).height > instructions(0).height,
      }
    }, columns)
    expect(layout).toMatchObject({ count: rows.length, uniform: true, stacked: true, wrapped: true })
    expect(layout.rightGap).toBeLessThanOrEqual(1)
    return layout
  }
  const initial = await measure(6)
  expect(Math.abs(initial.area - 1943)).toBeLessThan(32)
  expect(initial.headings[2].height).toBeGreaterThan(initial.headings[0].height)
  await page.getByRole('button', { name: 'Select records' }).click()
  await expect(tiles.getByRole('checkbox')).toHaveCount(rows.length)
  expect(await measure(6)).toEqual(initial)
  await page.getByRole('button', { name: 'Clear selection' }).click()
  await expect(tiles.getByRole('checkbox')).toHaveCount(0)
  expect(await measure(6)).toEqual(initial)
  await tiles.first().getByRole('button', { name: 'Order 1', exact: true }).click()
  const panel = page.getByRole('region', { name: 'Record' })
  // Four columns already fit before the slide finishes. Measure at the final dock width.
  await expect(panel).toHaveCSS('transform', 'none')
  expect(await measure(4)).toMatchObject({ width: initial.width, height: initial.height })
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toBeHidden()
  expect(await measure(6)).toEqual(initial)
})

test('CSV validation shows retained reasons with their sheet positions and omitted count', async ({ page, iam, context }) => {
  const preview = { headers: ['Subject'], sample: [['Trial']], rows: 21, invalidRows: 0, errors: [],
    matches: { matched: 0, missing: 0, ambiguous: 0 }, columns: [{ column: 0, suggestedType: 'short_text' }] }
  const errors = Array.from({ length: 20 }, (_, i) => ({ row: i + 2, field: 'name', code: 'required' }))
  const diagnostic = { eventId: id, code: 'invalid_sheet', truncated: true, additional: 1,
    reasons: errors.map(({ row, code }) => ({
      row, code, target: { scope: 'record', objectKey: 'Order', path: ['name'] },
      // A malformed first message must leave its code, the other rows and the event available.
      message: row === 2 ? { key: code, params: { fields: [['private']] } } : { key: code },
    })) }
  let read = false
  await page.route('**/api/web/jobs/imports/preview', route => {
    const json = read ? { ...preview, invalidRows: 21, errors, diagnostic } : preview
    read = true
    return route.fulfill({ json })
  })
  await page.goto('/crm/Order')
  await page.locator('[data-shell=views]').getByRole('button', { name: 'Import', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByLabel('Worksheet').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from('Subject\nTrial') })
  await modal.getByRole('button', { name: 'Read columns' }).click()
  await modal.getByRole('button', { name: 'Validate rows' }).click()
  await expect(modal.getByText('Some reasons were omitted · +1')).toBeVisible()
  await expect(modal.getByText('Row 21 · Subject')).toBeVisible()
  await expect(modal.getByRole('button', { name: 'Copy safe details' })).toBeVisible()
  await expect(modal.getByRole('button', { name: 'Start import' })).toHaveCount(0)
  await page.route(/\/api\/web\/notifications(?:\?limit=20)?$/, route => route.fulfill({ json: { items: [], unread: 0 } }))
  // Reload outside the object after access is withdrawn. History belongs to
  // the recipient and must not dereference any record or field.
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.route('**/api/web/records/Order/**', route => route.fulfill({ status: 403, json: { error: 'forbidden' } }))
  // The default landing page may open Order itself. Use an unrelated
  // destination and observe the entire reload, including history hydration.
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'revoked', items: [] } }))
  const reads: string[] = []
  page.on('request', request => {
    if (request.url().includes('/records/Order/')) reads.push(request.url())
  })
  iam.preferences = { locale: 'ru' }
  await page.goto('/crm/profile')
  const bell = page.locator('[data-shell=rail]').getByRole('button', { name: 'Уведомления' })
  await expect(bell).toBeVisible()
  await bell.click()
  const history = page.getByRole('dialog', { name: 'Уведомления', exact: true })
  await expect(history.getByText(/Строка источника 2 · Subject · Заполните/)).toBeVisible()
  await expect(history.getByText(/Строка источника 21 · Subject · Заполните/)).toBeVisible()
  await history.getByRole('button', { name: 'Скопировать безопасные подробности' }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toContain(id)
  expect(copied).toContain('Subject')
  expect(copied).toContain('Строка источника 21')
  expect(copied).not.toContain('private')
  expect(copied).not.toContain('Trial')
  expect(reads).toEqual([])
})

for (const locale of ['en', 'ru']) test('CSV import offers Windows-1251 only in legacy mode and reviews the new format before applying · ' + locale, async ({ page, iam }) => {
  iam.preferences = { locale }
  const ru = locale === 'ru'
  const digest = '3'.repeat(64)
  const requests: string[] = []
  await page.route('**/api/web/jobs/imports/*', async route => {
    const request = route.request()
    const body = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData()
    const options = JSON.parse(String(body.get('options')))
    expect(options).toMatchObject({ object: 'Order', format: 'csv' })
    if (!requests.length) expect(options).toMatchObject({ legacy: true, encoding: 'windows-1251' })
    else {
      expect(options).not.toHaveProperty('legacy')
      expect(options).not.toHaveProperty('encoding')
    }
    if (options.mapping) expect(options.mapping).toEqual([{ column: 0, field: 'name' }])
    if (request.url().endsWith('/apply')) {
      requests.push('apply')
      expect(options.digest).toBe(digest)
      return route.fulfill({ status: 202, json: { id, state: 'succeeded', processed: 1 } })
    }
    requests.push(options.mapping ? 'validate' : 'read')
    return route.fulfill({ json: { headers: ['Subject'], sample: [['Trial']], rows: 1, invalidRows: 0, errors: [],
      matches: { matched: 0, missing: 0, ambiguous: 0 }, columns: [{ column: 0, suggestedType: 'short_text' }],
      digest: options.mapping ? digest : undefined } })
  })
  await page.goto('/crm/Order')
  const views = page.locator('[data-shell=views]')
  await views.getByRole('button', { name: ru ? 'Импорт' : 'Import', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByLabel(ru ? 'Файл таблицы' : 'Worksheet').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from('Subject\nTrial') })
  const legacy = modal.getByRole('checkbox', { name: ru ? /Старый формат таблицы/ : /Legacy worksheet/ })
  const encoding = modal.getByRole('combobox', { name: ru ? 'Кодировка' : 'Encoding' })
  await expect(encoding).toHaveCount(0)
  await legacy.click()
  await encoding.click()
  await page.getByRole('option', { name: 'windows-1251' }).click()
  await modal.getByRole('button', { name: ru ? 'Прочитать столбцы' : 'Read columns' }).click()
  await expect(modal.getByText('Trial')).toBeVisible()
  await legacy.click()
  await expect(encoding).toHaveCount(0)
  await expect(modal.getByText('Trial')).toHaveCount(0)
  await modal.getByRole('button', { name: ru ? 'Прочитать столбцы' : 'Read columns' }).click()
  await modal.getByRole('button', { name: ru ? 'Проверить строки' : 'Validate rows' }).click()
  await modal.getByRole('button', { name: ru ? 'Запустить импорт' : 'Start import' }).click()
  await expect(modal.getByText(ru ? 'Обработано строк: 1' : 'Processed rows: 1')).toBeVisible()
  expect(requests).toEqual(['read', 'read', 'validate', 'apply'])
})

test('a failed background CSV import keeps the same worksheet row in the dialog, copy and history', async ({ page, context, iam }) => {
  const preview = { headers: ['Subject'], sample: [['Trial']], rows: 1, invalidRows: 0, errors: [],
    matches: { matched: 0, missing: 0, ambiguous: 0 }, columns: [{ column: 0, suggestedType: 'short_text' }] }
  const diagnostic = { eventId: id, code: 'permanent_failure', reasons: [
    { row: 2, code: 'required', target: { scope: 'record', objectKey: 'Order', path: ['name'] }, message: { key: 'required' } },
  ] }
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  let read = false
  await page.route('**/api/web/jobs/imports/preview', route => {
    const json = read ? { ...preview, digest: '3'.repeat(64) } : preview
    read = true
    return route.fulfill({ json })
  })
  await page.route('**/api/web/jobs/imports/apply', route => route.fulfill({ status: 202, json: { id, state: 'queued', processed: 0 } }))
  await page.route('**/api/web/jobs/' + id, route => route.fulfill({ json: { id, state: 'failed', processed: 0, diagnostic,
    rowFailure: { row: 1, sourceRow: 2, issues: [{ field: 'name', code: 'required' }] } } }))
  await page.goto('/crm/Order')
  await page.locator('[data-shell=views]').getByRole('button', { name: 'Import', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByLabel('Worksheet').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from('Subject\nTrial') })
  for (const name of ['Read columns', 'Validate rows', 'Start import']) await modal.getByRole('button', { name, exact: true }).click()
  await expect(modal.getByText('Row 2', { exact: true })).toBeVisible()
  await modal.getByRole('button', { name: 'Copy safe details' }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(JSON.parse(copied).reasons).toMatchObject([{ row: 2, code: 'required', message: 'Source row 2 · Subject · Fill in this field.' }])
  expect(copied).not.toContain('Trial')
  await page.route(/\/api\/web\/notifications(?:\?limit=20)?$/, route => route.fulfill({ json: { items: [], unread: 0 } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'revoked', items: [] } }))
  iam.preferences = { locale: 'ru' }
  await page.goto('/crm/profile')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Уведомления' }).click()
  const history = page.getByRole('dialog', { name: 'Уведомления', exact: true })
  await expect(history.getByText(/Строка источника 2 · Subject · Заполните/)).toBeVisible()
  await expect(history.getByRole('button', { name: 'Скопировать безопасные подробности' })).toHaveCount(1)
})

test('the working list still exports its own columns as XLSX', async ({ page }) => {
  await page.route('**/api/web/jobs/exports/file', route => {
    const request = route.request()
    expect(request.postDataJSON()).toMatchObject({ object: 'Order', format: 'xlsx',
      columns: [{ field: 'name', header: 'Updated heading' }, { field: 'stage', header: 'Stage' }] })
    return route.fulfill({ status: 202, json: { id, state: 'succeeded', processed: 1 } })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
  await page.locator('[data-shell=views]').getByRole('button', { name: 'Export', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const headings = dialog.getByRole('button', { name: 'Column order and headings' })
  await headings.click()
  const subject = dialog.getByRole('textbox', { name: /Subject/ })
  const submit = dialog.getByRole('button', { name: 'Start export' })
  await expect(submit).toBeEnabled()
  await subject.clear()
  await expect(subject).toHaveAccessibleDescription('Fill in this field.')
  await expect(submit).toBeDisabled()
  await subject.fill('   ')
  await expect(subject).toHaveAccessibleDescription('Fill in this field.')
  await headings.click()
  await expect(dialog.getByText('Fill in this field.')).toBeVisible()
  await expect(submit).toBeDisabled()
  await headings.click()
  await subject.fill('X'.repeat(256))
  await expect(subject).toHaveAttribute('aria-invalid', 'true')
  await expect(submit).toBeDisabled()
  await headings.click()
  await expect(dialog.getByText('Enter at most 255 characters.')).toBeVisible()
  await headings.click()
  await subject.fill('Updated heading')
  await expect(subject).not.toHaveAttribute('aria-invalid', 'true')
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(dialog.getByRole('button', { name: 'Download' })).toBeEnabled()
  await expect(page).toHaveURL('/crm/Order')
})

test('a minimal receipt closes the table cell after a lost response', async ({ page }) => {
  const { table, input, publish } = await editableTable(page)
  let attempts = 0
  await page.route('**/api/web/records/Order/' + id, route => {
    if (++attempts === 1) return route.abort()
    publish({ memo: 'Confirmed' })
    return route.fulfill({ status: 204, headers: { 'Preference-Applied': 'return=minimal' } })
  })
  await table.getByRole('cell', { name: 'Original' }).dblclick()
  await input.fill('Confirmed')
  await input.press('Enter')
  await expect(page.getByText(/Changes saved/)).toBeVisible()
  await expect(input).toHaveCount(0)
  await expect(table.getByRole('cell', { name: 'Confirmed' })).toBeVisible()
  expect(attempts).toBe(2)
})

test('an inline editor keeps a concurrent draft on cancellation and reconciles only its column', async ({ page }) => {
  const { table, input, publish, writes, capabilities } = await editableTable(page)
  await table.getByRole('cell', { name: 'Original' }).dblclick()
  await input.fill('My memo')
  publish({ memo: 'New memo', unitsValue: 126 })
  await expect(table.getByRole('cell', { name: '126' })).toBeVisible()
  await input.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('New memo')
  await expect(dialog).toContainText('My memo')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(input).toHaveValue('My memo')
  expect(writes).toEqual([])
  await input.press('Enter')
  await dialog.getByRole('button', { name: 'Replace with mine' }).click()
  await expect(table.getByRole('cell', { name: 'My memo' })).toBeVisible()
  expect(writes).toEqual([{ version: 2, values: { memo: 'My memo' } }])
  await expect.poll(capabilities).toBe(3)
})

for (const early of [true, false]) test('a table cell receives a minimal receipt with revocation first: ' + early, async ({ page }) => {
  const { table, input, revoke, capabilities } = await editableTable(page)
  const writes: { key: string; body: unknown }[] = []
  await page.route('**/api/web/records/Order/' + id, async route => {
    const req = route.request()
    writes.push({ key: req.headers()['idempotency-key'], body: req.postDataJSON() })
    if (writes.length === 1) return route.abort()
    expect(req.headers().prefer).toBe('return=minimal')
    if (early) {
      revoke()
      await expect(input).toHaveCount(0)
    }
    return route.fulfill({ status: 204, headers: { 'Preference-Applied': 'return=minimal' } })
  })
  await table.getByRole('cell', { name: 'Original' }).dblclick()
  await input.fill('Confirmed')
  expect(capabilities()).toBe(1)
  await input.press('Enter')
  await expect(page.getByText(/Changes saved/)).toBeVisible()
  if (!early) revoke()
  await expect(input).toHaveCount(0)
  await expect(table.getByRole('cell', { name: 'Original' })).toHaveCount(0)
  await expect(page.getByText(/data has changed/i)).toHaveCount(0)
  await expect.poll(capabilities).toBe(2)
  expect(writes).toEqual([{ key: expect.any(String), body: { version: 1, values: { memo: 'Confirmed' } } }, writes[0]])
})

test('assigned table tags keep the live search, sort, disjunction, manual rule and favorite', async ({ page }) => {
  const sort = [{ field: 'name', desc: true }]
  const base = { op: 'or', args: ['new', 'work'].map(value => ({ field: 'stage', op: 'eq', value })) }
  const favorite = { field: 'stage', op: 'eq', value: 'new' }
  const manual = { field: 'name', op: 'eq', value: 'Studio One' }
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: listId, name: 'Open', scope: 'personal', editable: true, version: 1, sort, filter: base },
      { id, name: 'Priority', scope: 'shared', version: 1, editable: false, smartFilter: true, filter: favorite }],
    preferences: { version: 1, defaultId: listId, favorites: [id] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, tagField: 'tags', fields: { ...fields, tags: { type: 'multi_enum', multiple: true, create: true, update: true,
      attributes: [{ key: 'tags', role: 'value', kind: 'json', sortable: false, operators: ['contains'] }] } },
  } }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 1, items: [
    { key: 'first', label: 'Blue tag', color: 'blue', active: true },
    { key: 'second', label: 'Red tag', color: 'red', active: true },
  ] } }))
  let query: unknown
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const input = JSON.parse(String(message))
      if (!input.query) return
      query = input.query
      const items = [{ id, version: 1, values: { name: 'Studio One', stage: 'new', tags: ['first', 'second'] } }]
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await filterView(page, 'Studio')
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Filter' })
  await dialog.getByRole('combobox', { name: 'Value', exact: true }).fill('Studio One')
  await dialog.getByRole('button', { name: 'Apply', exact: true }).click()
  const tools = page.locator('[data-shell=filters]')
  await tools.getByRole('button', { name: 'Priority' }).click()
  const match = async (...keys: string[]) => {
    const args = [base, { op: 'and', args: [manual, favorite] }, ...keys.map(value => ({ field: 'tags', op: 'contains', value }))]
    await expect.poll(() => query).toMatchObject({ search: 'Studio', sort, filter: { op: 'and', args } })
    await expect(tools.getByRole('button', { name: 'Show all' })).toHaveCount(keys.length)
  }
  const row = page.getByRole('row').filter({ hasText: 'Studio One' })
  await match()
  await row.getByRole('button', { name: 'Blue tag' }).click()
  await match('first')
  await row.getByRole('button', { name: 'Blue tag' }).click()
  await row.getByRole('button', { name: 'Red tag' }).click()
  await match('first', 'second')
  await tools.getByRole('button', { name: 'Remove · Blue tag' }).click()
  await match('second')
  await tools.getByRole('button', { name: 'Remove · Red tag' }).click()
  await match()
})
