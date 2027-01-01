import type { Page } from '@playwright/test'
import { expect, test } from './iam'

const revision = 'a'.repeat(64)
const object = 'Deal'
const scope = { revision, cursor: 9, acl: 1, objects: [object] }

async function dashboardDeals(page: Page, withParent = false) {
  await page.routeWebSocket('**/api/web/live', socket => socket.onMessage(() => {
    socket.send(JSON.stringify({ type: 'ready', cursor: 9 }))
  }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: [{ object, navigation: true, label: 'Deals', actions: ['read'] }],
  } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object, revision, titleField: 'name', maxHops: 2, fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'Name' },
        attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }] },
      city: { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'City' },
        attributes: [{ key: 'city', role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }] },
      ...withParent && { parent: { type: 'relation', relation: 'one', targets: [object], multiple: false,
        create: true, update: true, settings: { label: 'Parent' }, attributes: [
          { key: 'parentId', role: 'id', kind: 'uuid', sortable: false },
          { key: 'parentName', role: 'name', kind: 'text', sortable: false },
        ] } },
    },
  } }))
}

test('dashboard saves a resized metric, uses its server drilldown and keeps desktop geometry after a narrow view', async ({ iam, page }) => {
  iam.state = 'authenticated'
  await dashboardDeals(page)
  const drilldown = { search: 'Echo', filter: { field: 'name', op: 'eq', value: 'Echo Studios' } }
  const drilldownFields: string[][] = []
  await page.route('**/api/web/presentation/analytics', async route => {
    const body = route.request().postDataJSON()
    expect(body.object).toBe(object)
    if (body.kind === 'metric') {
      expect(body.query).toEqual({ search: 'Echo' })
      expect(body.measures).toEqual([{ op: 'count' }])
      return route.fulfill({ json: { scope, groups: [{ keys: [], values: [1], drilldown }] } })
    }
    expect(body.kind).toBe('records')
    expect(body.query).toMatchObject(drilldown)
    drilldownFields.push(body.query.fields)
    await route.fulfill({ json: { scope, records: { items: [
      { id: '1c575f49-85c3-493f-9539-f04e01f3cbaf', version: 1, values: { name: 'Echo Studios', city: body.query.fields.includes('city') ? 'Paris' : undefined } },
    ] } } })
  })
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.goto('/crm/dashboard')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const select = async (option: string) => {
    await button('View options').click()
    await page.getByRole('menuitem', { name: option }).click()
  }
  await select('Customize for me')
  const capsule = page.getByRole('tablist').locator('..')
  const indicator = capsule.locator('[data-tab-pill]')
  await expect(indicator).toBeVisible()
  const right = await capsule.evaluate(element => element.getBoundingClientRect().right)
  for (const part of [capsule, indicator, button('View options'), button('Add tab')]) {
    const { x, width, height } = (await part.boundingBox())!
    expect(await part.evaluate(element => parseFloat(getComputedStyle(element).borderRadius))).toBeGreaterThanOrEqual(height / 2)
    if (part === capsule || part === indicator) continue
    expect(x).toBeGreaterThan(right)
    expect(width).toBe(height)
  }
  await button('Add tab').click()
  await page.getByRole('textbox', { name: /Tab title/ }).fill('Sales')
  await button('Apply').click()
  await select('Set as start tab')
  await select('Add widget')
  await page.getByRole('textbox', { name: /Widget title/ }).fill('Quotes')
  await page.getByRole('dialog').getByRole('textbox', { name: 'Search records' }).fill('Echo')
  await button('Apply').click()
  const tile = page.locator('.react-grid-item').filter({ hasText: 'Quotes' })
  await expect(tile.getByText('1', { exact: true })).toBeVisible()
  const before = (await tile.boundingBox())!
  const grip = tile.locator('.react-resizable-handle-se')
  await grip.hover()
  await page.mouse.down()
  await page.mouse.move(before.x + before.width + 140, before.y + before.height + 60, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => (await tile.boundingBox())!.width).toBeGreaterThan(before.width + 60)
  const response = page.waitForResponse('**/api/web/workspace/preferences')
  await button('Save').click()
  const { values } = (await response).request().postDataJSON()
  expect(values.dashboard.tabs[1].widgets[0].w).toBeGreaterThan(4)
  expect(values.dashboard.startTab).toBe(values.dashboard.tabs[1].id)
  await expect(button('Save')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('tab', { name: 'Sales' })).toHaveAttribute('aria-selected', 'true')
  await expect(tile.getByText('1', { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 580, height: 800 })
  await expect(tile).toHaveCount(0)
  await button('More · Quotes').click()
  await page.getByRole('menuitem', { name: 'Expand' }).click()
  await page.getByRole('dialog').getByText('1', { exact: true }).click()
  const row = page.getByRole('row').filter({ hasText: 'Echo Studios' })
  await expect(row).toBeVisible()
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.getByRole('textbox', { name: 'Find a field' }).fill('cit')
  await page.getByRole('button', { name: 'City' }).click()
  await expect(row).toContainText('Paris')
  expect(drilldownFields[0]).toEqual(['name'])
  expect(drilldownFields.at(-1)).toEqual(['name', 'city'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu', { name: 'Visible fields' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await button('Close').press('Escape')
  await expect(row).toHaveCount(0)
  await button('Close').click()
  await page.setViewportSize({ width: 1400, height: 900 })
  await expect.poll(async () => (await tile.boundingBox())!.width).toBeGreaterThan(before.width + 60)
  await select('Restore shared dashboard')
  await button('Restore shared dashboard').click()
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Sales' })).toHaveCount(0)
})

test('table columns in the widget and expanded view edit the same personal dashboard draft', async ({ iam, page }) => {
  iam.state = 'authenticated'
  await dashboardDeals(page, true)
  const widget = { id: 'rows', object, title: 'Recent deals', kind: 'table', op: 'count', fields: ['name'],
    search: 'Echo', x: 0, y: 0, w: 6, h: 9 }
  const dashboard = { tabs: [{ id: 'home', title: 'Home', widgets: [widget] }], startTab: 'home' }
  const shared = { formatVersion: 1, revision: 1, values: { dashboard } }
  const snapshot = { workspace: shared, personal: { revision: 0, values: {} }, canManage: true }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: snapshot }))
  await page.route('**/api/web/workspace/preferences', route => {
    const { workspaceRevision, revision, values } = route.request().postDataJSON()
    expect({ workspaceRevision, revision }).toEqual({ workspaceRevision: 1, revision: 0 })
    expect(values.dashboard.tabs[0].widgets).toEqual([{ ...widget, fields: ['city', 'parent.name'] }])
    snapshot.personal = { revision: 1, values }
    return route.fulfill({ json: snapshot })
  })
  await page.route('**/api/web/presentation/analytics', route => {
    const { query } = route.request().postDataJSON()
    expect(query).toMatchObject({ search: 'Echo', includeTotal: true })
    expect(query.fields).not.toContain('parent.name')
    if (query.relatedFields) expect(query.relatedFields).toEqual(['parent.name'])
    const relatedValues = query.relatedFields ? { 'parent.name': 'Echo Group' } : undefined
    const city = query.fields.includes('city') ? 'Paris' : undefined
    const name = query.fields.includes('name') ? 'Echo Studios' : undefined
    return route.fulfill({ json: { scope, records: { total: 1, items: [
      { id: '1c575f49-85c3-493f-9539-f04e01f3cbaf', version: 1, values: { name, city }, relatedValues },
    ] } } })
  })
  await page.goto('/crm/dashboard')
  const table = page.getByRole('table', { name: 'Recent deals' })
  const more = page.getByRole('button', { name: 'More · Recent deals' })
  const visible = page.getByRole('menuitem', { name: 'Visible fields' })
  const menu = page.getByRole('menu', { name: 'Visible fields' })
  const city = menu.getByRole('button', { name: 'City' })
  const parent = menu.getByRole('menuitem', { name: 'Parent' })
  const related = page.getByRole('menu', { name: 'Parent', exact: true })
  const parentName = related.getByRole('button', { name: 'Name' })
  const dismiss = async () => {
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
  await expect(table.getByRole('cell')).toHaveText('Echo Studios')
  await more.click()
  await visible.hover()
  await expect(city).toHaveAttribute('aria-pressed', 'false')
  await city.click()
  await expect(table.getByRole('cell')).toHaveText(['Echo Studios', 'Paris'])
  await expect(city).toHaveAttribute('aria-pressed', 'true')
  await parent.hover()
  await expect(parentName).toHaveAttribute('aria-pressed', 'false')
  await expect(related).toHaveCSS('background-color', await menu.evaluate(node => getComputedStyle(node).backgroundColor))
  await expect(parent).toHaveCSS('height', '32px')
  await expect(parentName).toHaveCSS('height', '32px')
  await parentName.click()
  await expect(parentName).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(menu.getByRole('button', { name: 'Parent.Name', pressed: true })).toBeVisible()
  await expect(table.getByRole('cell')).toHaveText(['Echo Studios', 'Paris', 'Echo Group'])
  await dismiss()
  await expect(page.getByText('Customize for me', { exact: true })).toBeVisible()
  await more.click()
  await page.getByRole('menuitem', { name: 'Expand' }).click()
  const modal = page.getByRole('dialog')
  await expect(modal.getByRole('cell')).toHaveText(['Echo Studios', 'Paris', 'Echo Group'])
  await modal.getByRole('button', { name: 'More · Recent deals' }).click()
  await visible.hover()
  await menu.getByRole('button', { name: 'Name', exact: true }).click()
  await menu.getByRole('button', { name: 'Parent.Name', pressed: true }).click()
  await expect(modal.getByRole('cell')).toHaveText('Paris')
  await expect(city).toBeDisabled()
  await parent.hover()
  await parentName.click()
  await page.keyboard.press('Escape')
  await expect(modal.getByRole('cell')).toHaveText(['Paris', 'Echo Group'])
  await dismiss()
  await modal.getByRole('button', { name: 'Close' }).click()
  await expect(table.getByRole('cell')).toHaveText(['Paris', 'Echo Group'])
  expect(snapshot.personal.revision).toBe(0)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => snapshot.personal.revision).toBe(1)
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await page.reload()
  await expect(table.getByRole('columnheader', { name: 'Parent.Name' })).toBeVisible()
  await expect(table.getByRole('cell')).toHaveText(['Paris', 'Echo Group'])
})

test('a compact table pages by cursor and starts at the first row after changing size', async ({ iam, page }) => {
  iam.state = 'authenticated'
  await dashboardDeals(page)
  const widgets = [{ id: 'rows', object, title: 'Recent deals', kind: 'table', op: 'count', fields: ['name'], x: 0, y: 0, w: 6, h: 9 }]
  const dashboard = { tabs: [{ id: 'home', title: 'Home', widgets }], startTab: 'home' }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { dashboard } }, personal: { revision: 0, values: {} }, canManage: true,
  } }))
  const requests: { limit: number; cursor?: string }[] = []
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/presentation/analytics', async route => {
    const { query } = route.request().postDataJSON()
    expect(query).toMatchObject({ fields: ['name'], includeTotal: true })
    requests.push(query)
    if (query.limit === 25) await pending
    const start = query.cursor ? Number(query.cursor) : 0
    const total = 31
    const items = Array.from({ length: Math.min(total - start, query.limit) }, (_, index) => {
      const n = start + index + 1
      return { id: '1c575f49-85c3-493f-9539-' + String(n).padStart(12, '0'), version: 1, values: { name: 'Deal ' + n } }
    })
    const nextCursor = start + items.length < total ? String(start + items.length) : undefined
    return route.fulfill({ json: { scope, records: { items, total, nextCursor } } })
  })
  await page.goto('/crm/dashboard')
  const table = page.getByRole('table', { name: 'Recent deals' })
  const pager = page.getByRole('navigation', { name: 'Record pages' })
  await expect(pager).toContainText('Total records 31')
  await expect(page.locator('[data-table-frame]').filter({ has: table })).toHaveCSS('border-radius', '0px 0px 10px 10px')
  await expect(table.getByRole('cell')).toHaveCount(10)
  await pager.getByRole('button', { name: 'Page 2' }).click()
  await expect(table.getByRole('cell').first()).toHaveText('Deal 11')
  expect(requests.at(-1)).toMatchObject({ limit: 10, cursor: '10' })
  await pager.getByRole('combobox', { name: 'Records per page' }).click()
  await expect(page.getByRole('option')).toHaveText(['10', '25', '50', '100', '200'])
  await page.getByRole('option', { name: '25', exact: true }).click()
  try {
    await expect(pager.getByRole('combobox')).toBeDisabled()
    await expect(table.getByRole('cell').first()).toHaveText('Deal 11')
  } finally { release() }
  await expect(table.getByRole('cell')).toHaveCount(25)
  await expect(table.getByRole('cell').first()).toHaveText('Deal 1')
  expect(requests.at(-1)?.limit).toBe(25)
  expect(requests.at(-1)?.cursor).toBeUndefined()
  await expect(pager).toBeInViewport()
})

test('dashboard preserves imported date metrics and filters when adding another group and measure', async ({ iam, page }) => {
  iam.state = 'authenticated'
  await page.routeWebSocket('**/api/web/live', socket => socket.onMessage(() => {
    socket.send(JSON.stringify({ type: 'ready', cursor: 9 }))
  }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: [{ object, navigation: true, label: 'Deals', actions: ['read'] }],
  } }))
  const field = (key: string, label: string, type: string, kind = type) => ({
    type, create: true, update: true, multiple: false, settings: { label },
    attributes: [{ key, role: 'value', kind, sortable: true, operators: ['eq', 'isNull'] }],
  })
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object, revision, titleField: 'name', maxHops: 2, fields: {
      name: field('name', 'Name', 'short_text', 'text'), phase: field('phase', 'Phase', 'short_text', 'text'),
      day: field('day', 'Day', 'date'), amount: field('amount', 'Amount', 'decimal'),
    },
  } }))
  const filter = { field: 'name', op: 'eq', value: 'Echo Studios' }
  const latest = { op: 'max', field: 'day' }
  const widgets = [
    { id: 'm', object, title: 'First date', kind: 'metric', op: 'min', field: 'day', x: 0, y: 0, w: 4, h: 5,
      alignment: 'right', textColor: '#88AaDD', hideTitle: true },
    { id: 's', object, title: 'Deadlines', kind: 'summary', x: 4, y: 0, w: 8, h: 7, filter,
      summary: { groupBy: ['phase'], measures: [latest] } },
  ]
  const dashboard = { tabs: [{ id: 'home', title: 'Home', widgets }], startTab: 'home' }
  const snapshot = {
    workspace: { formatVersion: 1, revision: 1, values: { dashboard } },
    personal: { revision: 0, values: {} }, canManage: true,
  }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: snapshot }))
  await page.route('**/api/web/workspace/preferences', route => {
    snapshot.personal = { revision: snapshot.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: snapshot })
  })
  const drilldown = { filter: { op: 'and', args: [filter, { field: 'phase', op: 'eq', value: 'New' },
    { field: 'day', op: 'eq', value: '2026-03-16' }] } }
  await page.route('**/api/web/presentation/analytics', async route => {
    const body = route.request().postDataJSON()
    if (body.kind === 'metric') {
      expect(body.measures).toEqual([{ op: 'min', field: 'day' }])
      return route.fulfill({ json: { scope, groups: [{ keys: [], values: ['2026-03-01'], drilldown: {} }] } })
    }
    if (body.kind === 'chart') {
      expect(body.query.filter).toEqual(filter)
      const expanded = body.groupBy.length === 2
      expect(body.groupBy).toEqual(expanded ? ['phase', 'day'] : ['phase'])
      expect(body.measures).toEqual(expanded ? [latest, { op: 'sum', field: 'amount' }] : [latest])
      const keys = expanded ? ['New', '2026-03-16'] : ['New']
      const values = expanded ? ['2026-03-16', '9007199254740993.05'] : ['2026-03-31']
      return route.fulfill({ json: { scope, groups: [{ keys, values, drilldown }] } })
    }
    expect(body.kind).toBe('records')
    expect(body.query).toMatchObject(drilldown)
    await route.fulfill({ json: { scope, records: { items: [
      { id: '1c575f49-85c3-493f-9539-f04e01f3cbaf', version: 1, values: { name: 'Echo Studios' } },
    ] } } })
  })
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.goto('/crm/dashboard')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const checkMetric = async (title: string) => {
    const value = page.getByText('03/01/2026', { exact: true })
    await expect(value).toBeVisible()
    await expect(value).toHaveCSS('color', 'rgb(136, 170, 221)')
    await expect(value).toHaveCSS('text-align', 'right')
    await expect(page.getByRole('heading', { name: title })).toHaveCount(1)
    await expect(page.getByText(title, { exact: true })).toHaveClass(/\bsr-only\b/)
    await expect(button('More · ' + title)).toBeVisible()
  }
  await checkMetric('First date')
  await expect(page.getByRole('cell', { name: '03/31/2026' })).toBeVisible()
  await page.getByRole('tab', { selected: true }).hover()
  await button('View options').click()
  await page.getByRole('menuitem', { name: 'Customize for me' }).click()
  const dialog = page.getByRole('dialog', { name: 'Configure widget' })
  await button('More · First date').click()
  await page.getByRole('menuitem', { name: 'Configure widget' }).click()
  await dialog.getByRole('textbox', { name: 'Widget title' }).fill('First entry')
  await button('Apply').click()
  await button('More · Deadlines').click()
  await page.getByRole('menuitem', { name: 'Configure widget' }).click()
  await dialog.getByRole('combobox', { name: 'Group by up to 4 fields' }).click()
  await page.getByRole('option', { name: 'Day', exact: true }).click()
  await page.keyboard.press('Escape')
  await button('Add metric').click()
  await dialog.getByRole('textbox', { name: 'Unit' }).fill('USD')
  await button('Apply').click()
  const response = page.waitForResponse('**/api/web/workspace/preferences')
  await button('Save').click()
  const { values } = (await response).request().postDataJSON()
  expect(values.dashboard.tabs[0].widgets[0]).toMatchObject({
    title: 'First entry', alignment: 'right', textColor: '#88AaDD', hideTitle: true,
  })
  expect(values.dashboard.tabs[0].widgets[1]).toMatchObject({
    filter, summary: { groupBy: ['phase', 'day'], measures: [latest, { op: 'sum', field: 'amount', unit: 'USD' }] },
  })
  await expect(button('Save')).toHaveCount(0)
  await page.reload()
  await checkMetric('First entry')
  const row = page.getByRole('row').filter({ hasText: 'New' })
  await expect(row).toContainText('9,007,199,254,740,993.05 USD')
  await row.press('Enter')
  await expect(page.getByRole('row').filter({ hasText: 'Echo Studios' })).toBeVisible()
})

test('dashboard keeps the draft on conflict and only reapplies it over fresh settings after an explicit choice', async ({ iam, page }) => {
  iam.state = 'authenticated'
  const snapshot = {
    workspace: { formatVersion: 1, revision: 1, values: { kanbanColumnWidth: 360 } },
    personal: { revision: 0, values: {} }, canManage: true,
  }
  let writes = 0
  await page.route('**/api/web/workspace', route => route.fulfill({ json: snapshot }))
  await page.route('**/api/web/admin/workspace', async route => {
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(snapshot.workspace.revision)
    snapshot.workspace.revision++
    if (++writes === 1) {
      snapshot.workspace.values.kanbanColumnWidth = 440
      return route.fulfill({ status: 409, json: { error: 'conflict' } })
    }
    expect(body.values.kanbanColumnWidth).toBe(440)
    expect(body.values.dashboard.tabs[0].title).toBe('General')
    snapshot.workspace.values = body.values
    return route.fulfill({ json: snapshot })
  })
  await page.goto('/crm/dashboard')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  for (const name of ['Customize for everyone', 'Rename tab']) {
    await page.getByRole('tab', { selected: true }).hover()
    await button('View options').click()
    await page.getByRole('menuitem', { name }).click()
  }
  await page.getByRole('textbox', { name: /Tab title/ }).fill('General')
  await button('Apply').click()
  await button('Save').click()
  await expect(button('Apply to latest version')).toBeVisible()
  expect(writes).toBe(1)
  await expect(page.getByRole('tab', { name: 'General' })).toBeVisible()
  await button('Apply to latest version').click()
  await expect(button('Save')).toHaveCount(0)
  expect(writes).toBe(2)
  await page.reload()
  await expect(page.getByRole('tab', { name: 'General' })).toBeVisible()
})

test('dashboard selects a pipeline and stage for a historic duration and restores the selection', async ({ iam, page }) => {
  iam.state = 'authenticated'
  await page.routeWebSocket('**/api/web/live', socket => socket.onMessage(() => {
    socket.send(JSON.stringify({ type: 'ready', cursor: 9 }))
  }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: [{ object, navigation: true, label: 'Deals', actions: ['read'] }],
  } }))
  const options = [{ key: 'new', label: 'New' }, { key: 'sent', label: 'Sent' }, { key: 'done', label: 'Closed' }]
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object, revision, maxHops: 2, pipelines: [
      { key: 'sales', label: 'Sales', field: 'phase', selector: 'route', stages: ['new', 'done'], start: 'new' },
      { key: 'delivery', label: 'Delivery', field: 'phase', selector: 'route', stages: ['sent', 'done'], start: 'sent' },
    ], fields: { phase: { type: 'enum', create: false, update: false, multiple: false, settings: { options, label: 'Phase' },
      attributes: [{ key: 'phase', role: 'value', kind: 'text', sortable: true, operators: ['eq'] }] } },
  } }))
  const pipelineMetric = { field: 'phase', pipeline: 'delivery', operation: 'stage_duration_avg', stage: 'sent' }
  const analytics = '**/api/web/presentation/analytics'
  await page.route(analytics, route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ object, kind: 'metric', pipelineMetric })
    expect(body.measures).toBeUndefined()
    return route.fulfill({ json: { scope, groups: [{ keys: [], values: ['125.75'] }], historyAvailable: true, historyComplete: false } })
  })
  await page.goto('/crm/dashboard')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  for (const name of ['Customize for me', 'Add widget']) {
    await page.getByRole('tab', { selected: true }).hover()
    await button('View options').click()
    await page.getByRole('menuitem', { name }).click()
  }
  const dialog = page.getByRole('dialog', { name: 'Add widget' })
  await dialog.getByRole('textbox', { name: /Widget title/ }).fill('Transit')
  await dialog.getByRole('switch', { name: 'Pipeline history' }).click()
  for (const [name, value] of [['Pipeline', 'Delivery'], ['Measure', 'Average time in stage'], ['Destination stage', 'Sent']]) {
    await dialog.getByRole('combobox', { name, exact: true }).click()
    await page.getByRole('option', { name: value, exact: true }).click()
  }
  await button('Apply').click()
  await expect(page.getByText('125.75 s')).toBeVisible()
  const saved = page.waitForResponse('**/api/web/workspace/preferences')
  await button('Save').click()
  const { values } = (await saved).request().postDataJSON()
  expect(values.dashboard.tabs[0].widgets[0]).toMatchObject({ title: 'Transit', pipelineMetric })
  await expect(button('Save')).toHaveCount(0)
  const [restored] = await Promise.all([page.waitForResponse(analytics), page.reload()])
  expect(restored.ok()).toBe(true)
  await expect(page.getByText('125.75 s')).toBeVisible()
  await expect(page.getByText(/history is incomplete/i)).toBeVisible()
})
