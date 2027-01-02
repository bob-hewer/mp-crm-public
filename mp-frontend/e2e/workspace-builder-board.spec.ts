import { routeLive } from './live-route'
import type { Locator, Page } from '@playwright/test'
import { themePalettes } from '../src/ui/catalog-colors'
import { expect, test } from './iam'
import { expectDanger } from './danger'
import { expectBoardFit } from './board-layout'
import { saveDeal, savedDealEntry } from './object-save'
import type { Definition } from '../src/workspace/builder-model'

const revision = 'a'.repeat(64)
const candidate = 'b'.repeat(64)
const scope = { revision: candidate, acl: 1, cursor: 1, objects: ['Deal'] }
const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const choices = ['new', 'won', 'lost'].map(key => ({ key, label: key[0].toUpperCase() + key.slice(1) }))
const stages = [{ key: '', label: 'Kanban', field: 'phase', start: 'new', stages: choices.map(({ key }) => key) }]
const savedId = 'c63ec913-74cf-44d8-818e-70126f2ba7e1'
async function savedTab(page: Page, name: string) {
  await page.route('**/api/web/records/Deal/views', route => route.fulfill({ json: {
    items: [{ id: savedId, scope: 'personal', name, version: 1, editable: true }],
    preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
}

async function readOnlyPipeline(page: Page) {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision: candidate, fieldTypes: [], relationTargets: [], objects: [
      { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true, properties: [] },
    ],
  } }))
}

const object = { object: 'Deal', navigation: true, label: 'Deals', actions: ['read', 'create', 'update'] }
const fields = Object.fromEntries(['name', 'phase'].map(key => [key, {
  type: key === 'name' ? 'short_text' : 'enum', multiple: false, create: true, update: key === 'name',
  settings: key === 'phase' ? { label: 'Stage', options: choices } : { label: 'Name' },
  attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }],
}]))

test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  await routeLive(page, ws => ws.onMessage(data => {
    const query = JSON.parse(String(data)).query
    ws.send(JSON.stringify({ type: 'ready', cursor: 1, ...query && {
      selection: 1, page: { items: [], order: [], total: 0, nextCursor: '' },
    } }))
  }))
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  await page.route('**/api/web/records/Deal/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
})

test('smart filters can be saved, starred and sent without replacing the active view or its base filter', async ({ page }) => {
  const team = { id: savedId, scope: 'shared', name: 'Team', version: 1, editable: false,
    smartFilter: true, replaceFilter: true, filter: { field: 'name', op: 'eq', value: 'Studio' } }
  const filterId = '95e42062-6aa6-4f4b-88be-bb32837def94'
  const mine = { field: 'name', op: 'eq', value: 'My studio' }
  const items: object[] = [team]
  let preferences = { version: 1, favorites: [savedId] }
  let copied = false
  let filter: unknown
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(data => {
      const { query } = JSON.parse(String(data))
      if (!query) return
      filter = query.filter
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 9, selection: ++selection,
        page: { items: [], order: [], total: 0, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/records/Deal/views', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: {
      items, preferences, canCreatePersonal: true, canCreateShared: false,
    } })
    expect(request.method()).toBe('POST')
    if (request.postDataJSON().builtin) {
      expect(request.postDataJSON()).toEqual({ name: 'Table', builtin: 'table', scope: 'personal', filter: team.filter })
      const saved = { ...request.postDataJSON(), id, version: 1, editable: true }
      items.push(saved)
      return route.fulfill({ status: 201, json: saved })
    }
    expect(request.postDataJSON()).toEqual({
      name: 'My favorite', scope: 'personal', smartFilter: true, filter: mine,
    })
    const created = { ...request.postDataJSON(), version: 1, editable: true, id: filterId }
    items.push(created)
    return route.fulfill({ status: 201, json: created })
  })
  await page.route('**/api/web/records/Deal/views/preferences', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 1, favorites: [savedId, filterId] })
    preferences = { version: 2, favorites: [savedId, filterId] }
    return route.fulfill({ json: preferences })
  })
  await page.route('**/api/web/records/User/query', route => route.fulfill({
    json: { items: [{ id, version: 1, values: { name: 'Robin' } }] },
  }))
  await page.route('**/api/web/records/Deal/views/' + filterId + '/share', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 1, recipientId: id })
    expect(copied).toBe(false)
    copied = true
    return route.fulfill({ status: 204 })
  })

  await page.goto('/crm/Deal')
  const filters = page.getByRole('button', { name: 'Filters', exact: true })
  await filters.click()
  const dialog = (name: string) => page.getByRole('dialog', { name, exact: true })
  const form = dialog('Filter')
  const manager = form.getByRole('region', { name: 'Smart filters' })
  await expect(manager).toHaveCSS('width', '320px')
  await expect(manager.getByText('Shared', { exact: true })).toBeVisible()
  const value = form.getByRole('combobox', { name: 'Value', exact: true })
  await value.fill('Draft')
  await manager.getByRole('button', { name: 'Team', exact: true }).click()
  await expect(value).toHaveValue('Studio')
  await expect(form.getByRole('button', { name: 'Delete filter · Team' })).toHaveCount(0)
  await manager.getByRole('button', { name: 'Current filter' }).click()
  await expect(value).toHaveValue('Draft')
  await manager.getByRole('button', { name: 'New smart filter' }).click()
  await form.getByRole('textbox', { name: 'Filter name' }).fill('My favorite')
  await value.fill(mine.value)
  await form.getByRole('button', { name: 'Save filter' }).click()
  await expect(manager.getByText('Mine', { exact: true })).toBeVisible()
  await expect(manager.getByRole('button', { name: 'My favorite', exact: true })).toBeVisible()
  await manager.getByRole('button', { name: 'Add to favorite filters · My favorite' }).click()
  await expect(manager.getByRole('button', { name: 'Remove from favorite filters · My favorite' })).toBeVisible()
  await form.getByRole('button', { name: 'Send a copy · My favorite' }).click()
  const share = dialog('Send a copy')
  await share.getByRole('combobox', { name: 'Recipient' }).click()
  await page.getByRole('option', { name: /Robin/ }).click()
  await share.getByRole('button', { name: 'Send a copy' }).click()
  await expect(share.getByText('Copy sent')).toBeVisible()
  await share.getByRole('button', { name: 'Close' }).click()
  await expect(form.getByRole('button', { name: 'Cancel' })).toHaveCount(0)
  await form.getByRole('button', { name: 'Close', exact: true }).click()
  const tags = page.getByRole('group', { name: 'Quick filters' })
  const favorite = tags.getByRole('button', { name: 'My favorite', exact: true })
  await expect(favorite).toHaveAttribute('aria-pressed', 'false')
  const badge = favorite.locator('..')
  const size = (await badge.boundingBox())!
  const trigger = (await filters.boundingBox())!
  expect(size.y + size.height / 2).toBeCloseTo(trigger.y + trigger.height / 2, 0)
  expect(await badge.evaluate(node => parseFloat(getComputedStyle(node).borderRadius))).toBeLessThan(size.height / 2)
  const idle = await badge.evaluate(node => getComputedStyle(node).backgroundColor)
  await favorite.press('Space')
  await expect(favorite).toHaveAttribute('aria-pressed', 'true')
  await expect(badge).not.toHaveCSS('background-color', idle)
  await expect(badge.locator('svg')).toHaveCount(0)
  await expect.poll(() => filter).toEqual(mine)
  await tags.getByRole('button', { name: 'Team', exact: true }).click()
  await expect.poll(() => filter).toEqual({ op: 'and', args: [mine, team.filter] })
  await expect(tags.getByRole('button', { name: /^Remove ·/ })).toHaveCount(0)
  await expect(tags.getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  await expect(tags.getByRole('button', { name: 'My favorite', pressed: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'My favorite' })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Table' })).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = dialog('Configure')
  await settings.getByRole('button', { name: 'View filter' }).click()
  const base = dialog('View filter')
  await expect(base.getByRole('region', { name: 'Smart filters' })).toHaveCount(0)
  await base.getByRole('combobox', { name: 'Value', exact: true }).fill('Studio')
  await base.getByRole('button', { name: 'Apply' }).click()
  await expect(settings.getByRole('button', { name: 'View filter' })).toHaveAttribute('aria-pressed', 'true')
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(tags.getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  await tags.getByRole('button', { name: 'Team' }).click()
  await tags.getByRole('button', { name: 'My favorite', exact: true }).click()
  await expect.poll(() => filter).toEqual(team.filter)
  await expect(tags.getByRole('button', { name: 'My favorite', pressed: true })).toHaveCount(0)
  await expect(tags.getByRole('button', { name: 'View filter' })).toBeVisible()
  items.shift()
  filter = undefined
  await page.reload()
  await expect(tags.getByRole('button', { name: 'View filter' })).toBeVisible()
  await expect.poll(() => filter).toEqual(team.filter)
  await tags.getByRole('button', { name: 'View filter' }).click()
  await expect(base.getByRole('combobox', { name: 'Value', exact: true })).toHaveValue('Studio')
  await page.route('**/api/web/records/Deal/views/' + id, route => {
    const body = route.request().postDataJSON()
    expect(body).toEqual({ name: 'Table', scope: 'personal', builtin: 'table', version: 1 })
    const saved = { ...body, id, version: 2, editable: true }
    items[1] = saved
    return route.fulfill({ json: saved })
  })
  await base.getByRole('button', { name: 'Clear', exact: true }).click()
  await expect.poll(() => filter).toBeUndefined()
  await expect(tags.getByRole('button', { name: 'View filter' })).toHaveCount(0)
})

test('personal lists keep comment and record links alongside their own keyboard actions', async ({ page }) => {
  const notice = 'ec05d73f-44a7-45bc-80e9-dbbc003b2554'
  const favorite = { object: 'Deal', recordId: id, createdAt: '2026-03-16T08:30:00Z' }
  const comment = { ...favorite, id: notice, category: 'mention', commentId: notice }
  let read = false
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [{ ...object, openCard: 'dialog' }] } }))
  const row = { id, version: 1, values: { name: 'Acme' } }
  await page.route('**/api/web/records/Deal/' + id + '**', route => route.fulfill({ json: row }))
  await page.route('**/api/web/records/Deal/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Deal/layouts/compact', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ status: 404 })
  })
  await page.route('**/api/web/records/Deal/capabilities', route => route.fulfill({ json: {
    revision: candidate, items: [{ id, version: row.version, actions: object.actions }],
  } }))
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(data => {
      if ('field' in JSON.parse(String(data))) return
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 1, selection: ++selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/favorites?**', route => route.fulfill({ json: { items: [favorite] } }))
  await page.route('**/api/web/notifications**', route => {
    if (route.request().method() === 'POST') {
      expect(route.request().url()).toContain('/notifications/' + notice + '/read')
      read = true
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ json: { items: [read ? { ...comment, readAt: comment.createdAt } : comment], unread: Number(!read) } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('button', { name: 'Notifications' }).click()
  const inbox = page.getByRole('list', { name: 'Notifications' })
  await expect(inbox.getByRole('link', { name: /Acme/ })).toHaveAttribute('href', '/crm/Deal/record/' + id + '?comment=' + notice)
  await inbox.getByRole('button', { name: 'Mark as read' }).press('Enter')
  await expect(inbox.getByText('Read', { exact: true })).toBeVisible()
  await inbox.getByRole('link').press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Record', exact: true })
  await expect(page).toHaveURL('/crm/Deal/record/' + id + '?comment=' + notice)
  await expect(dialog.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Acme')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Deal')
  await page.getByRole('button', { name: 'Notifications' }).click()
  await page.getByRole('tab', { name: 'Favorites' }).click()
  const favorites = page.getByRole('list', { name: 'Favorites' })
  await expect(favorites.getByRole('link', { name: /Acme/ })).toHaveAttribute('href', '/crm/Deal/record/' + id)
  await expect(favorites.getByRole('button', { name: 'Remove from favorites' })).toBeVisible()
  await favorites.getByRole('link').press('Enter')
  await expect(page).toHaveURL('/crm/Deal/record/' + id)
  await expect(favorites).toHaveCount(0)
  await expect(dialog.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Acme')
})

test('transfer package keeps exact values, matches existing records and maps external references before confirmation', async ({ page }) => {
  const second = 'ec05d73f-44a7-45bc-80e9-dbbc003b2554'
  const existing = '77970ce7-e9f9-43a8-88fc-4ba267adac21'
  const external = '64901900-bba0-4b2f-ba7e-10c97de237fe'
  const pack = '{"format":"mpcrm.configuration","version":1,"objects":{},"records":[' +
    '{"object":"Deal","id":"' + id + '","values":{"name":"Invoice","cost":123456789012345678.90,"parentId":"' + external + '"}},' +
    '{"object":"Deal","id":"' + second + '","values":{"name":"Contract"}}]}'
  const entry = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    properties: [{ path: '/settings/label', editable: true, value: 'Deals' }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: { revision, objects: [entry], fieldTypes: [], relationTargets: [] } }))
  await page.route('**/api/web/records/Deal/query', route => {
    expect(route.request().postDataJSON().fields).toEqual(['name'])
    return route.fulfill({ json: { items: [
      { id, version: 1, values: { name: 'Invoice' } }, { id: second, version: 1, values: { name: 'Contract' } },
      { id: existing, version: 8, values: { name: 'Original' } },
    ] } })
  })
  let applied = 0
  let reviewed: object | undefined
  await page.route('**/api/web/admin/configuration/*', route => {
    const request = route.request()
    const body = request.postDataJSON()
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (request.url().endsWith('/export')) {
      expect(body).toEqual({ mode: 'selective', objects: [], records: { Deal: [id, second] } })
      return route.fulfill({ body: pack, contentType: 'application/json' })
    }
    expect(request.postData()).toContain(pack)
    const result = { revision, objects: [], records: 1, conflicts: [], dependencies: {}, external: { [external]: 'Deal' },
      matches: { [second]: [{ id: existing, version: 8, fields: ['name'], unique: false }] } }
    if (request.url().endsWith('/apply')) {
      expect(body).toEqual({ ...reviewed, digest: candidate })
      applied++
      return route.fulfill({ json: result })
    }
    expect(body.records).toEqual([id, second])
    if (!body.decisions[second]) {
      return route.fulfill({ json: { ...result, records: 2, conflicts: [{ object: 'Deal', code: 'duplicate' }] } })
    }
    expect(body.decisions).toEqual({ [second]: existing })
    expect(body.replacements).toEqual({ [external]: existing })
    reviewed = body
    return route.fulfill({ json: { ...result, digest: candidate } })
  })
  await page.route('**/api/web/admin/configuration/history*', route => {
    expect(route.request().method()).toBe('GET')
    expect(applied).toBe(1)
    const totals = { state: 'succeeded', objects: 0, catalogs: 0, warnings: 0 }
    return route.fulfill({ json: [
      { ...totals, id, kind: 'import', records: 1, startedAt: '2026-01-06T13:17:15Z', finishedAt: '2026-01-06T13:17:17Z' },
      { ...totals, id: second, kind: 'export', records: 2, startedAt: '2026-01-06T13:15:12Z', finishedAt: '2026-01-06T13:15:12Z' },
    ] })
  })
  await page.goto('/crm/settings/transfer')
  const tabs = page.getByRole('tablist', { name: 'Data transfer' })
  await expect(tabs.getByRole('tab', { name: 'Import', exact: true })).toHaveAttribute('aria-selected', 'true')
  await tabs.getByRole('tab', { name: 'Export', exact: true }).click()
  await expect(page).toHaveURL('/crm/settings/export')
  await expect(page.getByLabel('Configuration file')).toHaveCount(0)
  const picker = (name: RegExp) => page.getByRole('combobox', { name })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await picker(/Select records from/).click()
  await page.getByRole('option', { name: /Deals/ }).click()
  await page.keyboard.press('Escape')
  for (const name of ['Invoice', 'Contract']) {
    await picker(/Records to transfer/).click()
    await page.getByRole('option', { name: new RegExp(name) }).click()
    await page.keyboard.press('Escape')
  }
  const download = page.waitForEvent('download')
  await button('Download JSON').click()
  const file = await download
  expect(file.suggestedFilename()).toBe('mpcrm.configuration.json')
  await tabs.getByRole('tab', { name: 'Import', exact: true }).click()
  await expect(page).toHaveURL('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(await file.path())
  await button('Preview').click()
  await picker(/Decision.*Contract/).click()
  await expect(page.getByRole('option', { name: 'Create a separate record' })).toBeVisible()
  await page.getByRole('option', { name: /Existing record/ }).click()
  await picker(/Replacement.*Deal/).click()
  await expect(page.getByRole('option', { name: /Original/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /Invoice|Contract/ })).toHaveCount(0)
  await page.getByRole('option', { name: /Original/ }).click()
  await expect(button('Apply configuration')).toHaveCount(0)
  await button('Preview').click()
  await button('Apply configuration').click()
  await button('Cancel').click()
  expect(applied).toBe(0)
  await button('Apply configuration').click()
  await button('Confirm import').click()
  await expect(page.getByText('Import completed', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/transfer')
  await tabs.getByRole('tab', { name: 'Operation history' }).click()
  await expect(page).toHaveURL('/crm/settings/transfer-history')
  const history = page.getByRole('table', { name: 'Operation history' })
  await expect(history.getByRole('row', { name: /JSON import.*Succeeded.*Records · 1/ })).toBeVisible()
  await expect(history.getByRole('row', { name: /JSON export.*Succeeded.*Records · 2/ })).toBeVisible()
  await expect(history).not.toContainText('Invoice')
  await page.reload()
  await expect(history.getByRole('row', { name: /JSON import.*2026.*Succeeded.*Records · 1/ })).toBeVisible()
  const search = page.getByRole('button', { name: 'Search', exact: true })
  await expect(search).toBeVisible()
  await search.click()
  await page.getByRole('textbox', { name: 'Search', exact: true }).fill('export')
  await expect(history.getByRole('row', { name: /JSON import/ })).toHaveCount(0)
  await expect(history.getByRole('row', { name: /JSON export/ })).toHaveCount(1)
  expect(applied).toBe(1)
})

for (const ru of [false, true]) test('waits for formula publication before accepting another edit ' + (ru ? 'ru' : 'en'), async ({ page }) => {
  if (ru) await russianManager(page)
  const fieldTypes = [{ key: 'expression', instanceOpen: true, properties: [
    { path: '/settings/expressionTemplate', editable: true }, { path: '/settings/materialized', editable: true },
  ] }]
  const entry = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    fields: [{ key: 'amount', open: true, attributes: [{ key: 'amount', role: 'value', kind: 'decimal', storage: 'column', open: true }],
      properties: [{ path: '/type', editable: false, value: 'decimal' }, { path: '/settings/label', editable: true, value: 'Amount' }] },
      { key: 'parts', open: true, properties: [{ path: '/type', editable: false, value: 'relation_many' },
        { path: '/settings/label', editable: true, value: 'Parts' },
        { path: '/relation', editable: false, value: { targets: ['Deal'] } }] }],
    properties: [{ path: '/settings/label', editable: true, value: 'Deals' }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  const signature = { result: 'decimal', arguments: [{ name: 'value', hintKey: 'expression.ABS.value', kinds: ['decimal'], required: true, variadic: false }] }
  await page.route('**/api/web/expressions/functions', route => route.fulfill({ json: { functions: [
    { name: 'DURATION', result: 'integer', resultHintKey: 'expression.DURATION.result', executors: ['sql', 'go'], arguments: [
      { name: 'number', hintKey: 'expression.DURATION.number', kinds: ['integer', 'decimal'], required: true },
      { name: 'unit', hintKey: 'expression.DURATION.unit', kinds: ['text'], required: true },
    ] },
    { name: 'DATE_DIFF', result: 'integer', resultHintKey: 'expression.DATE_DIFF.result', executors: ['sql', 'go'], arguments:
      ['start', 'end'].map(name => ({ name, hintKey: 'expression.DATE_DIFF.' + name, kinds: ['date', 'datetime'], required: true })) },
    { ...signature, name: 'ABS', executors: ['sql', 'go'] }, { ...signature, name: 'Unavailable', executors: ['go'] },
  ] } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { settings: { label: 'Deals' },
      fields: { amount: { type: 'decimal', settings: { label: 'Amount' } } } } }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes, objects: [entry],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: ru ? 'Поля' : 'Fields', exact: true }).click()
  await page.getByRole('button', { name: ru ? 'Добавить поле' : 'Add field' }).click()
  await page.getByRole('textbox', { name: ru ? 'Название поля' : 'Field name' }).fill('Price')
  await page.getByRole('textbox', { name: ru ? 'Ключ поля' : 'Field key' }).fill('price')
  const editor = page.locator('[data-field-type=formulaEditor]')
  await expect(editor.getByRole('button', { name: ru ? 'Режим выражения' : 'Expression mode' })).toHaveAttribute('aria-pressed', 'true')
  const insert = editor.getByRole('button', { name: ru ? 'Подставить поле или функцию' : 'Insert field or function' })
  await expect(insert).toBeEnabled()
  await insert.click()
  await page.getByRole('menuitem', { name: ru ? 'Формула' : 'Formula' }).hover()
  await page.getByRole('menuitem', { name: ru ? 'Дата и время' : 'Date and time' }).hover()
  const duration = page.getByRole('menuitem', { name: /DURATION/ })
  await expect(duration).toContainText('0–315576000')
  await duration.hover()
  await expect(page.getByRole('tooltip')).toContainText('NULL')
  const diff = page.getByRole('menuitem', { name: /DATE_DIFF/ })
  await expect(diff).toContainText(ru ? 'целые секунды' : 'whole seconds')
  await diff.hover()
  await expect(page.getByRole('tooltip')).toContainText(ru ? '10 лет' : '10-year limit')
  await page.getByRole('menuitem', { name: ru ? 'Математика' : 'Math' }).hover()
  await expect(page.getByRole('menuitem', { name: 'ABS' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Unavailable' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'ABS' }).hover()
  await expect(page.getByRole('tooltip')).toContainText(ru ? /модуль/ : /without its sign/)
  await page.getByRole('menuitem', { name: 'ABS' }).click()
  // Insertion and focus restoration run after the closing animation.
  await expect(editor.locator('textarea.inputarea')).toHaveValue('ABS()')
  await insert.click()
  await page.getByRole('menuitem', { name: 'Parts' }).last().hover()
  await page.getByRole('menuitem', { name: ru ? /Первая запись/ : /First record/ }).hover()
  const amounts = page.getByRole('menuitem', { name: 'Amount' })
  await expect(amounts).toHaveCount(3)
  await amounts.last().click()
  await expect(editor.locator('textarea.inputarea')).toHaveValue('ABS({parts.0.amount})')
  await expect(page.getByRole('combobox', { name: 'Available field' })).toHaveCount(0)
  await page.getByRole('switch', { name: ru ? 'Хранить результат' : 'Store result' }).click()
  const dialog = page.getByRole('dialog', { name: ru ? 'Добавить поле' : 'Add field' })
  await expect(dialog.getByRole('button', { name: ru ? 'Обновить все' : 'Update all' })).toHaveCount(0)
  const tab = ru ? 'Поля' : 'Fields'
  const doc = await saveDeal(page, { ru, tab, fieldTypes, change: async () => {
    const submitted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/admin/metadata'))
    await dialog.getByRole('button', { name: ru ? 'Применить изменения' : 'Apply changes' }).click()
    expect((await submitted).postDataJSON()).not.toHaveProperty('background')
    await expect(page.locator('fieldset[aria-busy=true][inert]')).toBeVisible()
    await expect(page.getByText(ru ? 'Изменения сохранены' : 'Changes saved', { exact: true })).toHaveCount(0)
  } })
  expect(doc.fields.price).toMatchObject({
    type: 'expression', settings: { materialized: true, expressionTemplate: { source: 'ABS({parts.0.amount})' } },
  })
  await expect(page.getByRole('cell', { name: 'Price', exact: true })).toBeVisible()
})

test('enables a formula on a required field with a default in one change', async ({ page }) => {
  const document = { settings: { label: 'Deals' }, fields: { price: { type: 'decimal',
    settings: { label: 'Price', required: true, defaultValue: '3', formula: { enabled: false, expression: '12' } } } } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/expressions/functions', route => route.fulfill({ json: { functions: [] } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(document)],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('cell', { name: 'Price', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Price' })
  await expect(dialog.getByRole('switch', { name: 'Required' })).toBeChecked()
  await dialog.getByRole('switch', { name: 'Calculate automatically' }).click()
  await expect(dialog.getByRole('switch', { name: 'Required' })).toHaveCount(0)
  await expect(dialog.locator('textarea.inputarea')).toHaveValue('12')
  const doc = await saveDeal(page, { tab: 'Fields', change: async () => {
    await dialog.getByRole('button', { name: 'Apply changes' }).click()
  } })
  expect(doc.fields.price.settings).toEqual({ label: 'Price', required: false, defaultValue: null,
    formula: { enabled: true, expression: '12' } })
})

test('resumes background publication of an index after reload', async ({ page }) => {
  const choices = ['amount']
  const indexes = { path: '/settings/indexes', editable: true, declaration: { shape: { properties: {
    fields: { items: { properties: { field: { choices } } } },
    groups: { items: { properties: { fields: { items: { choices } } } } },
  } } } }
  const source = { settings: { label: 'Deals' }, fields: { amount: { type: 'decimal', settings: { label: 'Amount' } } } }
  const entry = savedDealEntry(source)
  const job = { id, kind: 'schema_plan', group: 'bulk', state: 'queued', createdAt: '2026-03-08T12:00:00Z', attempts: 0, processed: 0 }
  let submissions = 0
  let complete = false
  let submitted: Definition | undefined
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: complete ? candidate : revision, items: [object] } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: complete ? submitted : source }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: {
      revision: complete ? candidate : revision, relationTargets: [], fieldTypes: [],
      objects: [{ ...entry, properties: [...entry.properties, { ...indexes, value: complete ? submitted?.settings?.indexes : undefined }] }],
    } })
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toMatchObject({ revision, background: true, objects: { Deal: { settings: {
      indexes: { fields: [{ field: 'amount' }] },
    } } } })
    submitted = request.postDataJSON().objects.Deal
    submissions++
    return route.fulfill({ status: 202, headers: { Location: '/api/web/jobs/' + id }, json: job })
  })
  await page.route('**/api/web/jobs/' + id, route => route.fulfill({ json: {
    ...job, state: complete ? 'succeeded' : 'running', attempts: 1,
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Indexes' }).click()
  await page.getByRole('switch', { name: 'Prepare in background' }).click()
  await page.getByRole('combobox', { name: 'Indexed field' }).click()
  await page.getByRole('option', { name: /Amount/ }).click()
  await page.getByRole('button', { name: 'Add index' }).click()
  const pending = page.getByText('Updating in the background. The existing schema stays active until completion.')
  await expect(pending).toBeVisible()
  await expect(page.getByText(id, { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open published object' })).toHaveCount(0)
  await page.reload()
  await expect(pending).toBeVisible()
  complete = true
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(page.getByRole('button', { name: 'Remove index · amount' })).toBeVisible()
  expect(submissions).toBe(1)
})

async function russianManager(page: Page) {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
}

test('the Russian manager saves one custom title with both language captions', async ({ page }) => {
  await russianManager(page)
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }], objects: [],
  } }))
  await page.goto('/crm/settings')
  await page.getByRole('textbox', { name: 'Ключ объекта' }).fill('Deal')
  await page.getByRole('textbox', { name: 'Название в единственном числе' }).fill('Сделка')
  await page.getByRole('textbox', { name: 'Ключ поля заголовка' }).fill('dealNumber')
  await page.getByRole('textbox', { name: 'Название поля заголовка' }).fill('Номер сделки')
  const doc = await saveDeal(page, { ru: true })
  expect(doc.settings).toMatchObject({
    titleField: 'dealNumber', implicitName: false, translations: { ru: { fields: { dealNumber: 'Номер сделки' } } },
  })
  expect(doc.fields).toEqual({ dealNumber: { type: 'short_text', settings: { label: 'Deal number', required: true } } })
})

test('object color autosaves, recovers from rejected and transient edits and survives reopening', async ({ page }) => {
  await russianManager(page)
  let version = revision
  let attempts = 0
  let document = { settings: { label: 'Deal', color: 'sky', icon: 'star', kanbanEnabled: false, kanbanColorColumns: false },
    fields: { code: { type: 'short_text', settings: { hidden: true } } } }
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: version, items: [{ ...object, color: document.settings.color, icon: document.settings.icon }],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: {
      revision: version, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(document)],
    } })
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    const color = ['emerald', 'violet', 'violet', 'rose'][attempts]
    expect(body).toEqual({ revision: version, objects: { Deal: { ...document, settings: { ...document.settings, color } } } })
    if (++attempts === 1) return route.fulfill({ status: 400, json: {
      error: 'invalid_metadata_change', issues: [{ object: 'Deal', path: '/settings/color', code: 'migration_required' }],
    } })
    if (attempts === 2) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    document = body.objects.Deal
    version = attempts === 3 ? candidate : 'c'.repeat(64)
    return route.fulfill({ json: { revision: version } })
  })
  await page.goto('/crm/settings/Deal')
  const color = page.getByRole('button', { name: 'Выбрать цвет', exact: true })
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  await expect(color).toHaveAttribute('aria-description', 'sky')
  await expect(page.getByRole('button', { name: 'Настройки канбана по умолчанию' })).toHaveCount(0)
  await color.click()
  await page.getByRole('button', { name: 'emerald', exact: true }).click()
  await expect(page.getByRole('button', { name: /^(Предпросмотр|Опубликовать)$/ })).toHaveCount(0)
  await expect(save).toHaveCount(0)
  const alert = page.getByTestId('work-area').getByRole('alert')
  await expect(alert).toContainText('Для этого изменения нужен перенос данных. Настройки объекта не сохранены.')
  await expect(alert).not.toContainText(/migration_required|\/settings\/color/)
  await expect(color).toHaveAttribute('aria-description', 'emerald')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(attempts).toBe(1)
  await color.click()
  await page.getByRole('button', { name: 'violet', exact: true }).click()
  const retry = page.getByRole('button', { name: 'Повторить', exact: true })
  await expect(retry).toBeVisible()
  await expect(color).toHaveAttribute('aria-description', 'violet')
  expect(attempts).toBe(2)
  await Promise.all([page.waitForResponse('**/admin/configuration/export'), retry.click()])
  await expect(page.getByText('Изменения сохранены', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(color).toHaveAttribute('aria-description', 'violet')
  await expect(retry).toHaveCount(0)
  await expect(alert.filter({ hasText: 'нужен перенос данных' })).toHaveCount(0)
  expect(attempts).toBe(3)
  // The next edit must use the accepted revision without leaving the editor.
  await color.click()
  await Promise.all([
    page.waitForResponse('**/admin/configuration/export'),
    page.getByRole('button', { name: 'rose', exact: true }).click(),
  ])
  expect(attempts).toBe(4)
  await expect(save).toHaveCount(0)
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(color).toHaveAttribute('aria-description', 'rose')
  await page.goto('/crm/Deal')
  const menu = page.locator('[data-shell=menu]').getByRole('button', { name: 'Deals', exact: true })
  await expect(menu.locator('svg')).toHaveAttribute('stroke', 'var(--color-rose-500)')
  await page.goto('/crm/settings/Deal')
  await expect(color).toHaveAttribute('aria-description', 'rose')
  await expect(page.getByRole('button', { name: 'Выбрать иконку', exact: true })).toHaveAttribute('aria-description', 'star')
})

test('the Russian manager uses menu and field translations with equal action and read-only row heights', async ({ page }) => {
  const translations = { ru: { label: 'Сделка', pluralLabel: 'Сделки', fields: { code: 'Код сделки' } } }
  const settings = { label: 'Deal', pluralLabel: 'Deals', titleField: 'name', translations }
  const entry = {
    key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    properties: [
      { path: '/settings/archived', editable: true },
      ...Object.entries(settings).map(([key, value]) => ({ path: '/settings/' + key, editable: true, value,
        ...(key === 'titleField' && { declaration: { choices: ['name', 'code'] } }) })),
    ],
    fields: ['name', 'code'].map(key => ({ key, open: true, properties: [
      { path: '/type', editable: false, value: 'short_text' },
      { path: '/settings/label', editable: true, value: key === 'name' ? 'Name' : 'Code' },
      { path: '/settings/archived', editable: true },
    ] })),
  }
  await russianManager(page)
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [{ ...object,
    translations: { ru: { label: translations.ru.label, pluralLabel: translations.ru.pluralLabel } },
  }] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }], objects: [entry],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, records: [], objects: { Deal: {
      settings, fields: { code: { type: 'short_text', settings: { label: 'Code' } } },
    } },
  } }))
  await page.goto('/crm/settings')
  const row = page.getByRole('row', { name: /Сделки/ })
  await row.getByRole('button', { name: 'Действия с объектом · Сделка' }).click()
  await expect(page.getByRole('menuitem', { name: 'Перенести объект в архив' })).toBeVisible()
  await page.keyboard.press('Escape')
  await row.getByRole('cell', { name: 'Сделки', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Название в единственном числе' })).toHaveValue('Сделка')
  const title = page.getByRole('combobox', { name: 'Поле заголовка' })
  await title.click()
  await expect(page.getByRole('option', { name: 'Код сделки · code' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Поля', exact: true }).click()
  const code = page.getByRole('row', { name: /Код сделки/ })
  const locked = page.getByRole('row', { name: /Название.*name/ })
  await code.getByRole('button', { name: 'Действия с полем · Код сделки' }).click()
  await expect(page.getByRole('menuitem', { name: 'Архивировать поле' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(locked).toBeVisible()
  await expect(locked.getByRole('button', { name: /Действия с полем ·/ })).toHaveCount(0)
  expect((await locked.boundingBox())!.height).toBe((await code.boundingBox())!.height)
  await code.getByRole('cell', { name: 'Код сделки', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Название поля' })).toHaveValue('Код сделки')
})

test('system option translations use local keys and stay in their field section', async ({ page }) => {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }],
    objects: [{ key: 'TaskStage', instance: false, open: true, addFields: false, addRelations: false,
      fields: [{ key: 'outcome', open: true, properties: [{ path: '/settings/options', editable: false, value: ['open', 'completed'] }] }] }],
  } }))
  await page.goto('/crm/settings/localization')
  const search = page.getByRole('textbox', { name: 'Search', exact: true })
  await search.fill('tasks.stage.open')
  await page.getByRole('button', { name: /tasks.stage.open · Regular · TaskStage.outcome/ }).click()
  await expect(page.getByRole('textbox', { name: 'open', exact: true })).toBeFocused()
  await expect(page.getByRole('textbox', { name: 'completed', exact: true })).toBeVisible()
  await search.fill('builder.about.short_text')
  await page.getByRole('button', { name: /builder.about.short_text ·/ }).click()
  await expect(page.getByRole('textbox', { name: 'about', exact: true })).toBeFocused()
  await expect(page.getByRole('textbox', { name: 'label', exact: true })).toHaveValue('Short text')
})

test('saving translations keeps drafts across sections and reloads the editor labels', async ({ page }) => {
  let version = revision
  let messages = {}
  let translations = { ru: { label: 'Сделка' } }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision: version, relationTargets: [], fieldTypes: [], messageOverrides: { en: messages },
    objects: [savedDealEntry({ settings: { label: 'Deal', pluralLabel: 'Deals', translations } })],
  } }))
  await page.route('**/api/web/admin/metadata/localization', route => {
    const req = route.request()
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = req.postDataJSON()
    expect(body).toEqual({ revision, locale: 'en', messages: { 'translationEditor.cancel': 'Undo edits' },
      objects: { Deal: { ...translations, en: { pluralLabel: 'New deals' } } } })
    messages = body.messages
    translations = body.objects.Deal
    version = candidate
    return route.fulfill({ json: { revision: version } })
  })
  await page.goto('/crm/settings/localization')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeDisabled()
  const plural = page.getByRole('textbox', { name: 'pluralLabel' })
  await plural.fill('New deals')
  const field = plural.locator('xpath=ancestor::*[@data-field-layout][1]')
  await expect(field).toHaveAttribute('data-field-layout', 'tile')
  await expect(field).toHaveCSS('width', '320px')
  await page.getByRole('textbox', { name: 'Search', exact: true }).fill('translationEditor.cancel')
  await page.getByRole('button', { name: /translationEditor.cancel ·/ }).click()
  const cancel = page.getByRole('textbox', { name: 'cancel', exact: true })
  await expect(cancel).toBeFocused()
  await cancel.fill('{@missing}')
  await expect(save).toBeDisabled()
  await cancel.fill('Undo edits')
  await save.click()
  await expect(page.getByRole('button', { name: 'Undo edits' })).toBeDisabled()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Undo edits' })).toBeDisabled()
  await expect(plural).toHaveValue('New deals')
})

test('resetting a translation keeps focus during edits and cancel restores the saved caption', async ({ page }) => {
  const definition = { settings: { label: 'Deal', translations: { en: { fields: { code: 'Reference' } } } },
    fields: { code: { type: 'short_text', settings: { label: 'Code' } } } }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(definition)],
  } }))
  await page.goto('/crm/settings/localization')
  await page.getByRole('textbox', { name: 'Search', exact: true }).fill('reference')
  await page.getByRole('button', { name: 'Deal.fields.code · Reference' }).click()
  const field = page.getByRole('textbox', { name: 'code', exact: true })
  await field.fill('Invoice')
  await expect(field).toBeFocused()
  await page.getByRole('button', { name: 'Restore default · code' }).click()
  await expect(field).toHaveValue('Code')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(field).toHaveValue('Reference')
})

test('archiving and restoring an object keeps the current directory tab', async ({ page }) => {
  let version = revision
  let archived = false
  const definition = () => ({ settings: { label: 'Deals', archived } })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: version, items: archived ? [] : [object] } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: definition() }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: {
      revision: version, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(definition())],
    } })
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ revision: version, objects: { Deal: { settings: { label: 'Deals', archived: !archived } } } })
    archived = !archived
    version = archived ? candidate : 'c'.repeat(64)
    return route.fulfill({ json: { revision: version } })
  })
  await page.goto('/crm/settings/metadata')
  await expect(page).toHaveURL('/crm/settings')
  await expect(page.getByRole('button', { name: 'Reload published metadata' })).toHaveCount(0)
  await expect(page.getByText(revision)).toHaveCount(0)
  for (const [tab, command] of [['Active', 'Archive object'], ['Archived', 'Restore object']]) {
    await page.getByRole('tab', { name: tab }).click()
    const name = command + ' · Deals'
    const action = page.getByRole('button', { name: 'Object actions · Deals' })
    await action.click()
    await page.getByRole('menuitem', { name: command }).click()
    await page.getByRole('dialog', { name }).getByRole('button', { name: command, exact: true }).click()
    await expect(action).toHaveCount(0)
    await expect(page).toHaveURL('/crm/settings')
    await expect(page.getByRole('tab', { name: tab, selected: true })).toBeVisible()
  }
  await page.getByRole('tab', { name: 'Active' }).click()
  await page.getByRole('button', { name: 'Object actions · Deals' }).click()
  await expect(page.getByRole('menuitem', { name: 'Archive object' })).toBeVisible()
})

test('object deletion requires confirmation and keeps the old key reserved', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  const entry = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true }
  const factory = { ...entry, key: 'User', instance: false, open: false }
  const active = { ...entry, properties: [
    { path: '/settings/label', editable: true, value: 'Deals' },
    { path: '/settings/archived', editable: true },
    { path: '/settings/deleted', editable: true },
  ] }
  const deleted = { ...entry, open: false, addFields: false, addRelations: false,
    properties: [{ path: '/settings/deleted', editable: false, value: true }] }
  const document = { settings: { label: 'Deals' }, fields: { code: { type: 'short_text', settings: { hidden: true } } } }
  let published = false
  let reviewed: string | null = null
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: published ? candidate : revision, items: published ? [] : [object],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      revision: published ? candidate : revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }],
      objects: [factory, published ? deleted : active],
    } })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.url().endsWith('/preview')) {
      expect(req.postDataJSON()).toEqual({ revision, objects: { Deal: {
        ...document, settings: { ...document.settings, deleted: true },
      } } })
      reviewed = req.postData()
      return route.fulfill({ json: { revision, candidate, objects: [deleted] } })
    }
    expect(req.postData()).toBe(reviewed)
    published = true
    return route.fulfill({ json: { revision: candidate } })
  })
  await page.goto('/crm/settings')
  const actions = page.getByRole('button', { name: 'Object actions · Deals' })
  const remove = page.getByRole('menuitem', { name: 'Delete object' })
  const dialog = page.getByRole('dialog', { name: 'Delete object · Deals' })
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
  await actions.press('Enter')
  await expectDanger(remove)
  await remove.press('Enter')
  await expect(dialog.getByText(/technical key will remain reserved/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(reviewed).toBeNull()
  await actions.click()
  await remove.click()
  await expect(dialog.getByRole('button', { name: 'Preview' })).toHaveCount(0)
  const confirm = dialog.getByRole('button', { name: 'Delete object' })
  await expectDanger(confirm, 'background-color')
  expect(published).toBe(false)
  await confirm.click()
  await expect(actions).toHaveCount(0)
  await expect(page).toHaveURL('/crm/settings')
  await expect(page.getByRole('row', { name: /Deal/ })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Archived' }).click()
  await expect(page.getByRole('row', { name: /Deal/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'New object' }).click()
  await page.getByRole('textbox', { name: 'Object key' }).fill('Deal')
  await page.getByRole('textbox', { name: 'Singular name' }).fill('Deals')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Object key' })).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByRole('alert').filter({ hasText: /A deleted object reserves this key/ })).toHaveCount(1)
  expect(published).toBe(true)
})

test('pipeline directory names an imported graph and adds only the new pipeline', async ({ page }) => {
  const graph = { field: 'phase', stages: [{ key: 'new', kind: 'start' }, { key: 'won', kind: 'success' },
    { key: 'lost', kind: 'failure' }], transitions: [{ from: 'new', to: 'won' }, { from: 'new', to: 'lost' }] }
  const entry = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true, properties: [
    { path: '/settings/label', editable: true, value: 'Deal' },
    { path: '/settings/pipeline', editable: true, value: graph },
  ] }
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [{ key: 'enum', instanceOpen: true }], objects: [entry],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, records: [], objects: { Deal: {
      settings: { label: 'Deal', pipeline: graph },
      fields: { phase: { type: 'enum', settings: { options: choices } }, assignee: { type: 'relation' } },
      relations: { assignee: { targets: ['User'] } },
    } },
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Пайплайны' }).click()
  await expect(page.getByRole('row', { name: /Основной пайплайн.*main/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Настройки пайплайна' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Действия с пайплайном · Основной пайплайн' }).click()
  await page.getByRole('menuitem', { name: 'Переименовать пайплайн' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('textbox', { name: 'Ключ пайплайна' })).toBeDisabled()
  await dialog.getByRole('textbox', { name: 'Название пайплайна' }).fill('Продажи')
  // The graph and its new selector belong to one batch of quick edits.
  const doc = await saveDeal(page, { ru: true, tab: 'Пайплайны', fieldTypes: [{ key: 'enum', instanceOpen: true }], change: async () => {
    await dialog.getByRole('button', { name: 'Применить' }).click()
    await page.getByRole('button', { name: 'Добавить пайплайн' }).click()
    await expect(dialog.getByRole('textbox')).toHaveCount(2)
    await dialog.getByRole('textbox', { name: 'Название пайплайна' }).fill('Сервис')
    await dialog.getByRole('textbox', { name: 'Ключ пайплайна' }).fill('service')
    await dialog.getByRole('button', { name: 'Применить' }).click()
    await expect(page.getByRole('heading', { name: 'Сервис' })).toBeVisible()
    await page.getByRole('button', { name: 'Настройки пайплайна' }).click()
    await dialog.getByRole('textbox', { name: 'Подпись кнопки «Завершить»' }).fill('Выполнить')
    await dialog.getByRole('textbox', { name: 'Подпись кнопки «Отмена»' }).fill('Отклонить')
    await dialog.getByRole('button', { name: 'Применить' }).click()
    await page.getByRole('button', { name: 'Пайплайны', exact: true }).click()
    const service = page.getByRole('row', { name: /Сервис.*service/ })
    const main = page.getByRole('row', { name: /Продажи.*main/ })
    await expect(service).toBeVisible()
    await page.getByRole('button', { name: 'Поиск', exact: true }).click()
    const search = page.getByRole('textbox', { name: 'Поиск', exact: true })
    await search.fill('сервис')
    await expect(service).toBeVisible()
    await expect(main).toHaveCount(0)
    await search.fill('MAIN')
    await expect(service).toHaveCount(0)
    await main.press('Enter')
    await expect(search).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Продажи' })).toBeVisible()
  } })
  expect(doc.settings.pipeline).toMatchObject({ ...graph, key: 'main', selector: 'pipeline',
    alternatives: [{ key: 'service', assignee: 'assignee', completeLabel: 'Выполнить', cancelLabel: 'Отклонить' }] })
  expect(doc.settings.pipeline).not.toHaveProperty('label')
  expect(doc.fields.pipeline.settings).toMatchObject({
    defaultValue: 'main', options: [{ key: 'main', label: 'Продажи' }, { key: 'service', label: 'Сервис' }],
  })
})

test('starts with an empty menu and saves a pipeline with explicit reopening', async ({ page }) => {
  let published: Definition | undefined
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: published ? candidate : revision, items: published ? [object] : [],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: published }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      revision: published ? candidate : revision, relationTargets: [],
      fieldTypes: ['short_text', 'enum'].map(key => ({ key, instanceOpen: true })),
      objects: published ? [savedDealEntry(published)] : [],
    } })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.url()).toMatch(/\/admin\/metadata$/)
    expect(req.postDataJSON().revision).toBe(revision)
    const doc = req.postDataJSON().objects.Deal
    expect(doc.settings).toMatchObject({ calendarEnabled: false, titleField: 'name',
      pipeline: { key: 'main', label: 'Main pipeline', field: 'phase' } })
    expect(doc.fields.name).toEqual({ type: 'short_text', settings: { label: 'Name', required: true } })
    expect(doc.settings).not.toHaveProperty('kanbanEnabled')
    expect(doc.settings).not.toHaveProperty('kanbanField')
    expect(doc.fields.phase.settings.options).toEqual(['Won', 'Review', 'Lost', 'New'].map((label, order) => ({
      id: expect.any(String), key: label.toLowerCase(), label, labels: { en: label }, active: true, color: 'neutral', order,
    })))
    expect(doc.settings.pipeline.stages).toEqual([
      { key: 'won', kind: 'success' }, { key: 'review', kind: 'normal' },
      { key: 'lost', kind: 'failure' }, { key: 'new', kind: 'start' },
    ])
    expect(doc.settings.pipeline.transitions).toEqual([
      { from: 'new', to: 'review' }, { from: 'new', to: 'lost' }, { from: 'new', to: 'won' },
      { from: 'review', to: 'won' }, { from: 'review', to: 'lost' },
      { from: 'won', to: 'new' }, { from: 'lost', to: 'new' },
    ])
    published = doc
    return route.fulfill({ json: { revision: candidate } })
  })
  await page.goto('/crm/settings')
  await page.getByRole('textbox', { name: 'Singular name' }).fill('Deal')
  await page.getByRole('textbox', { name: 'Plural name' }).fill('Deals')
  await page.getByRole('textbox', { name: 'Object key' }).fill('Deal')
  await expect(page.getByRole('textbox', { name: 'Title field key' })).toHaveValue('name')
  await expect(page.getByRole('textbox', { name: 'Title field name' })).toHaveValue('Name')
  await expect(page.getByRole('combobox', { name: 'Title field' })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('button', { name: 'Add field' }).click()
  await page.getByRole('textbox', { name: 'Field name', exact: true }).fill('Stage')
  await page.getByRole('textbox', { name: 'Field key', exact: true }).fill('phase')
  await page.getByRole('combobox', { name: 'Field type' }).click()
  await page.getByRole('option', { name: 'Enum', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add field' })
  for (const label of ['Won', 'Review', 'Lost', 'New']) {
    await dialog.getByRole('textbox', { name: 'Option key' }).last().fill(label.toLowerCase())
    const name = dialog.getByRole('textbox', { name: 'Value', exact: true }).last()
    await name.fill(label)
    await name.press('Enter')
  }
  await page.getByRole('switch', { name: 'Use as pipeline stages' }).click()
  for (const [role, label] of [['Start', 'New'], ['Success', 'Won'], ['Failure', 'Lost']]) {
    await dialog.getByRole('combobox', { name: role, exact: true }).click()
    await page.getByRole('option', { name: label, exact: true }).click()
  }
  await page.getByRole('switch', { name: /Allow reopening/ }).click()
  await page.getByText('Allowed transitions', { exact: true }).click()
  await page.getByRole('combobox', { name: 'From New', exact: true }).click()
  await page.getByRole('option', { name: 'Won' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-field-usage=card]')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Apply changes' }).click()
  await expect(page.getByText('Stage · phase')).toBeVisible()
  expect(published).toBeUndefined()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(page.getByRole('heading', { name: 'Deal', exact: true })).toBeVisible()
  await page.goto('/crm/Deal')
  await expect(page.locator('[data-shell=menu]').getByText('Deals', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'New record' })).toBeVisible()
})

test('disabling manual creation hides table, board and column actions while keeping navigation', async ({ page }) => {
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: candidate, items: [{ ...object, allowCreateManual: false }],
  } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  await page.route('**/api/web/presentation/kanban', route => route.fulfill({ json: {
    scope, columns: route.request().postDataJSON().columns.map(() => ({ items: [], total: 0 })),
  } }))
  await page.goto('/crm/Deal')
  await expect(page.locator('[data-shell=menu]').getByText('Deals', { exact: true })).toBeVisible()
  const board = page.getByRole('tab', { name: 'Kanban', exact: true })
  await expect(board).toBeVisible()
  const create = page.getByRole('button', { name: /^New record/ })
  await expect(create).toHaveCount(0)
  await board.click()
  await expect(page.getByRole('region', { name: 'New', exact: true })).toBeVisible()
  await expect(create).toHaveCount(0)
})

test('Kanban defaults to a dialog and restores the last loaded card and column', async ({ page }) => {
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  const row = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  const items = Array.from({ length: 30 }, (_, i) => ({
    ...row, id: i.toString().padStart(8, '0') + id.slice(8), values: { ...row.values, name: 'Deal ' + i },
  }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [{ ...object, openCard: 'panel', createBoardCard: 'panel' }] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const requested = route.request().postDataJSON().columns
    const columns = requested.map(({ value, cursor }: { value: string | null; cursor?: string }) => {
      if (value !== row.values.phase) return { items: [], total: 0 }
      if (!cursor) return { items, total: 31, nextCursor: 'more' }
      expect(requested).toEqual([{ value: 'new', cursor: 'more' }])
      return { items: [row], total: 31 }
    })
    return route.fulfill({ json: { scope, columns } })
  })
  await page.route('**/api/web/records/Deal/layouts/compact', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Deal/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Deal/capabilities', route => route.fulfill({ json: {
    revision: candidate, items: [{ id, version: 1, actions: object.actions }],
  } }))
  await routeLive(page, ws => ws.onMessage(() => ws.send(JSON.stringify({
    type: 'ready', selection: 1, cursor: 1, page: { items: [row], order: [id], total: 1, nextCursor: '' },
  }))))
  await page.route('**/api/web/records/Deal/layouts/create', route => route.fulfill({ status: 404 }))
  const draft = { id: savedId, revision: 1, values: {} }
  await page.route('**/api/web/records/Deal/drafts', route => route.fulfill({ json: draft }))
  await page.route('**/api/web/records/Deal/drafts/' + savedId, route => {
    if (route.request().method() === 'PATCH') {
      expect(route.request().postDataJSON()).toEqual({ revision: 1, values: { phase: 'new' } })
      draft.values = { phase: 'new' }
      draft.revision++
    }
    return route.fulfill({ json: draft })
  })
  await page.route('**/api/web/records/Deal/drafts/' + savedId + '?revision=2', route => {
    expect(route.request().method()).toBe('DELETE')
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const lane = page.getByRole('region', { name: 'New', exact: true })
  await lane.getByRole('article').first().hover()
  await page.mouse.wheel(0, 4000)
  const acme = lane.getByRole('button', { name: 'Acme' })
  await expect(acme).toBeAttached()
  await acme.scrollIntoViewIfNeeded()
  await expect(acme).toBeInViewport()
  const position = await acme.boundingBox()
  await acme.click()
  const dialog = page.getByRole('dialog', { name: 'Record', exact: true })
  await expect(dialog.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Acme')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(acme).toBeInViewport()
  expect(await acme.boundingBox()).toEqual(position)
  await lane.getByRole('button', { name: 'New record · New' }).click()
  const panel = page.getByRole('region', { name: 'Record', exact: true })
  await expect(panel.locator('[data-card-title]').getByRole('textbox')).toBeVisible()
  expect(draft.values).toEqual({ phase: 'new' })
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect.poll(() => acme.boundingBox()).toEqual(position)
})

test('unavailable Kanban and analytics keep the view tabs and retry only the failed dataset', async ({ page }) => {
  await savedTab(page, 'Analytics')
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values: { kanbanColumnWidth: 240 } }, canManage: false,
    personal: { revision: 1, values: { 'recordViews.Deal': { tabs: { [savedId]: { mode: 'analytics' } } } } },
  } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  const row = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  let missing = true
  await page.route('**/api/web/presentation/kanban', route => {
    if (missing) return route.fulfill({ status: 404 })
    const columns = route.request().postDataJSON().columns.map(({ value }: { value: string | null }) =>
      value === 'new' ? { items: [row], total: 1 } : { items: [], total: 0 })
    return route.fulfill({ json: { scope, columns } })
  })
  let narrow = true
  let detail = false
  await page.route('**/api/web/presentation/analytics', route => {
    if (route.request().postDataJSON().kind === 'records') {
      return detail ? route.fulfill({ json: { scope, records: { items: [row] } } }) : route.fulfill({ status: 404 })
    }
    if (narrow) return route.fulfill({ status: 413 })
    return route.fulfill({ json: { scope, groups: [{ keys: ['new'], values: [1], drilldown: {} }] } })
  })
  await page.goto('/crm/Deal')
  const kanban = page.getByRole('tab', { name: 'Kanban', exact: true })
  const analytics = page.getByRole('tab', { name: 'Analytics', exact: true })
  const failure = page.getByRole('alert')
  const refresh = failure.getByRole('button', { name: 'Refresh', exact: true })
  await kanban.click()
  await expect(failure.getByRole('heading', { name: 'Could not complete the request' })).toBeVisible()
  await expect(failure).not.toContainText('404')
  const lanes = page.getByRole('tabpanel').locator('[data-column]')
  await expect(lanes.locator('header')).toHaveText(['New', 'Won', 'Lost'])
  await expect(lanes.first()).toHaveCSS('width', '240px')
  await expect(lanes.locator('[data-lane-color]')).toHaveCount(3)
  await expect(lanes.locator('button, [data-items]')).toHaveCount(0)
  await expect(analytics).toBeEnabled()
  missing = false
  await refresh.click()
  await expect(page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })).toBeVisible()
  await expect(lanes.first()).toHaveCSS('width', '240px')
  await analytics.click()
  await expect(failure.getByRole('heading', { name: 'Narrow the selection or group by another field.' })).toBeVisible()
  await expect(kanban).toBeEnabled()
  narrow = false
  await refresh.click()
  await page.getByRole('button', { name: /New.*1/ }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Could not complete the request' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeEnabled()
  detail = true
  await refresh.click()
  await expect(dialog.getByRole('link', { name: 'Acme' })).toBeVisible()
})

test('drags a pipeline card through preview and opens the corresponding analytics group', async ({ page, iam }) => {
  iam.preferences = { mode: 'light' }
  const row = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  let preview: string | null = null
  let blocked = true
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let attempts = 0
  let slowRead: Promise<void> | undefined
  let resolveRead!: () => void
  await savedTab(page, 'Analytics')
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: false,
    personal: { revision: 1, values: { 'recordViews.Deal': { tabs: { [savedId]: { mode: 'analytics' } } } } },
  } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [{ ...object, tasksEnabled: true }] } }))
  await page.route('**/api/web/records/Deal/' + id + '/*', async route => {
    const req = route.request()
    if (req.url().endsWith('/pipeline')) {
      await slowRead
      return route.fulfill({ json: {
        modelRevision: candidate, version: row.version, field: 'phase', stage: 'new', kind: 'start',
        history: [], transitions: [{ from: 'new', to: 'won', kind: 'complete' }],
      } })
    }
    if (req.url().endsWith('/transition-preview')) {
      preview = req.postData()
      expect(req.postDataJSON()).toEqual({ modelRevision: candidate, version: 1, to: 'won', values: {} })
      if (blocked) return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD',
        issues: [{ object: 'Deal', id, field: 'phase', code: 'pipeline_transition' }] } })
      return route.fulfill({ json: { id, version: 2, values: { ...row.values, phase: 'won' } } })
    }
    expect(req.url()).toMatch(/\/transition$/)
    expect(req.postData()).toBe(preview)
    expect(req.headers()['idempotency-key']).toBeTruthy()
    if (++attempts === 1) {
      await pending
      return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD',
        issues: [{ object: 'Task', code: 'task_open_subtasks' }] } })
    }
    row.values.phase = 'won'
    row.version++
    return route.fulfill({ json: row })
  })
  await page.route('**/api/web/presentation/kanban', route => {
    const body = route.request().postDataJSON()
    const columns = body.columns.map(({ value }: { value: string | null }) =>
      value === row.values.phase ? { items: [row], total: 1 } : { items: [], total: 0 })
    return route.fulfill({ json: { scope, columns } })
  })
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    const filter = { field: 'phase', op: 'eq', value: 'won' }
    if (body.kind === 'records') {
      expect(body.query.filter).toEqual(filter)
      return route.fulfill({ json: { scope, records: { items: [row] } } })
    }
    expect(body.groupBy).toEqual(['phase'])
    return route.fulfill({ json: { scope, groups: [{ keys: ['won'], values: [1], drilldown: { filter } }] } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const won = page.getByRole('region', { name: 'Won', exact: true })
  const title = page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })
  const body = page.locator('body')
  await expect(title).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  await title.hover()
  await page.mouse.down()
  await expect(body).not.toHaveCSS('cursor', 'grabbing')
  const area = (await won.locator('[data-items]').boundingBox())!
  await page.mouse.move(area.x + 40, area.y + 48, { steps: 12 })
  await expect(won.getByRole('button', { name: 'Acme' })).toBeVisible()
  await expect(body).toHaveCSS('cursor', 'grabbing')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(body).not.toHaveCSS('cursor', 'grabbing')
  await expect(page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })).toBeVisible()
  const handle = page.getByRole('group', { name: /Move.*Acme/ })
  await expect(handle).toHaveAttribute('aria-grabbed', 'false')
  expect(preview).toBeNull()
  const lost = page.getByRole('region', { name: 'Lost', exact: true })
  const denied = (await lost.locator('[data-items]').boundingBox())!
  await title.hover()
  await page.mouse.down()
  const permission = page.waitForResponse(response => response.url().endsWith('/pipeline'))
  await page.mouse.move(denied.x + 32, denied.y + 48, { steps: 12 })
  await permission
  await expect(lost.getByRole('button', { name: 'Acme' })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })).toBeVisible()
  await page.mouse.up()
  // The pointer drop releases the handle asynchronously before the next keyboard drag.
  await expect(handle).toHaveAttribute('aria-grabbed', 'false')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(preview).toBeNull()
  slowRead = new Promise<void>(resolve => { resolveRead = resolve })
  const canceled = page.waitForRequest(request => request.url().endsWith('/pipeline'))
  try {
    await handle.press('Space')
    await expect(handle).toHaveAttribute('aria-grabbed', 'true')
    await page.keyboard.press('ArrowRight')
    await canceled
    await expect(title).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(handle).not.toHaveAttribute('aria-grabbed', 'true')
  } finally { resolveRead() }
  slowRead = new Promise<void>(resolve => { resolveRead = resolve })
  const pendingRead = page.waitForRequest(request => request.url().endsWith('/pipeline'))
  try {
    await title.dragTo(won.locator('[data-items]'), { steps: 12 })
    await pendingRead
    await expect(title).toBeVisible()
    await expect(won.getByRole('button', { name: 'Acme' })).toHaveCount(0)
    expect(preview).toBeNull()
  } finally { resolveRead() }
  await expect(page.getByRole('alert')).toHaveText('The transition conditions are not met.')
  const reason = page.getByRole('alert').getByRole('button', { name: 'The transition conditions are not met.' })
  await expect(reason).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  await expect(page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })).toBeVisible()
  expect(row.version).toBe(1)
  blocked = false
  try {
    await title.dragTo(won.locator('[data-items]'), { steps: 12 })
    await expect.poll(() => attempts).toBe(1)
    await expect(won.getByRole('button', { name: 'Acme' })).toBeVisible()
    await expect(won.locator('header')).toContainText('Won1')
  } finally { release() }
  await expect(page.getByRole('alert')).toHaveText('There are open subtasks.')
  await expect(page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })).toBeVisible()
  await expect(won.locator('header')).toContainText('Won0')
  await title.dragTo(won.locator('[data-items]'), { steps: 12 })
  await expect(body).not.toHaveCSS('cursor', 'grabbing')
  await expect(won.getByRole('button', { name: 'Acme' })).toBeVisible()
  await expect.poll(() => row.version).toBe(2)
  await page.getByRole('tab', { name: 'Analytics', exact: true }).click()
  await page.getByRole('button', { name: /Won.*1/ }).click()
  await expect(page.getByRole('dialog').getByText('Acme')).toBeVisible()
})

test('the pipeline tab menu saves Schedule and related fields independently of Kanban settings', async ({ page }) => {
  await readOnlyPipeline(page)
  const parent = { type: 'relation', relation: 'one', multiple: false, create: true, update: true,
    targets: ['Deal'], settings: { label: 'Parent' }, attributes: [{ key: 'parentId', role: 'id', kind: 'uuid', sortable: false }] }
  const date = (key: string) => ({ type: 'date', multiple: false, create: true, update: true, componentOnly: true,
    attributes: [{ key, role: 'value', kind: 'date', sortable: true, operators: ['lt', 'gte', 'gt', 'isNull'] }] })
  const configured = { hidden: ['lost'], boardOrder: 'automatic' }
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: false, personal: { revision: 1,
    values: { 'recordViews.Deal': { tabs: { 'pipeline:main': configured } } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(state.personal.revision)
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', titleField: 'name', revision: candidate, maxHops: 2,
    pipelines: [{ ...stages[0], key: 'main', label: 'Sales' }], schedule: { start: 'starts', end: 'ends' },
    fields: { ...fields, parent, starts: date('starts'), ends: date('ends') },
  } }))
  await page.route('**/api/web/records/Deal/capabilities', route => route.fulfill({ json: {
    revision: candidate, items: [{ id, version: 1, actions: ['read', 'update'] }],
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const { groupBy, query, columns } = route.request().postDataJSON()
    expect(groupBy).toBe('phase')
    expect(columns).toEqual([{ value: 'new' }, { value: 'won' }])
    expect(query.fields).not.toContain('schedule')
    expect(query.fields).not.toContain('parent.name')
    const row = { id, version: 1, values: { name: 'Acme', phase: 'new',
      ...query.fields.includes('starts') && { starts: '2026-03-10' },
      ...query.fields.includes('ends') && { ends: '2026-03-12' } },
      relatedValues: query.relatedFields?.includes('parent.name') ? { 'parent.name': 'Parent deal' } : undefined }
    return route.fulfill({ json: { scope, columns: [{ items: [row], total: 1 }, { items: [], total: 0 }] } })
  })
  await page.goto('/crm/Deal')
  const tab = page.getByRole('tab', { name: 'Sales', exact: true })
  await tab.click()
  const lane = page.getByRole('region', { name: 'New', exact: true })
  await expect(lane.getByText('Acme')).toBeVisible()
  const dates = lane.getByText('03/10/2026 – 03/12/2026')
  await expect(dates).toHaveCount(0)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const picker = page.locator('[data-visible-fields]')
  await expect(picker.locator('[data-field-key=starts], [data-field-key=ends], [data-field-key=name], [data-field-key=phase]')).toHaveCount(0)
  await picker.getByRole('button', { name: 'Schedule', pressed: false }).click()
  await expect(dates).toBeVisible()
  await picker.locator('[data-field-group=parent]').hover()
  const related = page.getByRole('menu', { name: 'Parent' })
  await related.getByRole('button', { name: 'Name', pressed: false }).click()
  await expect(lane.getByText('Parent deal')).toBeVisible()
  await expect.poll(() => state.personal.values['recordViews.Deal'].tabs['pipeline:main'])
    .toEqual({ ...configured, extra: ['schedule', 'parent.name'] })
  await page.reload()
  await tab.click()
  await expect(dates).toBeVisible()
  await expect(lane.getByText('Parent deal')).toBeVisible()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  await expect(settings.getByRole('checkbox', { name: 'Lost' })).not.toBeChecked()
  await settings.getByRole('button', { name: 'Visible fields' }).click()
  await expect(picker.getByRole('button', { name: 'Parent.Name', pressed: true })).toBeVisible()
  await expect(picker.getByRole('button', { name: 'Schedule', pressed: true })).toBeVisible()
})

test('ordinary column changes are shared across boards and respect revision conflicts and personal order', async ({ page }) => {
  await savedTab(page, 'My board')
  const tabs = { board: { mode: 'board', groupBy: 'phase', hidden: ['lost'], laneOrder: ['won', 'new', 'lost', null],
    boardColors: { mode: 'field', field: 'phase' } },
    [savedId]: { mode: 'board', groupBy: 'phase' } }
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: true,
    personal: { revision: 1, values: { 'recordViews.Deal': { tabs } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    state.personal = { revision: state.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: state })
  })
  let model = revision
  const source = { key: 'phases', name: 'Phases', options: choices.map(choice =>
    choice.key === 'won' ? { ...choice, icon: 'star', color: 'lime', labels: { en: 'Won', ru: 'Успех' } } : choice) }
  let reject = 0
  await page.route('**/api/web/admin/metadata/catalogs', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: model, objects: [], relationTargets: [], fieldTypes: [], optionCatalogs: { [id]: { ...source, multiUse: true } },
    } })
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ id, revision: model, name: 'Phases', key: 'phases' })
    if (reject) return route.fulfill({ status: reject, json: { error: reject === 409 ? 'metadata_revision_conflict' : 'metadata_forbidden' } })
    source.options = body.options
    model = model === revision ? candidate : 'c'.repeat(64)
    return route.fulfill({ json: { revision: model } })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: model, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', titleField: 'name', revision: model, maxHops: 2, fields: { ...fields, phase: { ...fields.phase, update: true,
      settings: { label: 'Stage', optionSource: { kind: 'catalog', catalogId: id }, options: source.options } } },
  } }))
  await page.route('**/api/web/presentation/kanban', route => route.fulfill({ json: {
    scope: { ...scope, revision: model }, columns: route.request().postDataJSON().columns.map(({ value }: { value: string }) =>
      value === 'won' ? { items: [{ id, version: 1, values: { name: 'Acme', phase: 'won' } }], total: 1 } : { items: [], total: 0 }),
  } }))
  await page.goto('/crm/Deal')
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  await tab('Kanban').click()
  const lanes = page.locator('[data-column]')
  const menu = async (name: string, action: string) => {
    await page.getByRole('button', { name: 'Column settings · ' + name }).click()
    await expect(page.getByRole('menuitem', { name: 'Configure stage' })).toHaveCount(0)
    await page.getByRole('menuitem', { name: action }).click()
  }
  await expect(lanes.first().getByRole('article')).toHaveAttribute('style', /--color-lime-500/)
  await menu('Won', 'Add column to the right')
  const name = page.getByRole('textbox', { name: 'Column name' })
  const apply = page.getByRole('button', { name: 'Apply', exact: true })
  await name.fill('Review')
  await page.getByRole('textbox', { name: 'Option key' }).fill('review')
  await apply.click()
  await expect(lanes.nth(1)).toHaveAttribute('aria-label', 'Review')
  expect(source.options.map(item => item.key)).toEqual(['new', 'won', 'review', 'lost'])
  await tab('My board').click()
  await expect(lanes.nth(2)).toHaveAttribute('aria-label', 'Review')
  await menu('Won', 'Column settings')
  await name.fill('Signed')
  await page.getByRole('button', { name: 'Choose color' }).click()
  await page.getByRole('button', { name: 'rose', exact: true }).click()
  await apply.click()
  await expect(lanes.nth(1)).toHaveAttribute('aria-label', 'Signed')
  expect(source.options[1]).toMatchObject({ icon: 'star', labels: { en: 'Signed', ru: 'Успех' } })
  await page.reload()
  await tab('Kanban').click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Signed')
  await expect(lanes.first().getByRole('article')).toHaveAttribute('style', /--color-rose-500/)
  await expect(lanes.first().locator('[data-lane-color]')).toHaveAttribute('style', /--color-rose-500/)
  await expect(lanes.nth(1)).toHaveAttribute('aria-label', 'Review')
  await expect(page.getByRole('region', { name: 'Lost' })).toHaveCount(0)
  for (reject of [403, 409]) {
    await menu('Review', 'Column settings')
    await name.fill('Blocked')
    await apply.click()
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible()
    await expect(name).toHaveValue('Blocked')
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(lanes.nth(1)).toHaveAttribute('aria-label', 'Review')
  }
})

test('an ordinary column publishes entry on the field and keeps the disabled exit for another tab', async ({ page }) => {
  await savedTab(page, 'My board')
  const board = { mode: 'board', groupBy: 'phase' }
  const tabs = { board, [savedId]: board }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: true,
    personal: { revision: 1, values: { 'recordViews.Deal': { tabs } } },
  } }))
  const exit = [{ field: 'name', op: 'eq', value: 'Past' }]
  const exitAutomations = [{ key: 'notify', phase: 'after' }]
  await page.route('**/api/web/admin/workflows?limit=200', route => route.fulfill({ json: { items: [
    { key: 'prepare', object: 'Deal', label: 'Draft', revision: 1, published: 1, pipeline: true, publishedObject: 'Deal', publishedLabel: 'Prepare', beforeSave: true },
    { key: 'notify', object: 'Deal', label: 'Draft', revision: 1, published: 1, pipeline: true, publishedObject: 'Deal', publishedLabel: 'Notify' },
  ] } }))
  const optionSource = { kind: 'catalog', catalogId: id }
  let definition: Definition = { fields: { phase: { type: 'enum', settings: { optionSource } } },
    settings: { kanbanColumns: [{ field: 'phase', key: 'new', exit, exitAutomations }] } }
  let model = revision
  let preview = ''
  const item = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    properties: [{ path: '/settings/kanbanColumns', editable: true }] }
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    version: 1, format: 'mpcrm.configuration', objects: { Deal: definition }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      revision: model, objects: [item], relationTargets: [], fieldTypes: [],
      optionCatalogs: { [id]: { key: 'phases', name: 'Phases', options: choices } },
    } })
    if (req.url().endsWith('/preview')) {
      preview = req.postData()!
      expect(req.postDataJSON()).toEqual({ revision: model, objects: { Deal: { ...definition, settings: {
        kanbanColumns: [{ field: 'phase', key: 'new', exit, exitAutomations, required: ['name'], entryAutomations: [{ key: 'prepare', phase: 'before' }], entry: [{ field: 'name', op: 'eq', value: 'Ready' }],
          ...model === candidate && { disabledTargets: ['won'] } }],
      } } } })
      return route.fulfill({ json: { revision: model, candidate: model === revision ? candidate : 'c'.repeat(64), objects: [item] } })
    }
    expect(req.postData()).toBe(preview)
    definition = req.postDataJSON().objects.Deal
    model = model === revision ? candidate : 'c'.repeat(64)
    return route.fulfill({ json: { revision: model } })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: model, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', titleField: 'name', revision: model, maxHops: 2,
    kanban: { entryRequired: true, exitRequired: model !== revision, entryConditions: true, exitConditions: model !== revision, entryAutomations: true, exitAutomations: model !== revision, transitions: model !== revision, manage: true },
    fields: { ...fields, phase: { ...fields.phase, update: true, settings: { label: 'Stage', optionSource, options: choices } } },
  } }))
  await page.route('**/api/web/presentation/kanban', route => route.fulfill({ json: {
    scope: { ...scope, revision: model }, columns: route.request().postDataJSON().columns.map(() => ({ items: [], total: 0 })),
  } }))
  const open = async (tab: string) => {
    await page.getByRole('tab', { name: tab, exact: true }).click()
    await page.getByRole('button', { name: 'Column settings · New' }).click()
    if (model === revision) await expect(page.getByRole('menuitem', { name: 'Allowed transitions' })).toHaveCount(0)
    await page.getByRole('menuitem', { name: 'Column settings' }).click()
    await expect(page.getByText('Entry conditions')).toBeVisible()
  }
  await page.goto('/crm/Deal')
  await open('Kanban')
  await expect(page.getByText('Required on exit')).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Required on entry' }).click()
  await page.getByRole('option', { name: 'Name' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByText('Exit conditions')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /On exit/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'On entry before saving' }).click()
  await expect(page.getByRole('option', { name: /Notify/ })).toHaveCount(0)
  await page.getByRole('option', { name: /Prepare/ }).click()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Add condition' }).click()
  const filter = page.getByRole('dialog', { name: 'Filter', exact: true })
  await filter.getByRole('combobox', { name: 'Value', exact: true }).fill('Ready')
  await filter.getByRole('button', { name: 'Apply', exact: true }).click()
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await open('My board')
  await expect(page.getByRole('combobox', { name: 'Required on exit' })).toBeVisible()
  await expect(page.getByText('Exit conditions')).toBeVisible()
  await expect(page.getByText('Prepare · prepare', { exact: true })).toBeVisible()
  await expect(page.getByText('Notify · notify', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit condition' })).toHaveCount(2)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  const directions = async () => {
    await page.getByRole('button', { name: 'Column settings · New' }).click()
    await page.getByRole('menuitem', { name: 'Allowed transitions' }).hover()
  }
  await directions()
  const won = page.getByRole('menuitemcheckbox', { name: 'Won' })
  await expect(won).toBeChecked()
  await won.click()
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  await directions()
  await expect(won).not.toBeChecked()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Lost' })).toBeChecked()
})

test('ordinary Kanban tabs remember their own single-select grouping beside a fixed pipeline', async ({ page }) => {
  await readOnlyPipeline(page)
  await savedTab(page, 'My board')
  const channel = { ...fields.phase, settings: { label: 'Channel', options: [
    { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' },
  ] }, attributes: [{ ...fields.phase.attributes[0], key: 'channel' }] }
  const tags = { ...channel, type: 'multi_enum', multiple: true, settings: { ...channel.settings, label: 'Tags' },
    attributes: [{ ...channel.attributes[0], key: 'tags' }] }
  const tabs = { board: { mode: 'board', groupBy: 'channel' },
    [savedId]: { mode: 'board', groupBy: 'phase', hidden: ['lost'], laneOrder: ['won'], extra: ['channel'] } }
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: false,
    personal: { revision: 1, values: { 'recordViews.Deal': { tabs } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const body = route.request().postDataJSON()
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', titleField: 'name', revision: candidate, maxHops: 2, fields: { ...fields, channel, tags },
    pipelines: [{ ...stages[0], key: 'main', label: 'Sales' }],
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const { columns, groupBy } = route.request().postDataJSON()
    expect(['phase', 'channel']).toContain(groupBy)
    return route.fulfill({ json: { scope, columns: columns.map(() => ({ items: [], total: 0 })) } })
  })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const lane = (name: string) => page.getByRole('region', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  const picker = dialog.getByRole('combobox', { name: 'Group by' })
  async function settings(name: string) {
    await tab(name).click()
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
    await expect(dialog).toBeVisible()
  }
  async function groupBy(name: string) {
    await picker.click()
    await expect(page.getByRole('option', { name: 'Tags' })).toHaveCount(0)
    await page.getByRole('option', { name, exact: true }).click()
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
  }
  await page.goto('/crm/Deal')
  await settings('My board')
  await expect(picker).toHaveText('Stage')
  await groupBy('Channel')
  await expect(lane('Email')).toBeVisible()
  await expect.poll(() => state.personal.values['recordViews.Deal'].tabs[savedId])
    .toMatchObject({ groupBy: 'channel', laneOrder: [], hidden: [], extra: ['channel'] })
  await settings('Kanban')
  await expect(picker).toHaveText('Channel')
  await groupBy('Stage')
  await expect(tab('Kanban')).toHaveAttribute('aria-selected', 'true')
  await expect(lane('New')).toBeVisible()
  await expect.poll(() => state.personal.values['recordViews.Deal'].tabs.board.groupBy).toBe('phase')
  await page.reload()
  await tab('Kanban').click()
  await expect(lane('New')).toBeVisible()
  await settings('My board')
  await expect(picker).toHaveText('Channel')
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
  await expect(lane('Email')).toBeVisible()
  await settings('Sales')
  await expect(picker).toHaveCount(0)
  await expect(dialog.getByRole('checkbox', { name: 'New' })).toBeChecked()
})

test('Kanban edits tags and the schedule in place and keeps the changes after reload', async ({ page }) => {
  const date = (key: string) => ({ ...fields.name, type: 'date', componentOnly: true,
    attributes: [{ key, role: 'value', kind: 'date', sortable: true }] })
  const values = { 'recordViews.Deal': { tabs: { board: { groupBy: 'phase', extra: ['schedule'] } } } }
  const workspace = {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false,
  }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: workspace }))
  await page.route('**/api/web/workspace/preferences', route => {
    workspace.personal = { revision: 2, values: route.request().postDataJSON().values }
    return route.fulfill({ json: workspace })
  })
  const tags = { ...fields.name, type: 'multi_enum', multiple: true, settings: { label: 'Tags' },
    attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] }
  const model = { object: 'Deal', revision: candidate, titleField: 'name', maxHops: 2, tagField: 'tags',
    fields: { ...fields, tags, departure: date('departure'), arrival: date('arrival') },
    schedule: { start: 'departure', end: 'arrival' } }
  const row = { id, version: 2, values: { name: 'Acme', phase: 'new', tags: [] as string[],
    departure: '2026-03-08', arrival: '2026-03-09' } }
  const locked = { id: savedId, version: 1, values: { name: 'Read only', phase: 'won', tags: ['red'], departure: null, arrival: null } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Deal/capabilities', route => route.fulfill({ json: { revision: candidate,
    items: [{ id, version: row.version, actions: ['read', 'update'] }, { id: savedId, version: 1, actions: ['read'] }] } }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: [{ key: 'red', label: 'Red', color: 'red', active: true }],
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const { query } = route.request().postDataJSON()
    const columns = [row, locked].map(item => ({ total: 1, items: [{ ...item,
      values: Object.fromEntries(Object.entries(item.values).filter(([key]) => query.fields.includes(key))) }] }))
    return route.fulfill({ json: { scope, columns: [...columns, { total: 0, items: [] }, { total: 0, items: [] }] } })
  })
  await page.route('**/api/web/records/Deal/' + id, route => {
    expect(route.request().method()).toBe('PATCH')
    const changes = row.version === 2 ? { tags: ['red'] } : { arrival: '2026-03-10' }
    expect(route.request().postDataJSON()).toEqual({ version: row.version, values: changes })
    Object.assign(row.values, changes)
    row.version++
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const card = page.getByRole('article').filter({ hasText: 'Acme' })
  const reader = page.getByRole('article').filter({ hasText: 'Read only' })
  await card.getByRole('button', { name: 'Add tag' }).click()
  await page.keyboard.type('Red')
  await page.keyboard.press('Enter')
  await expect.poll(() => row.version).toBe(3)
  await page.keyboard.press('Escape')
  const dates = card.locator('footer [data-card-schedule]')
  await expect(dates).toHaveText('03/08/2026 – 03/09/2026')
  await dates.click()
  const days = page.getByRole('dialog', { name: 'Dates and reminders' }).getByRole('textbox', { name: 'Duration in days' })
  await days.fill('3')
  await days.press('Enter')
  await expect.poll(() => row.version).toBe(4)
  await expect(page).toHaveURL(/\/crm\/Deal$/)
  await expect(page.locator('[data-board-preview]')).toHaveCount(0)
  await page.reload()
  await expect(card.getByRole('button', { name: 'Remove tag Red' })).toBeVisible()
  await expect(card.locator('dt')).toHaveCount(0)
  await expect(card.locator('footer')).toHaveText('03/08/2026 – 03/10/2026')
  await expect(reader.getByText('Red')).toBeVisible()
  await expect(reader.getByRole('button', { name: /Add tag|Remove tag/ })).toHaveCount(0)
  await expect(reader.locator('[data-card-schedule]')).toBeDisabled()
  await expect(reader.locator('footer')).not.toContainText(/\d/)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const picker = page.locator('[data-visible-fields]')
  await expect(picker.getByRole('button', { name: 'Tags' })).toHaveCount(0)
  await picker.getByRole('button', { name: 'Schedule', pressed: true }).click()
  await expect(card.locator('footer')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Remove tag Red' })).toBeVisible()
})

test('Kanban keeps each cover ratio and centers avatars only on cards with a visible image', async ({ page }) => {
  let mode: 'cover' | 'avatar' = 'cover'
  const values = { 'recordViews.Deal': { tabs: { board: { groupBy: 'phase' } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  const model = () => ({ object: 'Deal', revision: candidate, titleField: 'name', maxHops: 2,
    fields: { ...fields, photo: { ...fields.name, type: 'image', settings: { mode }, attributes: [] } } })
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: model() }))
  await page.route('**/api/web/records/Deal/layouts/compact', route => route.fulfill({ json: {
    schema: model(), layout: { revision: candidate, version: 1, fields: ['photo'], content: [{ title: '', groups: [
      { title: '', widget: 'fields', style: 'tile', labelWidth: 160, width: 'full', rows: [['photo']] },
    ] }] },
  } }))
  await page.route('**/api/web/attachments/*', route => route.fulfill({ contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') }))
  await page.route('**/api/web/presentation/kanban', route => {
    const { query, columns } = route.request().postDataJSON()
    const show = query.fields.includes('photo') && (mode === 'cover' ? query.includeCover : query.includeAvatar)
    const names = ['Square', 'Portrait', 'Hidden', 'Missing', ...Array.from({ length: 20 }, (_, i) => 'Cover ' + (i + 1))]
    const items = names.map((name, i) => ({
      id: String(i).padStart(2, '0') + id.slice(2), version: 1, values: { name, phase: choices[i >= 4 ? 1 : Math.min(i, 2)].key },
      ruleStates: i === 2 ? { photo: { visible: false } } : undefined,
      [mode]: show && i !== 3 ? { id: i === 1 ? savedId : id, width: i % 2 ? 300 : 400, height: 400 } : undefined,
    }))
    return route.fulfill({ json: { scope, columns: columns.map(({ value }: { value: string }) => {
      const matching = items.filter(row => row.values.phase === value)
      return { items: matching, total: matching.length }
    }) } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const card = (name: string) => page.getByRole('article').filter({ has: page.getByRole('button', { name, exact: true }) })
  for (const [name, ratio] of [['Square', 1], ['Portrait', 0.75]] as const) {
    const image = card(name).locator('img')
    await expect(image).toBeVisible()
    const box = (await image.boundingBox())!
    expect(box.width / box.height).toBeCloseTo(ratio, 2)
    expect(box.width).toBeGreaterThan((await card(name).boundingBox())!.width * 0.95)
  }
  for (const name of ['Hidden', 'Missing']) {
    await expect(card(name)).toBeVisible()
    await expect(card(name).locator('img, [data-image-mode]')).toHaveCount(0)
  }
  const portrait = card('Portrait')
  await portrait.hover()
  await page.mouse.wheel(0, 10000)
  await expect(card('Cover 20')).toBeAttached()
  const last = card('Cover 20').getByRole('button', { name: 'Cover 20' })
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
  await page.setViewportSize({ width: 1140, height: 460 })
  await expect(last).toBeInViewport()
  await expect(card('Square')).toBeInViewport()
  mode = 'avatar'
  await page.reload()
  const first = card('Square')
  await expect(first.locator('img')).toBeVisible()
  const avatar = (await first.locator('img').boundingBox())!
  const surface = (await first.boundingBox())!
  expect(avatar.height).toBe(avatar.width)
  expect(avatar.width / surface.width).toBeCloseTo(0.5, 1)
  expect(avatar.x + avatar.width / 2).toBeCloseTo(surface.x + surface.width / 2, 1)
})

test('the board field picker shows related fields in a submenu and persists their values on cards', async ({ page, iam }) => {
  await readOnlyPipeline(page)
  const parent = { type: 'relation', relation: 'one', multiple: false, create: true, update: true,
    targets: ['Deal'], settings: { label: 'Parent' }, attributes: [{ key: 'parentId', role: 'id', kind: 'uuid', sortable: false }] }
  const detail = (key: string, label: string, type = 'short_text') => ({
    ...fields.name, type, settings: { label }, attributes: [{ key, role: 'value', kind: type, sortable: true }],
  })
  const details = { paid: detail('paid', 'Paid', 'boolean'), quantity: detail('quantity', 'Quantity', 'integer'),
    empty: detail('empty', 'Empty'), hidden: detail('hidden', 'Hidden'), withheld: detail('withheld', 'Withheld'), note: detail('note', 'Note') }
  const note = 'LongValue'.repeat(18)
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, parent, ...details }, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const { query, columns } = route.request().postDataJSON()
    expect(query.fields).not.toContain('parent.name')
    const values = { name: 'Acme', phase: 'new', paid: false, quantity: 0, empty: null, hidden: 'Secret', note }
    const row = { id, version: 1, values: Object.fromEntries(Object.entries(values).filter(([key]) => query.fields.includes(key))),
      ruleStates: { hidden: { visible: false } },
      relatedValues: query.relatedFields?.includes('parent.name') ? { 'parent.name': 'Parent deal' } : undefined }
    return route.fulfill({ json: { scope, columns: columns.map(({ value }: { value: string | null }) =>
      value === 'new' ? { items: [row], total: 1 } : { items: [], total: 0 }) } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const lane = page.getByRole('region', { name: 'New', exact: true })
  await expect(lane.getByText('Acme')).toBeVisible()
  await expect(lane.getByText('Parent deal')).toHaveCount(0)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  await settings.getByRole('button', { name: 'Visible fields' }).click()
  const picker = page.locator('[data-visible-fields]')
  await picker.getByRole('button', { name: 'Quantity', pressed: false }).click()
  await picker.getByRole('menuitem', { name: 'Parent' }).click()
  const submenu = page.getByRole('menu', { name: 'Parent' })
  await submenu.getByRole('button', { name: 'Name', pressed: false }).click()
  await expect(submenu.getByRole('button', { name: 'Name', pressed: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker.getByRole('button', { name: 'Parent.Name', pressed: true })).toBeVisible()
  for (const name of ['Paid', 'Hidden', 'Withheld', 'Empty', 'Note']) await picker.getByRole('button', { name, pressed: false }).click()
  await picker.getByRole('button', { name: 'Quantity', pressed: true }).click()
  await picker.getByRole('button', { name: 'Quantity', pressed: false }).click()
  await page.keyboard.press('Escape')
  await settings.getByRole('button', { name: 'Close', exact: true }).last().click()
  await expect(lane.getByText('Parent deal')).toBeVisible()
  const card = lane.getByRole('article')
  await expect(card.locator('dt')).toHaveText(['Parent.Name', 'Paid', 'Empty', 'Note', 'Quantity'])
  await expect(card.locator('dd')).toHaveText(['Parent deal', 'No', '', note, '0'])
  await expect(card).not.toContainText(/New|Secret/)
  await expect(card.locator('footer')).toHaveCount(0)
  expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await expect.poll(() => iam.requests.filter(req => req.url().endsWith('/workspace/preferences')).at(-1)?.postDataJSON())
    .toMatchObject({ values: { 'recordViews.Deal': { tabs: { 'pipeline:': { extra: ['parent.name', 'paid', 'hidden', 'withheld', 'empty', 'note', 'quantity'] } } } } })
})

test('Kanban fills the tab and scrolls a long column independently through a manual move on its second page', async ({ page }) => {
  const values = { kanbanColumnWidth: 320,
    'recordViews.Deal': { tabs: { board: { groupBy: 'phase', boardOrder: 'manual', colorColumns: false } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  const deals = Array.from({ length: 200 }, (_, index) => ({
    id: index.toString().padStart(8, '0') + id.slice(8), version: 1, values: { name: 'Deal ' + (index + 1), phase: 'new' },
  }))
  let boardVersion = 1
  let attempts = 0
  const won = { id, version: 1, values: { name: 'Closed', phase: 'won' } }
  await page.route('**/api/web/presentation/kanban', route => {
    const { columns: requested, query } = route.request().postDataJSON()
    expect(query.limit).toBe(30)
    if (requested[0].cursor === '30' && ++attempts === 1) {
      return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } })
    }
    const columns = requested.map(({ value, cursor }: { value: string | null; cursor?: string }) => {
      if (value === 'won') return { items: [won], total: 1 }
      if (value !== 'new') return { items: [], total: 0 }
      if (cursor) expect(requested).toEqual([{ value: 'new', cursor }])
      const start = Number(cursor ?? 0)
      const end = start + query.limit
      return { items: deals.slice(start, end), total: deals.length, nextCursor: end < deals.length ? String(end) : undefined }
    })
    return route.fulfill({ json: { scope, columns, boardVersion } })
  })
  await page.route('**/api/web/presentation/kanban/move', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      id: deals[30].id, value: 'new', position: { boardVersion: 1, before: deals[29].id },
    })
    const [moved] = deals.splice(30, 1)
    deals.splice(29, 0, moved)
    boardVersion++
    return route.fulfill({ json: moved })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const panel = page.getByRole('tabpanel')
  const lane = panel.getByRole('region', { name: 'New', exact: true })
  const closed = panel.getByRole('button', { name: 'Closed', exact: true })
  await expect(closed).toBeInViewport()
  await expect(panel.getByRole('region', { name: 'Lost', exact: true })).toBeVisible()
  await expectBoardFit(panel)
  const header = lane.getByRole('group', { name: 'New', exact: true })
  const dot = header.locator('[data-lane-color]')
  await expect(dot).toBeVisible()
  await expect(lane).toHaveCSS('width', '320px')
  await expect(header).not.toHaveCSS('box-shadow', 'none')
  await expect(header.locator('[data-heading-fill]')).toHaveCSS('opacity', '0.13')
  const light = await lane.evaluate(element => getComputedStyle(element).backgroundColor)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(lane).not.toHaveCSS('background-color', light)
  await page.setViewportSize({ width: 530, height: 460 })
  await expect(lane).toHaveCSS('width', '320px')
  await expect(dot).toBeInViewport()
  await expect(panel.getByRole('region', { name: 'Lost', exact: true })).not.toBeInViewport()
  await page.setViewportSize({ width: 1140, height: 460 })
  await expectBoardFit(panel)
  const before = await closed.boundingBox()
  const last = lane.getByRole('button', { name: 'Deal 31' })
  const count = lane.getByText('200', { exact: true })
  await expect(count).toBeVisible()
  await expect(last).not.toBeAttached()
  await lane.getByRole('article').first().hover()
  await page.mouse.wheel(0, 4000)
  await expect(lane.getByRole('button', { name: /Refresh/ })).toBeVisible()
  await expect(lane.getByRole('button', { name: 'Deal 30' })).toBeInViewport()
  await expect(count).toBeVisible()
  await lane.getByRole('button', { name: /Refresh/ }).click()
  await expect(last).toBeAttached()
  await last.scrollIntoViewIfNeeded()
  await expect(count).toBeVisible()
  await expect(last).toBeInViewport()
  expect(await closed.boundingBox()).toEqual(before)
  await expectBoardFit(panel)
  const pair = lane.getByRole('article').filter({ hasText: /^Deal 3[01]/ })
  const active = lane.getByRole('group', { name: /Move · Deal 31/ })
  await active.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(pair).toContainText(['Deal 31', 'Deal 30'])
  await page.keyboard.press('Escape')
  await expect(pair).toContainText(['Deal 30', 'Deal 31'])
  await expect(active).toBeFocused()
  expect(boardVersion).toBe(1)

  await last.hover()
  const target = (await lane.getByRole('button', { name: 'Deal 30' }).boundingBox())!
  await page.mouse.down()
  await page.mouse.move(target.x + 8, target.y + 1, { steps: 12 })
  await expect(pair).toContainText(['Deal 31', 'Deal 30'])
  // A late measurement pushes the displayed slot down without a pointer move.
  const y = (await active.boundingBox())!.y
  await lane.getByRole('article').filter({ hasText: 'Deal 29' }).evaluate(card => { card.style.paddingBottom = '96px' })
  await expect.poll(async () => (await active.boundingBox())!.y).toBeGreaterThan(y + 65)
  await expect(pair).toContainText(['Deal 31', 'Deal 30'])
  await page.mouse.up()
  await expect.poll(() => boardVersion).toBe(2)
  await expect.poll(() => attempts).toBe(3)
  await expect(last).toBeInViewport()
  await expect(pair).toContainText(['Deal 31', 'Deal 30'])
  await expect(count).toBeVisible()
  expect(await closed.boundingBox()).toEqual(before)
})

test('Kanban keeps both scrolled columns after a live update and a rejected keyboard move, then reapplies a filter', async ({ page }) => {
  const values = { 'recordViews.Deal': { tabs: { board: { groupBy: 'phase', boardOrder: 'manual' } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  const filter = { field: 'name', op: 'eq', value: 'new 30' }
  await page.route('**/api/web/records/Deal/views', route => route.fulfill({ json: {
    items: [{ id: savedId, scope: 'shared', name: 'My lead', version: 1, editable: false, smartFilter: true, filter }],
    preferences: { version: 1, favorites: [savedId] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  let publish: (() => void) | undefined
  let revision = 1
  await routeLive(page, ws => ws.onMessage(message => {
    const { query, object, after } = JSON.parse(String(message))
    if (object === 'Deal' && !query) publish = () =>
      ws.send(JSON.stringify({ type: 'update', cursor: ++revision, changes: [{ object }] }))
    ws.send(JSON.stringify({ type: 'ready', cursor: after ?? revision, ...query && {
      selection: 1, page: { items: [], order: [], total: 0, nextCursor: '' },
    } }))
  }))
  const make = (phase: string, start: number) => Array.from({ length: 70 }, (_, i) => ({
    id: (start + i).toString().padStart(8, '0') + id.slice(8), version: 1, values: { name: phase + ' ' + (i + 1), phase },
  }))
  const fresh = make('new', 0)
  const closed = make('won', 100)
  await page.route('**/api/web/presentation/kanban', route => {
    const { query, columns: requested } = route.request().postDataJSON()
    const columns = requested.map(({ value, cursor }: { value: string; cursor?: string }) => {
      const source = value === 'won' ? closed : value === 'new' ? fresh : []
      if (query.filter) expect(query.filter).toEqual(filter)
      const found = query.filter ? source.filter(row => row.values.name === filter.value) : source
      const start = cursor ? found.findIndex(row => row.id === cursor) + 1 : 0
      const items = found.slice(start, start + query.limit)
      return { items, total: found.length, nextCursor: start + items.length < found.length ? items.at(-1)?.id : undefined }
    })
    return route.fulfill({ json: { scope: { ...scope, cursor: revision }, boardVersion: revision, columns } })
  })
  let rejected = false
  await page.route('**/api/web/presentation/kanban/move', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      id: fresh[29].id, value: 'new', position: { boardVersion: 1, before: fresh[31].id },
    })
    rejected = true
    revision++
    return route.fulfill({ status: 409, json: { error: 'VERSION_CONFLICT' } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const lane = (name: string) => page.getByRole('region', { name, exact: true })
  for (const name of ['New', 'Won']) {
    const column = lane(name)
    await column.getByRole('article').first().hover()
    await page.mouse.wheel(0, 4000)
    const next = column.getByRole('button', { name: name.toLowerCase() + ' 31' })
    await expect(next).toBeAttached()
    await next.scrollIntoViewIfNeeded()
  }
  const won = lane('Won').getByRole('button', { name: 'won 31' })
  const moving = lane('New').getByRole('group', { name: /Move.*new 30$/ })
  await expect(won).toBeInViewport()
  await moving.press('Space')
  await expect(moving).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(() => rejected).toBe(true)
  await page.getByRole('alert').getByRole('button', { name: 'Dismiss message' }).click()
  await expect(lane('New').getByRole('article').filter({ hasText: /^new 3[01]/ })).toContainText(['new 30', 'new 31'])
  await expect(moving).toBeInViewport()
  await expect(won).toBeInViewport()
  await expect.poll(() => !!publish).toBe(true)
  const changed = fresh.shift()!
  changed.values.phase = 'won'
  closed.push(changed)
  publish!()
  await expect(lane('New').getByText('69', { exact: true })).toBeVisible()
  await expect(lane('Won').getByText('71', { exact: true })).toBeVisible()
  await expect(won).toBeInViewport()
  await expect(moving).toBeInViewport()
  await page.getByRole('group', { name: 'Quick filters' }).getByRole('button', { name: 'My lead' }).click()
  await expect(lane('New').getByText('1', { exact: true })).toBeVisible()
  await expect(moving).toBeInViewport()
  await expect(lane('Won').getByText('0', { exact: true })).toBeVisible()
  await expect(won).not.toBeAttached()
})

test('a short first page continues when its column enters the horizontal viewport', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 650 })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  const reads: string[] = []
  await page.route('**/api/web/presentation/kanban', route => {
    const columns = route.request().postDataJSON().columns.map(({ value, cursor }: { value: string; cursor?: string }) => {
      if (value !== 'new' && value !== 'lost') return { items: [], total: 0 }
      if (cursor) reads.push(value)
      const key = (value === 'new' ? '1' : '2') + (cursor ? '1' : '0')
      const row = { id: key + id.slice(2), version: 1, values: { phase: value, name: value + (cursor ? ' second' : ' first') } }
      return { items: [row], total: 2, nextCursor: cursor ? undefined : 'more' }
    })
    return route.fulfill({ json: { scope, columns } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  await expect(page.getByRole('button', { name: 'new second' })).toBeInViewport()
  const offscreen = page.getByRole('region', { name: 'Lost', exact: true })
  await expect(offscreen).not.toBeInViewport()
  expect(reads).toEqual(['new'])
  await offscreen.scrollIntoViewIfNeeded()
  await expect(offscreen.getByRole('button', { name: 'lost second' })).toBeInViewport()
  expect(reads).toEqual(['new', 'lost'])
})

test('an ordinary drop asks once, keeps rejected edits and commits the corrected value with the move', async ({ page }) => {
  const values = { 'recordViews.Deal': { tabs: { board: { groupBy: 'phase' } } } }
  const workspace = { workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false }
  const moving = { id, version: 1, values: { name: 'Acme', phase: 'new' }, ruleStates: { phase: { optionKeys: ['new', 'won'] } } }
  const reason = { ...fields.name, settings: { label: 'Reason' }, attributes: [{ ...fields.name.attributes[0], key: 'reason' }] }
  let writes = 0
  await page.route('**/api/web/workspace', route => route.fulfill({ json: workspace }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, reason, phase: { ...fields.phase, update: true } }, titleField: 'name', revision: candidate, maxHops: 2,
    kanban: { entryRequired: true, exitRequired: true, entryConditions: true, exitConditions: false, manage: false },
  } }))
  await page.route('**/api/web/records/Deal/' + id + '?**', route => route.fulfill({ json: moving }))
  await page.route('**/api/web/presentation/kanban', route => {
    const columns = route.request().postDataJSON().columns.map(({ value }: { value: string | null }) => {
      const items = value === moving.values.phase ? [moving] : []
      return { items, total: items.length }
    })
    return route.fulfill({ json: { scope, columns } })
  })
  await page.route('**/api/web/records/Deal/' + id + '/validate', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ version: 1, values: { phase: 'won' } })
    const issue = { object: 'Deal', id, field: 'reason', code: 'required' }
    if (!body.values.reason) return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD', issues: [issue, issue] } })
    if (body.values.reason === 'Denied') return route.fulfill({ status: 400, json: {
      error: 'INVALID_RECORD', issues: [{ ...issue, code: 'invalid_value' }],
    } })
    return route.fulfill({ json: { version: 1, schemaRevision: candidate } })
  })
  await page.route('**/api/web/presentation/kanban/move', route => {
    expect(route.request().postDataJSON()).toEqual({ object: 'Deal', id, version: 1, groupBy: 'phase', value: 'won', values: { reason: 'Final' } })
    writes++
    Object.assign(moving.values, { phase: 'won', reason: 'Final' })
    moving.version++
    return route.fulfill({ json: moving })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const card = page.getByRole('region', { name: 'New', exact: true }).getByRole('button', { name: 'Acme' })
  const won = page.getByRole('region', { name: 'Won', exact: true })
  const prompt = page.getByRole('dialog', { name: 'Won' })
  const input = prompt.locator('[data-field-usage=admin] input')
  const confirm = prompt.getByRole('button', { name: 'Move' })
  const drop = () => card.dragTo(won.locator('[data-items]'), { steps: 12 })
  await card.dragTo(page.getByRole('region', { name: 'Lost', exact: true }).locator('[data-items]'), { steps: 12 })
  await expect(card).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(writes).toBe(0)
  await drop()
  await expect(input).toHaveCount(1)
  await expect(confirm).toBeDisabled()
  await prompt.getByRole('button', { name: 'Cancel' }).click()
  await expect(card).toBeVisible()
  await drop()
  await input.fill('Denied')
  await confirm.click()
  const rejection = 'Invalid field value. Contact your administrator.'
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(prompt.getByRole('alert').filter({ hasText: rejection })).toHaveCount(1)
  await expect(page.getByRole('tooltip')).toHaveText(rejection)
  await expect(input).toHaveValue('Denied')
  await expect(page.locator('[aria-label=New] [data-items]')).toContainText('Acme')
  expect(writes).toBe(0)
  await input.fill('Final')
  await expect(page.locator('[aria-label=New] [data-items]')).toContainText('Acme')
  await confirm.click()
  await expect(prompt).toHaveCount(0)
  await expect(won.getByRole('button', { name: 'Acme' })).toBeVisible()
  expect(writes).toBe(1)
})

for (const pipeline of [false, true]) test(`an automatic board places a drop by its decimal sort before the server replies (${pipeline ? 'transition preview' : 'ordinary'})`, async ({ page }) => {
  const sort = [{ field: 'fee', desc: true }]
  const boardTotal = { field: 'fee', op: 'sum' }
  const values = { 'recordViews.Deal': { tabs: { board: { groupBy: 'phase', sort, boardTotal } } } }
  const workspace = { workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false }
  const fee = { type: 'decimal', multiple: false, create: true, update: true,
    attributes: [{ key: 'fee', role: 'value', kind: 'decimal', sortable: true, operators: ['eq', 'isNull'] }] }
  const card = (id: string, name: string, phase: string, fee: string | null) => ({ id, version: 1, values: { name, phase, fee } })
  const moving = card(id, 'Middle', 'new', '90.1')
  const destination = [card('98f585b1-f172-4d4a-8678-5aae34108f96', 'Top', 'won', '100'),
    card('c234d60e-0b96-48de-8892-52968fd918fa', 'Low', 'won', '90'),
    card('55c35832-646d-445e-a43c-4c08a320bfed', 'Empty', 'won', null)]
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  let writing = false
  let refreshed = false
  await page.route('**/api/web/workspace', route => route.fulfill({ json: workspace }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, fee, phase: { ...fields.phase, update: !pipeline } }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const body = route.request().postDataJSON()
    expect(body.query.sort).toEqual(sort)
    expect(body.query.fields).toContain('fee')
    const columns = body.columns.map(({ value }: { value: string | null }) => {
      const items = value === 'won' ? destination : value === 'new' && moving.version === 1 ? [moving] : []
      return { items, total: items.length }
    })
    if (moving.version === 2) refreshed = true
    return route.fulfill({ json: { scope, columns } })
  })
  const path = '**/api/web/records/Deal/' + id
  const expected = pipeline ? ['Middle', 'Top', 'Low', 'Empty'] : ['Top', 'Middle', 'Low', 'Empty']
  const prepared = { ...moving.values, phase: 'won', fee: pipeline ? '120' : moving.values.fee }
  const sum = pipeline ? '310' : '280.1'
  await page.route('**/api/web/presentation/analytics', route => {
    expect(route.request().postDataJSON().measures).toEqual([boardTotal])
    return route.fulfill({ json: { scope, groups: [
      { keys: ['new'], values: [moving.version === 1 ? '90.1' : '0'], drilldown: {} },
      { keys: ['won'], values: [moving.version === 1 ? '190' : sum], drilldown: {} },
    ] } })
  })
  if (pipeline) {
    await page.route(path + '/pipeline', route => route.fulfill({ json: {
      modelRevision: candidate, version: 1, field: 'phase', stage: 'new', kind: 'start',
      transitions: [{ from: 'new', to: 'won', kind: 'complete' }], history: [],
    } }))
    await page.route(path + '/transition-preview', route => route.fulfill({ json: { ...moving, values: prepared } }))
  }
  await page.route(pipeline ? path + '/transition' : '**/api/web/presentation/kanban/move', async route => {
    expect(route.request().postDataJSON()).toEqual(pipeline ? { modelRevision: candidate, version: 1, to: 'won', values: {} } :
      { object: 'Deal', id, version: 1, groupBy: 'phase', value: 'won' })
    writing = true
    await wait
    moving.values = prepared
    moving.version++
    destination.splice(pipeline ? 0 : 1, 0, moving)
    return route.fulfill({ json: moving })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const won = page.getByRole('region', { name: 'Won', exact: true })
  const sourceTotal = page.getByRole('region', { name: 'New', exact: true }).locator('header')
  const targetTotal = won.locator('header')
  await expect(sourceTotal).toContainText('90.1')
  await expect(targetTotal).toContainText('190')
  await page.getByRole('button', { name: 'Middle' }).dragTo(won.getByRole('button', { name: 'Top' }),
    { steps: 12, targetPosition: { x: 8, y: 1 } })
  await expect.poll(() => writing).toBe(true)
  const cards = won.getByRole('article')
  await expect(cards).toContainText(expected)
  await expect(sourceTotal.getByText('0', { exact: true })).toHaveCount(2)
  await expect(targetTotal).toContainText(sum)
  expect(refreshed).toBe(false)
  release()
  await expect.poll(() => refreshed).toBe(true)
  await expect(cards).toContainText(expected)
  await expect(targetTotal).toContainText(sum)
})

for (const stalled of ['write', 'acknowledgement', 'refresh', 'offline']) test(
  `a stalled Kanban move reconciles the lane without replaying the write (${stalled})`, async ({ page }) => {
  await page.clock.install()
  const values = { 'recordViews.Deal': { tabs: { board: { groupBy: 'phase' } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, phase: { ...fields.phase, update: true } }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  const card = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  let writes = 0
  let reads = 0
  let stallRefresh = stalled === 'refresh'
  const aborted: string[] = []
  page.on('requestfailed', request => {
    if (request.url().endsWith('/kanban/move')) aborted.push(request.failure()!.errorText)
  })
  await page.route('**/api/web/presentation/kanban', route => {
    reads++
    if (card.version === 2 && stallRefresh) return
    if (stalled === 'offline' && writes === 1) return route.abort('internetdisconnected')
    const columns = route.request().postDataJSON().columns.map(({ value }: { value: string }) =>
      value === card.values.phase ? { items: [card], total: 1 } : { items: [], total: 0 })
    return route.fulfill({ json: { scope, columns } })
  })
  await page.route('**/api/web/presentation/kanban/move', route => {
    writes++
    if (writes === 1 && (stalled === 'write' || stalled === 'offline')) return
    card.version++
    card.values.phase = 'won'
    if (writes === 1 && stalled === 'acknowledgement') return
    return route.fulfill({ json: card })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Kanban', exact: true }).click()
  const source = page.getByRole('region', { name: 'New', exact: true })
  const target = page.getByRole('region', { name: 'Won', exact: true })
  const move = () => source.getByRole('button', { name: 'Acme' }).dragTo(target, { steps: 12 })
  await move()
  await expect.poll(() => writes).toBe(1)
  await expect(target).toContainText('Acme')
  if (stalled === 'refresh') {
    // A confirmed write followed by a stalled snapshot needs only a read retry.
    await expect.poll(() => reads).toBeGreaterThan(1)
    await page.clock.fastForward(10001)
    const failure = page.locator('[data-view-error="failed"]')
    await expect(failure).toBeVisible()
    stallRefresh = false
    await failure.getByRole('button', { name: 'Refresh' }).click()
    await expect(target).toContainText('Acme')
    expect(writes).toBe(1)
    return
  }
  const initial = reads
  await page.clock.fastForward(10001)
  await expect.poll(() => aborted).toEqual(['net::ERR_ABORTED'])
  await expect(page.getByRole('alert').filter({ hasText: 'Save outcome unknown' })).toBeVisible()
  await expect.poll(() => reads).toBeGreaterThan(initial)
  expect(writes).toBe(1)
  if (stalled === 'acknowledgement') {
    await expect(target.getByRole('button', { name: 'Acme' })).toBeEnabled()
    await expect(source).not.toContainText('Acme')
    return
  }
  if (stalled === 'offline') await expect(page.getByRole('alert').filter({ hasText: 'Refresh' })).toBeVisible()
  await expect(source).toContainText('Acme')
  await expect(target).not.toContainText('Acme')
  if (stalled === 'offline') return
  await move()
  await expect.poll(() => writes).toBe(2)
  await expect(target).toContainText('Acme')
})

test('a manual board rolls back a rejected reorder and collects required transition fields before saving', async ({ page }) => {
  await readOnlyPipeline(page)
  const first = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  const second = { id: '98f585b1-f172-4d4a-8678-5aae34108f96', version: 1, values: { name: 'Other', phase: 'new' } }
  let rows = [first, second]
  let version = 1
  let attempts = 0
  let previewed = false
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, city: { ...fields.name, settings: { label: 'City' },
      attributes: [{ key: 'city', role: 'value', kind: 'text', sortable: true }] },
    reason: { ...fields.name, settings: { label: 'Reason' },
      attributes: [{ key: 'reason', role: 'value', kind: 'text', sortable: true }] } }, titleField: 'name', revision: candidate, maxHops: 2, pipelines: stages,
  } }))
  let reject!: () => void
  const wait = new Promise<void>(resolve => { reject = resolve })
  const state = { canManage: true, workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 2, values: {} } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const body = route.request().postDataJSON()
    expect(body.values['recordViews.Deal'].tabs['pipeline:'].boardOrder).toBe('manual')
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/' + id + '?**', route => route.fulfill({ json: first }))
  await page.route('**/api/web/records/Deal/' + id + '/pipeline', route => route.fulfill({ json: {
    modelRevision: candidate, version: 1, field: 'phase', stage: 'new', kind: 'start',
    history: [], transitions: [{ from: 'new', to: 'won', kind: 'complete', required: ['name', 'reason', 'city'] }],
  } }))
  await page.route('**/api/web/records/Deal/' + id + '/transition-preview', route => {
    if (!route.request().postDataJSON().values.reason) return route.fulfill({ status: 400, json: {
      error: 'INVALID_RECORD', issues: ['reason', 'city'].map(field => ({ object: 'Deal', id, field, code: 'required' })),
    } })
    if (route.request().postDataJSON().values.reason === 'Rejected') return route.fulfill({ status: 400, json: {
      error: 'INVALID_RECORD', issues: ['reason', 'city'].map(field => ({ object: 'Deal', id, field, code: 'unique' })),
    } })
    expect(route.request().postDataJSON()).toEqual({ modelRevision: candidate, version: 1, to: 'won', values: { reason: 'Final', city: 'Rome' } })
    previewed = true
    return route.fulfill({ json: { id, version: 2, values: { name: 'Acme', phase: 'won', reason: 'Final', city: 'Rome' } } })
  })
  await page.route('**/api/web/presentation/kanban', route => {
    const body = route.request().postDataJSON()
    if (body.manual) expect(body.query.sort).toBeUndefined()
    const columns = body.columns.map(({ value }: { value: string | null }) => {
      const items = rows.filter(row => row.values.phase === value)
      return { items, total: items.length }
    })
    return route.fulfill({ json: { scope, columns, ...body.manual && { boardVersion: version } } })
  })
  await page.route('**/api/web/presentation/kanban/move', async route => {
    const body = route.request().postDataJSON()
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    if (body.id === second.id) {
      expect(body.position).toEqual({ boardVersion: 1, before: id })
      if (++attempts === 1) {
        await wait
        return route.fulfill({ status: 403, json: { error: 'FORBIDDEN' } })
      }
      rows = [second, first]
      version++
      return route.fulfill({ json: second })
    }
    expect(previewed).toBe(true)
    expect(body).toEqual({ object: 'Deal', groupBy: 'phase', id, version: 1, value: 'won',
      position: { boardVersion: 2, modelRevision: candidate, values: { reason: 'Final', city: 'Rome' } } })
    Object.assign(first.values, { phase: 'won', reason: 'Final', city: 'Rome' })
    first.version++
    version++
    return route.fulfill({ json: first })
  })
  await page.goto('/crm/Deal')
  const board = page.getByRole('tab', { name: 'Kanban', exact: true })
  await board.click()
  await expect(board).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  await expect(settings.getByRole('combobox', { name: 'Group by' })).toHaveCount(0)
  await settings.getByRole('combobox', { name: 'Card order' }).click()
  await page.getByRole('option', { name: /Manual/ }).click()
  await settings.getByRole('button', { name: 'Close', exact: true }).last().click()
  await expect.poll(() => state.personal.revision).toBe(3)
  const lane = page.getByRole('region', { name: 'New', exact: true })
  const firstCard = lane.getByRole('article').first()
  const acme = lane.getByRole('button', { name: 'Acme' })
  const reorder = () => lane.getByRole('button', { name: 'Other' }).dragTo(acme, { steps: 12, targetPosition: { x: 8, y: 1 } })
  await reorder()
  await expect.poll(() => attempts).toBe(1)
  await expect(firstCard).toContainText('Other')
  reject()
  await expect(firstCard).toContainText('Acme')
  await reorder()
  await expect.poll(() => version).toBe(2)
  await expect(firstCard).toContainText('Other')
  const won = page.getByRole('region', { name: 'Won', exact: true })
  await acme.dragTo(won.locator('[data-items]'), { steps: 12 })
  const prompt = page.getByRole('dialog', { name: 'Won' })
  await expect(prompt.locator('[data-field-usage=admin] input')).toHaveCount(2)
  const input = prompt.getByRole('textbox', { name: /Reason/ })
  const city = prompt.getByRole('textbox', { name: /City/ })
  await expect(input).toHaveValue('')
  await input.fill('Rejected')
  await city.fill('Paris')
  await prompt.getByRole('button', { name: 'Move' }).click()
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(city).toHaveAttribute('aria-invalid', 'true')
  await input.fill('Final')
  await expect(input).not.toHaveAttribute('aria-invalid', 'true')
  await expect(city).toHaveValue('Paris')
  await expect(city).toHaveAttribute('aria-invalid', 'true')
  await city.fill('Rome')
  await expect(city).not.toHaveAttribute('aria-invalid', 'true')
  await prompt.getByRole('button', { name: 'Move' }).click()
  await expect(won.getByRole('button', { name: 'Acme' })).toBeVisible()
  await expect.poll(() => version).toBe(3)
})

test('colors live table rows and pinned cells from an explicitly projected off-screen enum', async ({ page }) => {
  // An unpinned column takes the spare width. A single pinned field would
  // fill the viewport and temporarily release its pin to keep it scrollable.
  const preset = { id, scope: 'personal', name: 'Short deals', version: 1, editable: true,
    columns: [{ field: 'name', pinned: 'left', width: 140 }, { field: 'city' }] }
  const city = { ...fields.name, settings: { label: 'City' },
    attributes: [{ key: 'city', role: 'value', kind: 'text', sortable: true }] }
  const phase = { ...fields.phase, settings: { ...fields.phase.settings,
    options: [{ ...choices[0], color: '#CC0000' }, ...choices.slice(1)] } }
  const selections: string[][] = []
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(data => {
      const { query } = JSON.parse(String(data))
      selections.push(query.fields)
      const row = { id, version: 1, values: { name: 'Acme', city: 'Rome', ...query.fields.includes('phase') && { phase: 'new' } } }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, phase, city }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  await page.route('**/api/web/records/Deal/views', route => route.fulfill({ json: {
    items: [preset], preferences: { version: 1, defaultId: id, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.goto('/crm/Deal')
  const cell = page.getByRole('cell').filter({ has: page.getByRole('link', { name: 'Acme' }) })
  const row = page.getByRole('row', { name: 'Acme' })
  await expect(cell).toHaveCSS('position', 'sticky')
  await expect(row.getByRole('cell', { name: 'Rome' })).toHaveCSS('position', 'static')
  const original = await cell.evaluate(node => getComputedStyle(node).backgroundColor)
  expect(selections.at(-1)).toEqual(['name', 'city'])
  await expect(page.getByRole('tab', { name: 'Short deals', selected: true })).toBeVisible()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Table colors' }).click()
  const editor = page.getByRole('dialog', { name: 'Table colors' })
  await editor.getByRole('combobox', { name: 'Row color' }).click()
  await page.getByRole('option', { name: 'By option color' }).click()
  await page.keyboard.press('Escape')
  await expect(editor).toBeVisible()
  await editor.getByRole('button', { name: 'Apply' }).click()
  await page.mouse.move(0, 0)
  await expect(cell).not.toHaveCSS('background-color', original)
  await expect(row).toHaveAttribute('style', /#CC0000/i)
  await expect.poll(() => cell.evaluate(node => getComputedStyle(node).backgroundColor ===
    getComputedStyle(node.closest('tr')!).backgroundColor)).toBe(true)
  expect(selections.at(-1)).toEqual(['name', 'city', 'phase'])
  await expect(page.getByRole('columnheader', { name: /Name/ })).toHaveCount(1)
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
})

type Route = { from: string; to: string; hooks?: string[] }
async function openColorBoard(page: Page, initial: 'imported' | 'published', reopen?: Route, edited?: Route) {
  const row = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  let modelRevision = initial === 'published' ? revision : candidate
  const colors = ['#FBEAAC', '#19355A', '#C17C52']
  const phase = { ...fields.phase, settings: { ...fields.phase.settings,
    optionSource: { kind: 'catalog', catalogId: savedId },
    options: choices.map((choice, index) => ({ ...choice, color: colors[index] })) } }
  const catalog = {
    key: 'stages', name: 'Этапы', names: { ru: 'Этапы', en: 'Stages' },
    options: [
      { ...phase.settings.options[0], id, label: 'Новый', labels: { ru: 'Новый', en: 'New' }, order: 1, icon: 'star' },
      ...phase.settings.options.slice(1),
      { key: 'archive', label: 'Archive', active: false, description: 'Retired stage' },
    ],
  }
  await page.route('**/api/web/admin/workflows?limit=200', route => route.fulfill({ json: { items: [
    { key: 'prepare', object: 'Deal', label: 'Draft', revision: 1, published: 1, pipeline: true, publishedObject: 'Deal', publishedLabel: 'Prepare', beforeSave: true },
    { key: 'onExit', object: 'Deal', label: 'Draft', revision: 2, published: 1, pipeline: true, publishedObject: 'Deal', publishedLabel: 'Moved' },
  ] } }))
  const primary = { ...stages[0], key: 'main', label: initial === 'published' ? 'Sales' : '' }
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, phase }, titleField: 'name', revision: modelRevision, maxHops: 2, pipelines: [primary],
    kanban: { entryRequired: true, exitRequired: false, entryConditions: true, exitConditions: false, manage: true, exitAutomations: true },
  } }))
  const preset = { id, scope: 'shared', name: 'Current deals', version: 1, editable: false,
    filter: { field: 'name', op: 'eq', value: 'Acme' } }
  const imported = { groupBy: 'phase', colorColumns: false }
  const sharedTabs = { board: imported, 'pipeline:main': {
    groupBy: 'phase', boardPipeline: 'main', colorColumns: false,
    boardColors: { mode: 'rules', rules: [{ view: id, tone: { palette: 'blue', shade: '700' } }] },
  } }
  const state = { canManage: true, workspace: { revision: initial === 'published' ? 2 : 1, formatVersion: 1,
    values: { 'recordViews.Deal': { tabs: initial === 'published' ? sharedTabs : { board: imported } } } },
    personal: { revision: initial === 'published' ? 5 : 2, values: {} } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ workspaceRevision: state.workspace.revision, revision: state.personal.revision })
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/admin/workspace', route => {
    const body = route.request().postDataJSON()
    expect(body).toEqual({ revision: 1, formatVersion: 1, values: { 'recordViews.Deal': { tabs: sharedTabs } } })
    state.workspace = { ...body, revision: 2 }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: modelRevision, items: [object] } }))
  await page.route('**/api/web/records/Deal/views', route => route.fulfill({ json: {
    items: [preset], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.route('**/api/web/presentation/kanban', route => route.fulfill({ json: {
    scope: { ...scope, revision: modelRevision }, columns: route.request().postDataJSON().columns.map(({ value }: { value: string }) =>
      value === row.values.phase ? { items: [row], total: 1 } : { items: [], total: 0 }),
  } }))
  const graph = { field: 'phase', wip: 8,
    stages: [{ key: 'new', kind: 'start', exitAutomations: [{ key: 'onExit', phase: 'after' }], exit: [{ field: 'name', op: 'eq', value: 'Legacy exit' }] }, { key: 'won', kind: 'success' }, { key: 'lost', kind: 'failure' }],
    transitions: [{ from: 'new', to: 'won' }, { from: 'new', to: 'lost' }, ...reopen ? [reopen] : []] }
  const source = { settings: { label: 'Deals', pipeline: graph }, fields: {
    name: { type: 'short_text', settings: { label: 'Name' } },
    phase: { type: 'enum', settings: { optionSource: phase.settings.optionSource } },
  } }
  const item = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    properties: [{ path: '/settings/pipeline', editable: true }] }
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    version: 1, format: 'mpcrm.configuration', objects: { Deal: source }, records: [],
  } }))
  let published = false
  let reviewed: string | null = null
  await page.route('**/api/web/admin/metadata**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      revision: modelRevision, relationTargets: [], fieldTypes: [], objects: [item],
      optionCatalogs: { [savedId]: { ...catalog, pipelineBound: true, readOnly: false } },
    } })
    if (req.url().endsWith('/catalogs')) {
      expect(req.method()).toBe('PUT')
      expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      expect(modelRevision).toBe(revision)
      expect(req.postDataJSON()).toEqual({ revision, id: savedId, ...catalog,
        options: [{ ...catalog.options[0], color: 'lime' }, ...catalog.options.slice(1)] })
      catalog.options = req.postDataJSON().options
      phase.settings.options[0].color = req.postDataJSON().options[0].color
      modelRevision = 'c'.repeat(64)
      return route.fulfill({ json: { revision: modelRevision } })
    }
    if (req.url().endsWith('/preview')) {
      reviewed = req.postData()
      if (reopen) {
        expect(req.postDataJSON()).toEqual({ revision: modelRevision, objects: { Deal: { ...source, settings: { ...source.settings,
          pipeline: { ...graph, transitions: [...graph.transitions.slice(0, 2), edited ?? { ...reopen, ...modelRevision === revision && { disabled: true } }] } } } } })
        return route.fulfill({ json: { revision: modelRevision, candidate: modelRevision === revision ? candidate : revision, objects: [item] } })
      }
      if (req.postDataJSON().catalogOptions) {
        const added = req.postDataJSON().catalogOptions[savedId].find((item: { key: string }) => item.key === 'review')
        if (added) {
          expect(req.postDataJSON()).toEqual({ revision, objects: { Deal: { ...source, settings: { ...source.settings,
            pipeline: { ...graph, stages: [graph.stages[0], { key: 'review', kind: 'normal' }, ...graph.stages.slice(1)],
              transitions: [...graph.transitions, { from: 'new', to: 'review' }] } } } },
            catalogOptions: { [savedId]: [...catalog.options, { key: 'review', label: 'Review' }] } })
          return route.fulfill({ json: { revision, candidate, objects: [item] } })
        }
        expect(req.postDataJSON()).toEqual({ revision, objects: { Deal: { ...source, settings: { ...source.settings,
          pipeline: { ...graph, stages: [{ ...graph.stages[0], wip: 2, required: ['name'] }, ...graph.stages.slice(1)] } } } },
          catalogOptions: { [savedId]: [{ ...catalog.options[0], color: 'lime' }, ...catalog.options.slice(1)] } })
        return route.fulfill({ json: { revision, candidate, objects: [item] } })
      }
      expect(req.postDataJSON()).toEqual({ revision: candidate, objects: { Deal: { ...source, settings: { ...source.settings,
        pipeline: req.postDataJSON().objects.Deal.settings.pipeline.wip === 11 ? { ...graph, wip: 11 } :
          { ...graph, stages: [{ ...graph.stages[0], wip: 4 }, ...graph.stages.slice(1)] } } } } })
      return route.fulfill({ json: { revision: candidate, candidate: revision, objects: [item] } })
    }
    expect(req.postData()).toBe(reviewed)
    published = true
    if (reopen) {
      graph.transitions = req.postDataJSON().objects.Deal.settings.pipeline.transitions
      modelRevision = modelRevision === revision ? candidate : revision
      return route.fulfill({ json: { revision: modelRevision } })
    }
    if (req.postDataJSON().catalogOptions) {
      catalog.options = req.postDataJSON().catalogOptions[savedId]
      graph.stages = req.postDataJSON().objects.Deal.settings.pipeline.stages
      graph.transitions = req.postDataJSON().objects.Deal.settings.pipeline.transitions
      primary.stages = graph.stages.map(stage => stage.key)
      if (primary.stages.includes('review')) phase.settings.options.push({ key: 'review', label: 'Review', color: '' })
      phase.settings.options[0].color = req.postDataJSON().catalogOptions[savedId][0].color
      modelRevision = candidate
      return route.fulfill({ json: { revision: candidate } })
    }
    graph.wip = req.postDataJSON().objects.Deal.settings.pipeline.wip
    modelRevision = revision
    return route.fulfill({ json: { revision } })
  })
  await page.goto('/crm/Deal')
  const board = page.getByRole('tab', { name: primary.label || 'Main pipeline', exact: true })
  await board.click()
  const lane = (name: string) => page.getByRole('region', { name, exact: true })
  const first = lane('New')
  const marker = (name: string) => lane(name).locator('h2 [data-lane-color]')
  await expect(first.locator('h2 button [data-lane-color]')).toBeVisible()
  return { state, primary, board, lane, first, marker, isPublished: () => published }
}

test('pipeline directions restore the full reopening route and keep the last arrival path', async ({ page }) => {
  const reopen = { from: 'won', to: 'new', required: ['name'], roles: [savedId], hooks: ['restart'],
    effects: [{ field: 'name', kind: 'set', value: 'Reopened' }] }
  const { lane, board, state } = await openColorBoard(page, 'published', reopen)
  const menu = async (name: string) => {
    await lane(name).getByRole('button', { name: 'Column settings · ' + name }).click()
    await page.getByRole('menuitem', { name: 'Allowed transitions' }).hover()
  }
  const item = (name: string) => page.getByRole('menuitemcheckbox', { name, exact: true })
  for (const enabled of [true, false]) {
    await menu('Won')
    await expect(item('New')).toHaveAttribute('aria-checked', String(enabled))
    await expect(item('Lost')).toHaveCount(0)
    await expect(item('Won')).toHaveCount(0)
    await item('New').click()
    await page.getByRole('button', { name: 'Preview', exact: true }).click()
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.reload()
    await board.click()
  }
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  await expect(page.getByRole('button', { name: 'Won → New', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'New → Lost', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add transition' })).toBeEnabled()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await menu('New')
  await item('Lost').click()
  await expect(page.getByText('Every stage must be reachable from the start without reopening a card.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toBeDisabled()
  expect(state.personal.revision).toBe(5)
})

test('the full pipeline editor publishes route conditions and phases over an existing hook', async ({ page }) => {
  const original = { from: 'won', to: 'new', required: ['name'], roles: [savedId],
    effects: [{ field: 'name', kind: 'set', value: 'Reopened' }] }
  const authored = { ...original, conditions: [{ field: 'name', op: 'eq', value: 'Reopened' }],
    automations: [{ key: 'prepare', phase: 'before' }, { key: 'onExit', phase: 'after' }] }
  await page.route('**/api/web/records/Role/query', route => route.fulfill({ json: { items: [
    { id: savedId, version: 1, values: { name: 'Sales team' } },
  ] } }))
  const { board } = await openColorBoard(page, 'published', { ...original, hooks: ['onExit'] }, authored)
  const editor = page.getByRole('dialog', { name: 'Edit transition' })
  const open = async () => {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
    await page.getByRole('button', { name: 'Won → New', exact: true }).click()
    await expect(editor.getByText('Sales team', { exact: true })).toBeVisible()
    await expect(editor.getByText('Moved · onExit', { exact: true })).toBeVisible()
    await expect(editor.getByRole('heading', { name: 'Transition conditions' })).toBeVisible()
  }
  await open()
  await editor.getByRole('button', { name: 'Before saving' }).click()
  await expect(page.getByRole('option', { name: /Moved/ })).toHaveCount(0)
  await page.getByRole('option', { name: /Prepare/ }).click()
  await page.keyboard.press('Escape')
  await editor.getByRole('button', { name: 'Add condition' }).click()
  const filter = page.getByRole('dialog', { name: 'Filter', exact: true })
  await filter.getByRole('combobox', { name: 'Value', exact: true }).fill('Reopened')
  await filter.getByRole('button', { name: 'Apply', exact: true }).click()
  await editor.getByRole('button', { name: 'Apply' }).click()
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await board.click()
  await open()
  await expect(editor.getByText('Prepare · prepare', { exact: true })).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Edit condition' })).toBeVisible()
})

test('a reviewed board limit follows its source across reopening and reload without writing the view', async ({ page }) => {
  const { state, board, isPublished } = await openColorBoard(page, 'imported')
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  const open = async () => {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toHaveCount(1)
  }
  await open()
  const color = dialog.getByRole('combobox', { name: 'Card color' })
  const field = dialog.getByRole('combobox', { name: 'Field', exact: true })
  const total = dialog.getByRole('textbox', { name: 'Board limit' })
  await expect(total).toHaveValue('8')
  await expect(field).toBeDisabled()
  await expect(color).toBeVisible()
  // Loading the limits recenters the dialog. Compare both controls in the same layout.
  const tops = await color.or(field).evaluateAll(controls => controls.map(control => control.getBoundingClientRect().top))
  expect(tops).toHaveLength(2)
  expect(tops[0]).toBe(tops[1])
  await total.fill('11')
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()
  const publish = dialog.getByRole('button', { name: 'Publish', exact: true })
  await expect(publish).toBeVisible()
  expect(isPublished()).toBe(false)
  await publish.click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(isPublished).toBe(true)
  await open()
  await expect(total).toHaveValue('11')
  await page.reload()
  await board.click()
  await open()
  await expect(total).toHaveValue('11')
  expect(state.personal.revision).toBe(2)
  expect(state.workspace.revision).toBe(1)
})

test('a failed pipeline limit preview leaves autosaved display options and the metadata revision independent', async ({ page }) => {
  const { state, board, isPublished } = await openColorBoard(page, 'published')
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  const settings = async () => {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
  }
  let preview = false
  await page.route('**/api/web/admin/metadata/preview', route => {
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(revision)
    expect(body.objects.Deal.settings.pipeline).not.toHaveProperty('wip')
    preview = true
    return route.fulfill({ status: 409, json: { code: 'CONFLICT' } })
  })
  await settings()
  const total = dialog.getByRole('textbox', { name: 'Board limit' })
  await expect(total).toHaveValue('8')
  await expect(dialog.getByRole('textbox', { name: 'Limit per assignee' })).toBeDisabled()
  await dialog.getByRole('checkbox', { name: 'Won' }).click()
  await expect.poll(() => state.personal.revision).toBe(6)
  await total.fill('1000000001')
  const check = dialog.getByRole('button', { name: 'Preview', exact: true })
  await expect(check).toBeDisabled()
  await total.fill('')
  await check.click()
  await expect(dialog.getByRole('button', { name: 'Refresh' })).toBeVisible()
  expect(preview).toBe(true)
  expect(isPublished()).toBe(false)
  await page.reload()
  await board.click()
  await settings()
  await expect(total).toHaveValue('8')
  await expect(dialog.getByRole('checkbox', { name: 'Won' })).not.toBeChecked()
})

for (const mode of ['light', 'dark']) test('Kanban header actions share the lane background and size in ' + mode, async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: { mode } }, canManage: true,
  } }))
  const { first } = await openColorBoard(page, 'published')
  const header = first.locator('header')
  const add = header.getByRole('button', { name: 'New record · New' })
  const more = header.getByRole('button', { name: 'Column settings · New' })
  for (const button of [add, more]) {
    await expect(button).toHaveCSS('width', '28px')
    await expect(button).toHaveCSS('height', '28px')
    await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(button.locator('svg')).toHaveCSS('width', '16px')
    await button.hover()
    await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  }
  expect((await add.boundingBox())!.y).toBe((await more.boundingBox())!.y)
  await expect(more.locator('svg')).toHaveCSS('color', await add.locator('svg').evaluate(node => getComputedStyle(node).color))
  await more.click()
  await expect(page.getByRole('menuitem', { name: 'Configure stage' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
})

test('the pipeline column menu opens its stage directly and publishes its catalog color with the selected stage', async ({ page }) => {
  const { first, marker } = await openColorBoard(page, 'published')
  const open = async () => {
    await first.getByRole('button', { name: 'Column settings · New' }).click()
    await expect(page.getByRole('menuitem', { name: /Move left|Move right/ })).toHaveCount(0)
    const command = page.getByRole('menuitem', { name: 'Configure stage' })
    await expect(command.locator('svg')).toHaveCount(1)
    await command.click()
    await expect(page.getByRole('textbox', { name: 'Stage name' })).toHaveValue('New')
    await expect(page.getByText('Entry conditions')).toBeVisible()
    await expect(page.getByText('Required on exit')).toHaveCount(0)
    await expect(page.getByText('Exit conditions')).toHaveCount(0)
    await expect(page.getByText('Legacy exit')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /On entry/ })).toHaveCount(0)
    await expect(page.getByText('Moved · onExit', { exact: true })).toBeVisible()
  }
  await open()
  await page.getByRole('combobox', { name: 'Required on entry' }).click()
  await page.getByRole('option', { name: 'Name', exact: true }).click()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Choose color' }).click()
  const lime = page.getByRole('group', { name: 'Colors' }).getByRole('button', { name: 'lime', exact: true })
  await lime.click()
  await page.getByRole('textbox', { name: 'Work in progress limit' }).fill('2')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(marker('New')).toHaveAttribute('style', /--color-lime-500/)
  await page.reload()
  await expect(first.locator('[data-heading-fill]')).toHaveAttribute('style', /--color-lime-500/)
  await open()
  await expect(page.getByRole('dialog', { name: 'Edit stage' }).getByText('Name', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Choose color' }).click()
  await expect(lime).toHaveAttribute('aria-pressed', 'true')
})

test('insert a pipeline column on the selected side and require a route before publication', async ({ page }) => {
  const { lane } = await openColorBoard(page, 'published')
  await page.route('**/api/web/records/Role/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows?limit=200', route => route.fulfill({ json: { items: [] } }))
  await lane('New').getByRole('button', { name: 'Column settings · New' }).click()
  await page.getByRole('menuitem', { name: 'Add column to the right' }).click()
  await expect(page.getByRole('combobox', { name: 'Position' })).toHaveText('2')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await lane('Won').getByRole('button', { name: 'Column settings · Won' }).click()
  await page.getByRole('menuitem', { name: 'Add column to the left' }).click()
  await expect(page.getByRole('combobox', { name: 'Position' })).toHaveText('2')
  await page.getByRole('textbox', { name: 'Stage name' }).fill('Review')
  await page.getByRole('textbox', { name: 'Stage key' }).fill('review')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  const preview = page.getByRole('button', { name: 'Preview', exact: true })
  await expect(preview).toBeDisabled()
  await page.getByRole('button', { name: 'Add transition' }).click()
  await expect(page.getByRole('combobox', { name: 'From', exact: true })).toHaveText('New')
  await expect(page.getByRole('combobox', { name: 'To', exact: true })).toHaveText('Review')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await preview.click()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  const lanes = page.locator('[data-column]')
  await expect(lanes.nth(1)).toHaveAttribute('aria-label', 'Review')
  await page.reload()
  await expect(lanes.nth(1)).toHaveAttribute('aria-label', 'Review')
  await expect(lanes.nth(2)).toHaveAttribute('aria-label', 'Won')
})

test('colors the permanent pipeline board, keeps its scope fixed and previews a column WIP change before publishing', async ({ page }) => {
  const { state, primary, board, lane, first, marker, isPublished } = await openColorBoard(page, 'imported')
  const status = first.getByRole('article').locator('.tag-frame')
  // CSS color-mix may serialize as OKLab. Compare rendered sRGB colors and opacity.
  const renderedColors = (part: Locator) => part.evaluate(element => {
    const ctx = document.createElement('canvas').getContext('2d')!
    const { color, backgroundColor } = getComputedStyle(element)
    return [backgroundColor, color].map(value => {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = value
      ctx.fillRect(0, 0, 1, 1)
      return [...ctx.getImageData(0, 0, 1, 1).data]
    })
  })
  const original = [[251, 234, 172, 255], [0, 0, 0, 255]]
  await expect(status).toHaveCount(0)
  expect((await renderedColors(marker('New')))[0]).toEqual(original[0])
  expect((await renderedColors(marker('Won')))[0]).toEqual([25, 53, 90, 255])
  expect((await renderedColors(first))[0]).toEqual((await renderedColors(lane('Won')))[0])
  const menu = page.getByRole('button', { name: 'View options' })
  async function editColors() {
    await expect(board).toHaveAttribute('aria-selected', 'true')
    await menu.click()
    await expect(page.getByRole('menuitem', { name: /Kanban colors|Board WIP limits/ })).toHaveCount(0)
    await page.getByRole('menuitem', { name: 'Configure' }).click()
  }
  await editColors()
  const editor = page.getByRole('dialog', { name: 'Configure' })
  await expect(editor.getByRole('switch', { name: 'Color column headers' })).toHaveCount(0)
  await editor.getByRole('combobox', { name: 'Card color' }).click()
  await page.getByRole('option', { name: 'By rules' }).click()
  await editor.getByRole('button', { name: 'Add color rule' }).click()
  await editor.getByRole('button', { name: 'Current deals · blue-700' }).click()
  await expect.poll(() => state.personal.revision).toBe(4)
  await editor.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(first.getByRole('article')).toHaveAttribute('style', /--color-blue-700/)
  await expect(first.locator('[data-heading-fill]')).toHaveCSS('background-color', 'rgb(251, 234, 172)')
  await expect(marker('New')).toHaveCSS('background-color', 'rgb(251, 234, 172)')
  await expect(status).toHaveCount(0)
  await menu.click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Shared' })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: /Set for everyone|Delete view|Reset|Hide view/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect.poll(() => state.personal.revision).toBe(4)
  await page.reload()
  await board.click()
  await expect(first.getByRole('article')).toHaveAttribute('style', /--color-blue-700/)
  await first.getByRole('button', { name: 'Column settings · New' }).click()
  await expect(page.getByRole('menuitem', { name: /Hide column|^Configure$|Column WIP limits/ })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Configure stage', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Allowed transitions', exact: true })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Column settings' }).click()
  await expect(page.getByRole('heading', { name: 'Column WIP limits' })).toBeVisible()
  await page.getByRole('textbox', { name: 'Work in progress limit' }).fill('4')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('textbox', { name: 'Work in progress limit' })).toHaveValue('4')
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const publish = page.getByRole('button', { name: 'Publish', exact: true })
  await expect(publish).toBeVisible()
  expect(isPublished()).toBe(false)
  await publish.click()
  await expect.poll(isPublished).toBe(true)
  primary.label = 'Sales'
  await page.reload()
  await expect(page.getByRole('tab', { name: 'Sales', exact: true, selected: true })).toBeVisible()
  await expect(first.getByRole('article')).toHaveAttribute('style', /--color-blue-700/)
  expect(state.personal.revision).toBe(4)
  expect(state.workspace.revision).toBe(1)
})

test('keeps column order personal and updates the catalog color on a published board', async ({ page }) => {
  const { state, lane, first, marker } = await openColorBoard(page, 'published')
  await expect(first.getByRole('article')).toHaveAttribute('style', /--color-blue-700/)
  // Start on empty header space, then cross the adjacent column with the mouse held down.
  const columns = page.locator('[data-column]')
  const from = (await lane('Won').locator('[data-board-handle]').boundingBox())!
  const to = (await first.locator('[data-board-handle]').boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + 12)
  await page.mouse.down()
  await page.mouse.move(to.x + 55, to.y + 12, { steps: 18 })
  await expect(page.locator('[data-column][data-dnd-dragging]')).toBeVisible()
  await page.mouse.up()
  await expect(columns.first()).toHaveAttribute('aria-label', 'Won')
  await expect.poll(() => state.personal.revision).toBe(6)
  await page.reload()
  await expect(columns.first()).toHaveAttribute('aria-label', 'Won')
  await expect(first.getByRole('article')).toHaveText('Acme')
  await expect(marker('New')).toHaveCSS('background-color', 'rgb(251, 234, 172)')

  const color = first.getByRole('button', { name: 'Column color · New' })
  await color.click()
  const palette = page.getByRole('group', { name: 'Colors' })
  await expect(palette.getByRole('button')).toHaveText(themePalettes)
  const lime = palette.getByRole('button', { name: 'lime', exact: true })
  await lime.click()
  await expect(marker('New')).toHaveAttribute('style', /--color-lime-500/)
  await expect(first.locator('[data-heading-fill]')).toHaveAttribute('style', /--color-lime-500/)
  await page.reload()
  await expect(marker('New')).toHaveAttribute('style', /--color-lime-500/)
  await expect(marker('Won')).toHaveCSS('background-color', 'rgb(25, 53, 90)')
  await color.click()
  await expect(lime).toHaveAttribute('aria-pressed', 'true')
  expect(state.personal.revision).toBe(6)
  expect(state.workspace.revision).toBe(2)

  await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 1, items: [] } }))
  await page.goto('/crm/settings/catalogs')
  await page.getByText('Stages', { exact: true }).click()
  const choice = page.getByRole('group', { name: 'Color and icon · new', exact: true })
  await choice.getByRole('button', { name: 'Choose color' }).click()
  await expect(palette.getByRole('button')).toHaveText(themePalettes)
  await expect(lime).toHaveAttribute('aria-pressed', 'true')
})

test('issues an invitation on demand and drops its link when the administrator closes Accounts', async ({ page }) => {
  const login = 'new.user@example.com'
  let issued = 0
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/admin/iam/invitations', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ login })
    issued++
    return route.fulfill({ status: 201, json: {
      login, expiresAt: '2099-12-01T10:35:12Z',
      url: new URL(request.url()).origin + '/register#invitationKey=fixture',
    } })
  })
  await page.goto('/crm')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Settings', exact: true }).click()
  const accounts = page.getByRole('button', { name: 'Users and access', exact: true })
  await accounts.click()
  const dialog = page.getByRole('dialog', { name: 'Accounts' })
  const input = dialog.getByRole('textbox', { name: 'Email' })
  await input.fill(login)
  expect(issued).toBe(0)
  await dialog.getByRole('button', { name: 'Create invitation' }).click()
  await expect(dialog.getByRole('textbox', { name: 'One-time link' })).toHaveValue(
    new URL(page.url()).origin + '/register#invitationKey=fixture')
  await expect(dialog.getByText(/2099/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  await accounts.click()
  await expect(input).toHaveValue('')
  await expect(dialog.getByRole('textbox', { name: 'One-time link' })).toHaveCount(0)
  expect(issued).toBe(1)
})

test('locates the account before an administrator confirms a password reset or unlock', async ({ page }) => {
  const login = 'account@example.com'
  const changes: string[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/records/User/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'login', op: 'eq', value: login })
    return route.fulfill({ json: { items: [{ id, version: 3, values: { name: 'Example Person', login } }] } })
  })
  await page.route('**/api/web/admin/iam/accounts/' + id + '/*', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (request.url().endsWith('/block')) {
      expect(request.postDataJSON()).toEqual({ blocked: false })
      changes.push('unlock')
      return route.fulfill({ status: 204 })
    }
    expect(request.url()).toMatch(/\/password-reset$/)
    expect(request.postData()).toBeNull()
    changes.push('reset')
    return route.fulfill({ status: 201, json: {
      expiresAt: '2099-12-01T10:35:12Z', url: new URL(request.url()).origin + '/reset-password#resetKey=fixture',
    } })
  })
  await page.goto('/crm')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Settings', exact: true }).click()
  for (const [mode, button] of [['Password reset', 'Create reset link'], ['Unlock account', 'Confirm unlock']]) {
    const count = changes.length
    await page.getByRole('button', { name: 'Users and access', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Accounts' })
    await dialog.getByRole('combobox', { name: 'Action' }).click()
    await page.getByRole('option', { name: mode }).click()
    await dialog.getByRole('textbox', { name: 'Login' }).fill(login)
    await dialog.getByRole('button', { name: 'Find account' }).click()
    await expect(dialog.getByText('Example Person')).toBeVisible()
    expect(changes).toHaveLength(count)
    await dialog.getByRole('button', { name: button }).click()
    if (mode === 'Password reset') {
      await expect(dialog.getByRole('textbox', { name: 'One-time link' })).toHaveValue(/\/reset-password#resetKey=fixture$/)
    } else {
      await expect(dialog.getByText('Account unlocked')).toBeVisible()
    }
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
  }
  expect(changes).toEqual(['reset', 'unlock'])
})

test('restores a trashed record only after previewing and confirming a newly required field', async ({ page }) => {
  const row = { id, version: 5, values: { name: 'Acme', code: null, phase: 'new' } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { timeZone: 'UTC' } },
    personal: { revision: 1, values: { timeZone: 'Asia/Colombo' } }, canManage: false,
  } }))
  const code = {
    ...fields.name, settings: { label: 'Reference', required: true },
    attributes: [{ key: 'code', role: 'value', kind: 'text', sortable: true }],
  }
  const corrected = { version: 5, values: { code: 'A01' } }
  let reviewed = false
  let restored = false
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: candidate, items: [{ ...object, actions: [...object.actions, 'restore'] }],
  } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, code }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  await page.route('**/api/web/records/Deal/trash?*', route => route.fulfill({ json: {
    items: restored ? [] : [{ ...row, deletedAt: '2026-02-02T10:10:00Z' }],
  } }))
  await page.route('**/api/web/records/Deal/capabilities', route => {
    expect(route.request().postDataJSON()).toEqual({ ids: [id], trash: true })
    return route.fulfill({ json: { revision: candidate, items: [{ id, version: 5, actions: ['restore'] }] } })
  })
  await page.route('**/api/web/records/Deal/' + id + '/lifecycle-preview', route => {
    const request = route.request()
    expect(request.headers()['idempotency-key']).toBeUndefined()
    if (!request.postDataJSON().values) {
      expect(request.postDataJSON()).toEqual({ version: 5, action: 'restore' })
      return route.fulfill({ status: 400, json: {
        error: 'validation_failed', issues: [{ object: 'Deal', id, code: 'required', field: 'code' }],
      } })
    }
    expect(request.postDataJSON()).toEqual({ ...corrected, action: 'restore' })
    reviewed = true
    return route.fulfill({ json: { total: 3, counts: { Deal: 1, Note: 2 } } })
  })
  await page.route('**/api/web/records/Deal/trash/' + id + '/restore', route => {
    expect(reviewed).toBe(true)
    expect(restored).toBe(false)
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    expect(route.request().postDataJSON()).toEqual(corrected)
    restored = true
    return route.fulfill({ json: { id, version: 6, values: { ...row.values, ...corrected.values } } })
  })
  await page.goto('/crm/Deal/trash')
  const trash = page.getByRole('table', { name: 'Trash' })
  await trash.getByRole('cell', { name: 'Acme', exact: true }).hover()
  const actions = trash.getByRole('button', { name: 'Record actions · Acme' })
  await expect(actions).toHaveCSS('opacity', '1')
  await expect(page.locator('time[datetime="2026-02-02T10:10:00Z"]')).toContainText('3:40:00 PM')
  await actions.click()
  await page.getByRole('menuitem', { name: 'Restore', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Restore' })
  await dialog.getByRole('textbox', { name: 'Reference' }).fill('A01')
  await dialog.getByRole('button', { name: 'Preview' }).click()
  const confirmation = page.getByRole('alertdialog', { name: 'Restore' })
  await expect(confirmation.getByText(/Affected records.*3/)).toBeVisible()
  expect(restored).toBe(false)
  await confirmation.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('No records', { exact: true })).toBeVisible()
  expect(restored).toBe(true)
})

test('the field editor exposes one private field switch and keeps technical settings untouched', async ({ page }) => {
  const technical = { api: { write: false }, query: { sort: false }, presentation: { inlineEditable: false } }
  const entry = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    fields: [{ key: 'code', open: true, properties: [
      { path: '/type', editable: false, value: 'short_text' },
      { path: '/settings/label', editable: false, value: 'Code' },
      { path: '/settings/protected', editable: true },
      { path: '/settings/api', editable: true, declaration: { shape: { properties: { write: {} } } } },
    ] }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, objects: [entry], fieldTypes: [], relationTargets: [],
  } }))
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { settings: { label: 'Deals' },
      fields: { code: { type: 'short_text', settings: { label: 'Code', ...technical } } } } }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('cell', { name: 'Code', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Code' })
  const protection = dialog.getByRole('switch', { name: 'Private field' })
  await expect(protection).toHaveCount(1)
  await expect(protection).toHaveCSS('border-width', '0px')
  await expect(protection).toHaveCSS('--border-width-action', '0px')
  expect(await protection.evaluate(el => el.clientWidth < el.parentElement!.clientWidth)).toBe(true)
  await expect(protection).not.toBeChecked()
  await expect(dialog.getByRole('combobox', { name: /Private field|API writes/ })).toHaveCount(0)
  await protection.click()
  await expect(protection).toBeChecked()
  const saved = await saveDeal(page, { tab: 'Fields', change: () => dialog.getByRole('button', { name: 'Apply changes' }).click() })
  expect(saved.fields.code.settings).toEqual({ label: 'Code', ...technical, protected: true })
})

test('one import picker detects content with misleading names and discards the previous preview on invalid input', async ({ page }) => {
  const requests: string[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, objects: [], fieldTypes: [], relationTargets: [],
  } }))
  await page.route('**/api/web/admin/configuration/**', route => {
    requests.push(route.request().url().split('/').at(-1)!)
    return route.fulfill({ json: { revision, digest: candidate, objects: ['Deal'], records: 0,
      dependencies: {}, matches: {}, external: {}, conflicts: [] } })
  })
  await page.route('**/api/web/admin/imports/legacy/**', route => {
    requests.push(route.request().url().split('/').at(-1)!)
    return route.fulfill({ status: 400, json: { error: 'invalid_archive' } })
  })
  await page.goto('/crm/settings/transfer')
  const picker = page.getByLabel('Configuration file')
  const pack = { format: 'mpcrm.configuration', version: 1, objects: { Deal: {} }, records: [] }
  await picker.setInputFiles({ name: 'file.zip', mimeType: 'application/zip', buffer: Buffer.from(JSON.stringify(pack)) })
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const apply = page.getByRole('button', { name: 'Apply configuration' })
  await expect(apply).toBeVisible()
  await picker.setInputFiles({ name: 'file.json', mimeType: 'application/json', buffer: Buffer.from('{') })
  await expect(page.getByRole('alert')).toContainText('valid MP CRM configuration JSON')
  await expect(apply).toHaveCount(0)
  await picker.setInputFiles({ name: 'file.json', mimeType: 'application/json', buffer: Buffer.from([80, 75, 3, 4]) })
  await page.getByRole('button', { name: 'Inspect archive' }).click()
  await expect(page.getByRole('alert')).toContainText('archive is damaged')
  await expect(page.getByRole('button', { name: 'Preview import' })).toHaveCount(0)
  expect(requests).toEqual(['preview', 'sections'])
})

test('the transfer screen sends a selected ZIP to the archive reader only after inspection is requested', async ({ page }) => {
  const bytes = Buffer.from([80, 75, 3, 4, 33])
  const calls: string[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, objects: [], fieldTypes: [], relationTargets: [],
  } }))
  await page.route('**/api/web/admin/imports/legacy/**', route => {
    calls.push(route.request().url().split('/').at(-1)!)
    expect(route.request().postDataBuffer()).toEqual(bytes)
    return route.fulfill({ json: { selected: ['entity:Invoice'], unsupported: ['permissions'] } })
  })
  await page.goto('/crm/settings/transfer')
  await expect(page.getByRole('tab', { name: 'Import', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.getByLabel('Configuration file').setInputFiles({ name: 'old.zip', mimeType: 'application/zip', buffer: bytes })
  expect(calls).toEqual([])
  await page.getByRole('button', { name: 'Inspect archive' }).click()
  await expect(page.getByRole('checkbox', { name: 'Definition · Invoice' })).toBeVisible()
  expect(calls).toEqual(['sections'])
})

test('a full ZIP transfer lists all sections and keeps preview omissions visible after the write', async ({ page }) => {
  const bytes = Buffer.from([80, 75, 3, 4, 33])
  const calls: string[] = []
  const selected = ['entity:Invoice', 'records:Invoice']
  const unsupported = ['access', 'catalogs', 'collaboration', 'counters', 'credentials', 'instancePreferences',
    'navigation', 'preferences', 'settings', 'translations', 'records:User', 'workflows', 'layout:Invoice:compact']
  let applied = false
  let refreshed = false
  await page.route('**/api/web/workspace', route => {
    if (applied) refreshed = true
    return route.fallback()
  })
  await page.route('**/api/web/theme', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: {
      theme: { formatVersion: 1, revision: applied ? 2 : 1, values: applied ? { locale: 'ru', mode: 'dark' } : {} },
      personal: { revision: 1, values: {} }, canManage: true,
    } })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision: applied ? candidate : revision, objects: [], fieldTypes: [], relationTargets: [],
  } }))
  await page.route('**/api/web/admin/imports/legacy/**', route => {
    const request = route.request()
    const step = request.url().split('/').at(-1)!
    calls.push(step)
    expect(request.postDataBuffer()).toEqual(bytes)
    expect(request.headers()['content-type']).toBe('application/zip')
    if (step === 'sections') return route.fulfill({ json: { selected, unsupported, restoreAvailable: true } })
    applied = step.startsWith('apply?')
    return route.fulfill({ json: {
      revision: applied ? candidate : revision, selected: [...unsupported, ...selected], unsupported: [],
      digest: candidate, objects: ['Invoice'], records: 513, warnings: applied ? [] : ['legacy_relation_filter'],
    } })
  })
  await page.goto('/crm/settings/transfer')
  await expect(page.getByRole('tab', { name: 'Import', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.getByLabel('Configuration file').setInputFiles({ name: 'download', mimeType: 'application/octet-stream', buffer: bytes })
  await page.getByRole('button', { name: 'Inspect archive' }).click()
  await expect(page.getByRole('checkbox', { name: 'Transfer the entire system' })).toBeChecked()
  await expect(page.getByRole('button', { name: 'Sections to transfer · 15' })).toHaveAttribute('aria-expanded', 'true')
  const search = page.getByRole('textbox', { name: 'Find a section' })
  await search.fill('compact card')
  await expect(page.getByText('layout:Invoice:compact')).toBeVisible()
  await search.fill('records:invoice')
  await expect(page.getByText('Records · Invoice')).toBeVisible()
  await page.getByRole('button', { name: 'Preview import' }).click()
  await expect(page.getByText('Records · 513')).toBeVisible()
  await expect(page.getByText('Import preview with warnings')).toBeVisible()
  await expect(page.getByText(/more rows/)).toBeVisible()
  await page.getByRole('button', { name: 'Transfer with omissions' }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect.poll(() => refreshed).toBe(true)
  await expect(page.getByText('Ревизия каталога совпадает с полученной при импорте')).toBeVisible()
  await expect(page.getByText('Импорт завершён с предупреждениями')).toBeInViewport()
  await expect(page.getByText('Импортировано записей · 513')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Обработано разделов · 15' })).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByText('Предупреждения · 1')).toBeVisible()
  await expect(page.getByText(/строк может стать больше/)).toBeVisible()
  await expect(page.getByText(/Import verified|Импорт проверен/)).toHaveCount(0)
  expect(calls).toEqual(['sections', 'preview?restore=true', 'apply?restore=true&digest=' + candidate])
})

test('dragging list rows preserves unused field slots and leaves formatted audit timestamps in the table', async ({ page }) => {
  const second = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
  const table = { sort: [{ field: 'name' }] }
  await savedTab(page, 'List')
  const settings = { mode: 'list', layout: 'twoLines', listFields: { top: ['createdAt'], bottom: [] } }
  const state = {
    workspace: { formatVersion: 1, revision: 0, values: { timeZone: 'UTC' } }, canManage: false,
    personal: { revision: 0, values: { 'recordViews.Deal': { tabs: { table, [savedId]: settings } } } },
  }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const request = route.request()
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    expect(body).toMatchObject({ workspaceRevision: state.workspace.revision, revision: state.personal.revision })
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  const stamp = '2026-12-14T22:25:59.677007Z'
  const selections: string[][] = []
  const audit = { type: 'createdAt', component: 'datetime', multiple: false, create: false, update: false,
    attributes: [{ key: 'createdAt', role: 'value', kind: 'datetime', sortable: true }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { name: fields.name, createdAt: audit }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(data => {
      const { query } = JSON.parse(String(data))
      selections.push(query.fields)
      const items = [id, second].map((id, i) => ({ id, version: 1,
        values: { name: i ? 'Beta' : 'Alpha', ...query.fields.includes('createdAt') && { createdAt: stamp } } }))
      selection++
      ws.send(JSON.stringify({ type: selection === 1 ? 'ready' : 'update', cursor: selection, selection,
        page: { items, order: [id, second], total: 2, nextCursor: '' } }))
    })
  })
  const list = page.getByRole('tab', { name: 'List', exact: true })
  const rows = page.locator('li[data-record]')
  await page.goto('/crm/Deal')
  const first = page.getByRole('row').filter({ hasText: 'Alpha' })
  await expect(first).toContainText('12/14/2026, 22:25')
  await expect(first).not.toContainText(stamp)
  await list.click()
  await expect(list).toHaveAttribute('aria-selected', 'true')
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toHaveText('Alpha')
  expect(selections.at(-1)).toEqual(['name'])
  const a = (await rows.first().boundingBox())!
  const b = (await rows.last().boundingBox())!
  const saved = page.waitForResponse('**/api/web/workspace/preferences')
  await page.mouse.move(a.x + 5, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(a.x + 20, a.y + a.height / 2, { steps: 4 })
  await expect(page.locator('[data-row-preview]')).toBeVisible()
  await page.mouse.move(b.x + 24, b.y + b.height * 0.8, { steps: 10 })
  await page.mouse.up()
  const body = (await saved).request().postDataJSON()
  expect(body.values['recordViews.Deal']).toEqual({
    rowOrder: { [savedId]: [second, id] }, tabs: { table, [savedId]: { ...settings, listOrder: 'manual' } },
  })
  await expect(rows.first()).toContainText('Beta')
  await page.reload()
  await expect(list).toHaveAttribute('aria-selected', 'true')
  await expect(rows.first()).toContainText('Beta')
})

test('indent in the hierarchical list patches the relation with the row version and waits for live confirmation', async ({ page }) => {
  await savedTab(page, 'List')
  const child = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
  const parent = { type: 'relation', relation: 'one', targets: ['Deal'], multiple: false, create: true, update: true,
    attributes: [{ key: 'parentId', role: 'id', kind: 'uuid', sortable: true }] }
  const first = { id, version: 3, values: { name: 'Alpha', parentId: null } }
  const last = { id: child, version: 4, values: { name: 'Beta', parentId: null } }
  const updated = { id: child, version: 5, values: { name: 'Beta', parentId: id }, relationAccess: { parent: { canOpen: true } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 0, values: {} }, canManage: false,
    personal: { revision: 0, values: { 'recordViews.Deal': { tabs: { [savedId]: { mode: 'list', parentField: 'parent' } } } } },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { name: fields.name, parent }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  let committed = false
  let notify = () => {}
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(() => {
      selection++
      ws.send(JSON.stringify({ type: selection === 1 ? 'ready' : 'update', cursor: selection, selection,
        page: { items: [first, last], order: [id, child], total: 2, nextCursor: '' } }))
      notify = () => ws.send(JSON.stringify({ type: 'update', cursor: selection + 1, selection,
        page: { items: [first, updated], order: [id, child], total: 2, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/records/Deal/capabilities', route => route.fulfill({ json: {
    revision: candidate, items: [
      { id, version: 3, actions: ['read'] },
      { id: child, version: committed ? 5 : 4, actions: ['read', 'update', 'relate'] },
    ],
  } }))
  await page.route('**/api/web/records/Deal/' + child, route => {
    const req = route.request()
    expect(req.method()).toBe('PATCH')
    expect(req.headers()['idempotency-key']).toBeTruthy()
    expect(req.postDataJSON()).toEqual({ version: 4, values: { parentId: id } })
    committed = true
    return route.fulfill({ json: updated })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  const rows = page.locator('li[data-record]')
  await expect(rows).toHaveCount(2)
  await expect(rows.last()).toHaveAttribute('tabindex', '0')
  await expect(rows.first()).not.toHaveAttribute('tabindex', '0')
  await rows.last().press('Space')
  await page.keyboard.press('ArrowRight')
  await expect(rows.first()).toHaveAttribute('data-drop-placement', 'inside')
  await page.keyboard.press('Space')
  await expect.poll(() => committed).toBe(true)
  await expect(rows.last()).toHaveAttribute('aria-level', '1')
  notify()
  await expect(rows.last()).toHaveAttribute('data-parent', id)
})

test('keeps board order, lane totals and a multi-measure summary across reloads', async ({ page }) => {
  const price = { ...fields.name, type: 'decimal', settings: { label: 'Price' },
    attributes: [{ ...fields.name.attributes[0], key: 'price', kind: 'decimal' }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields: { ...fields, price }, titleField: 'name', revision: candidate, maxHops: 2,
  } }))
  await savedTab(page, 'Analytics')
  const initial = { 'recordViews.Deal': { tabs: {
    board: { groupBy: 'phase', hidden: ['lost'], laneOrder: ['won', 'new'] }, [savedId]: { mode: 'analytics' },
  } } }
  const state = { canManage: true, workspace: { revision: 1, formatVersion: 1, values: initial }, personal: { revision: 2, values: {} } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(state.personal.revision)
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/presentation/kanban', route => {
    const columns = route.request().postDataJSON().columns.map(({ value }: { value: string | null }) =>
      ({ items: [], total: value === 'new' ? 42 : 0 }))
    return route.fulfill({ json: { scope, columns } })
  })
  await page.route('**/api/web/presentation/analytics', route => {
    const { groupBy, measures } = route.request().postDataJSON()
    expect(groupBy).toEqual(['phase'])
    const values = measures.map(({ op }: { op: string }) => op === 'count' ? 42 : '7823.04')
    return route.fulfill({ json: { scope, groups: [{ keys: ['new'], values, drilldown: {} }] } })
  })
  const board = page.getByRole('tab', { name: 'Kanban', exact: true })
  const analytics = page.getByRole('tab', { name: 'Analytics', exact: true })
  const lanes = page.locator('[data-column]')
  const settings = page.getByRole('dialog', { name: 'Configure' })
  const edit = async (tab: typeof board) => {
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
  }
  await page.goto('/crm/Deal')
  await board.click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Won')
  await edit(board)
  await expect(settings.getByRole('button', { name: 'Close', exact: true })).toHaveCount(1)
  await expect(settings.getByRole('button', { name: /Move up|Move down/ })).toHaveCount(0)
  const move = settings.getByRole('listitem', { name: 'Move · New' })
  await move.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(settings.getByRole('listitem').first()).toHaveAccessibleName('Move · New')
  await page.keyboard.press('Enter')
  await expect.poll(() => state.personal.revision).toBe(3)
  await settings.getByRole('combobox', { name: 'Column total' }).click()
  await page.getByRole('option', { name: 'Price', exact: true }).click()
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'New')
  const header = lanes.first().locator('header')
  const caption = header.getByText('Price · Sum', { exact: true })
  const result = header.getByText('7,823.04', { exact: true })
  await expect(caption).toBeVisible()
  await expect(result).toBeVisible()
  const top = (await header.getByRole('heading').boundingBox())!
  const left = (await caption.boundingBox())!
  const right = (await result.boundingBox())!
  expect(left.y).toBeGreaterThanOrEqual(top.y + top.height)
  expect(left.y).toBeCloseTo(right.y, 0)
  expect(right.x).toBeGreaterThan(left.x + left.width)
  await expect(lanes.nth(1).locator('header').getByText('0', { exact: true })).toHaveCount(2)
  await expect.poll(() => state.personal.revision).toBe(4)
  await analytics.click()
  await edit(analytics)
  await settings.getByRole('switch', { name: 'Summary table' }).click()
  await settings.getByRole('button', { name: 'Add metric' }).click()
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(() => state.personal.revision).toBe(5)
  await page.reload()
  await board.click()
  await expect(lanes).toHaveCount(3)
  await expect(lanes.first()).toHaveAttribute('aria-label', 'New')
  await expect(caption).toBeVisible()
  await expect(result).toBeVisible()
  await analytics.click()
  await expect(page.getByRole('cell', { name: '7,823.04' })).toBeVisible()
  await expect(page.getByRole('cell', { name: '42' })).toBeVisible()
  await edit(analytics)
  await settings.getByRole('textbox', { name: 'Unit' }).first().fill('X'.repeat(81))
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('cell', { name: '42' })).toBeVisible()
  expect(state.personal.revision).toBe(5)
})

test('object settings preserve calendar bindings and tie booking sources to enabled tasks', async ({ page }) => {
  const settings = { label: 'Deals', tasksEnabled: true, bookingEnabled: true, calendarEnabled: true, scheduleStartField: 'from', taskDeadlineField: 'due' }
  const properties = Object.entries(settings).map(([key, value]) => ({
    path: '/settings/' + key, value, editable: true,
    ...(key.endsWith('Field') && { declaration: { kind: 'text', choices: ['from', 'due'] } }),
  }))
  const entry = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true, properties }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { settings,
      fields: { from: { type: 'datetime' }, due: { type: 'datetime' } } } }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata**', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [], objects: [entry],
  } }))
  await page.goto('/crm/settings/Deal')
  const section = page.getByRole('tabpanel', { name: 'Settings' })
  const calendar = section.getByRole('switch', { name: 'Calendar', exact: true })
  await expect(calendar).toBeChecked()
  await expect(calendar).toBeDisabled()
  for (const name of ['Start', 'End', 'Duration', 'All day', 'Deadline']) {
    await expect(section.getByRole('combobox', { name, exact: true })).toHaveCount(0)
  }
  const booking = section.getByRole('switch', { name: 'Use as a booking source' })
  const tasks = section.getByRole('switch', { name: 'Tasks', exact: true })
  await expect(booking).toBeChecked()
  const { settings: saved } = await saveDeal(page, { tab: 'Settings', change: async () => {
    await tasks.click()
    await expect(booking).toHaveCount(0)
    await expect(calendar).toBeEnabled()
    await calendar.click()
    await expect(calendar).not.toBeChecked()
    await tasks.click()
    await expect(calendar).toBeChecked()
    await expect(booking).toBeChecked()
    await tasks.click()
  } })
  expect(saved).toMatchObject({
    tasksEnabled: false, bookingEnabled: false, calendarEnabled: true, scheduleStartField: 'from', taskDeadlineField: 'due',
  })
})

async function kanbanCreation(page: Page, existing = false) {
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: true,
    personal: { revision: 1, values: {} } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    state.personal = { revision: state.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: state })
  })
  const source = existing ? { phase: fields.phase, channel: { ...fields.phase, settings: { label: 'Channel', options: [{ key: 'call', label: 'Call' }] },
    attributes: [{ ...fields.phase.attributes[0], key: 'channel' }] } } : {}
  let document: Definition = { settings: { label: 'Deal', color: 'rose' }, fields: {
    ...(existing ? { phase: { type: 'enum' }, channel: { type: 'enum' } } : {}),
    name: { type: 'short_text' }, status: { type: 'short_text', settings: { hidden: true } },
  } }
  let version = revision
  const views: { id: string; scope: string; name: string; version: number; editable: boolean }[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: version, items: [object] } }))
  await page.route('**/api/web/records/Deal/views', route => {
    if (route.request().method() === 'POST') {
      expect(version).toBe(existing ? revision : candidate)
      views.push({ ...route.request().postDataJSON(), id: savedId, version: 1, editable: true })
      return route.fulfill({ json: views[0] })
    }
    return route.fulfill({ json: { items: views, preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false } })
  })
  await page.route('**/api/web/records/Deal/schema', route => {
    const stage = document.fields?.status2
    return route.fulfill({ json: {
      object: 'Deal', titleField: 'name', revision: version, maxHops: 2, fields: { name: fields.name, ...source,
        ...stage && { status2: { ...stage, multiple: false, create: true, update: true,
          attributes: [{ ...fields.phase.attributes[0], key: 'status2' }] } } },
    } })
  })
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: version, relationTargets: [], fieldTypes: [{ key: 'enum', instanceOpen: true }], objects: [savedDealEntry(document)],
    } })
    const body = route.request().postDataJSON()
    expect(body).toEqual({ revision, objects: { Deal: { ...document, fields: { ...document.fields,
      status2: { type: 'enum', settings: { label: 'Progress', options: expect.any(Array) } } } } } })
    document = body.objects.Deal
    version = candidate
    return route.fulfill({ json: { revision: version } })
  })
  await page.route('**/api/web/presentation/kanban', route => {
    const { columns, groupBy } = route.request().postDataJSON()
    expect(groupBy).toBe(existing ? 'channel' : 'status2')
    return route.fulfill({ json: { scope: { ...scope, revision: version }, columns: columns.map(() => ({ items: [], total: 0 })) } })
  })
  await page.goto('/crm/Deal')
  async function add() {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
    await page.getByRole('menuitem', { name: 'Kanban', exact: true }).click({ timeout: 3500 })
  }
  const dialog = page.getByRole('dialog', { name: 'Create a Kanban board' })
  const picker = dialog.getByRole('combobox', { name: 'Group by' })
  const name = dialog.getByRole('textbox', { name: 'View name' })
  const submit = dialog.getByRole('button', { name: 'Add', exact: true })
  const editor = page.getByRole('dialog', { name: 'Add field' })
  async function createField() {
    await picker.click()
    if (!existing) await expect(page.getByRole('option')).toHaveText(['Add field'])
    await page.getByRole('option', { name: 'Add field' }).click()
    await expect(editor.getByRole('textbox', { name: 'Field key', exact: true })).toHaveValue('status2')
    const options = editor.getByRole('textbox', { name: 'Value', exact: true })
    await expect(options.nth(0)).toHaveValue('New')
    await expect(options.nth(1)).toHaveValue('In progress')
    await expect(options.nth(2)).toHaveValue('Done')
    await options.nth(0).fill('To review')
    await editor.getByRole('textbox', { name: 'Field name', exact: true }).fill('Progress')
    await editor.getByRole('button', { name: 'Apply changes' }).click()
    await expect(picker).toHaveText('Progress')
    expect(version).toBe(revision)
    expect(views).toHaveLength(0)
  }
  return { add, createField, picker, dialog, name, submit, editor, views, state, version: () => version }
}

test('adding Kanban without a single select stages a field until the named board is confirmed', async ({ page }) => {
  const { add, createField, name, picker, submit, dialog, views, state, version } = await kanbanCreation(page)
  await add()
  await expect(submit).toBeDisabled()
  await createField()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(version()).toBe(revision)
  expect(views).toHaveLength(0)
  await add()
  await expect(submit).toBeDisabled()
  await name.fill('Review board')
  await createField()
  await expect(name).toHaveValue('Review board')
  await picker.click()
  await page.getByRole('option', { name: 'Edit field' }).click()
  const reopened = page.getByRole('dialog', { name: 'Edit field' })
  await expect(reopened.getByRole('textbox', { name: 'Value', exact: true }).first()).toHaveValue('To review')
  await reopened.getByRole('textbox', { name: 'Field name', exact: true }).fill('Discard changes')
  await reopened.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('alertdialog', { name: 'Save changes?' })
    .getByRole('button', { name: 'No' }).click()
  await expect(picker).toHaveText('Progress')
  await submit.click()
  await expect(page.getByRole('region', { name: 'To review', exact: true })).toBeVisible()
  const tab = page.getByRole('tab', { name: 'Review board', selected: true })
  await expect(tab).toBeVisible()
  await expect(page.getByRole('region', { name: 'In progress', exact: true })).toBeVisible()
  await expect.poll(() => state.personal.values).toMatchObject({
    'recordViews.Deal': { tabs: { [savedId]: { groupBy: 'status2', mode: 'board' } } },
  })
  await page.reload()
  await expect(tab).toBeVisible()
  await expect(page.getByRole('region', { name: 'In progress', exact: true })).toBeVisible()
  expect(views).toHaveLength(1)
})

test('adding Kanban with existing options keeps the chosen field and drops an unused draft', async ({ page }) => {
  const { add, createField, picker, name, submit, editor, views, version } = await kanbanCreation(page, true)
  await add()
  await picker.click()
  await expect(page.getByRole('option')).toHaveText(['Stage', 'Channel', 'Add field'])
  await page.getByRole('option', { name: 'Channel' }).click()
  await picker.click()
  await page.getByRole('option', { name: 'Add field' }).click()
  await editor.getByRole('button', { name: 'Cancel' }).click()
  await expect(picker).toHaveText('Channel')
  await createField()
  await picker.click()
  await page.getByRole('option', { name: 'Channel', exact: true }).click()
  await name.fill('By channel')
  await submit.click()
  await expect(page.getByRole('tab', { name: 'By channel', selected: true })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Call', exact: true })).toBeVisible()
  expect(views).toHaveLength(1)
  expect(version()).toBe(revision)
})

test('adding Kanban with view permissions alone lets the user retry a failed view save', async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/views', route => route.request().method() === 'GET' ? route.fallback() :
    route.fulfill({ status: 400, json: { error: 'invalid_view' } }))
  const adminRequests: string[] = []
  page.on('request', req => { if (req.url().includes('/api/web/admin/')) adminRequests.push(req.url()) })
  await page.goto('/crm/Deal')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Kanban', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Create a Kanban board' })
  const picker = dialog.getByRole('combobox', { name: 'Group by' })
  await picker.click()
  await expect(page.getByRole('option')).toHaveText(['Stage'])
  await page.getByRole('option', { name: 'Stage' }).click()
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('The server rejected the input without a reason. Check the form and report the problem.')
  await expect(picker).toHaveText('Stage')
  await expect(dialog.getByRole('button', { name: 'Add', exact: true })).toBeEnabled()
  expect(adminRequests).toHaveLength(0)
})

test('adding Kanban without metadata access explains the requirement without opening the object manager', async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', titleField: 'name', revision, maxHops: 2, fields: { name: fields.name },
  } }))
  const writes: string[] = []
  page.on('request', req => {
    if (req.url().includes('/api/web/admin/') || req.method() === 'POST' && req.url().endsWith('/views')) writes.push(req.url())
  })
  await page.goto('/crm/Deal')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Kanban', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('No field available for sorting')
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  expect(writes).toEqual([])
})

test('pipeline record filter survives quick filters, search and a reload without affecting another tab', async ({ page }) => {
  await readOnlyPipeline(page)
  const base = { field: 'name', op: 'eq', value: 'Studio' }
  const quick = { field: 'phase', op: 'eq', value: 'new' }
  const preset = { id: savedId, scope: 'shared', name: 'Open deals', version: 1, editable: false, smartFilter: true, filter: quick }
  let saved: object | undefined
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    object: 'Deal', fields, titleField: 'name', revision: candidate, maxHops: 2,
    pipelines: [{ ...stages[0], key: 'main', label: 'Sales' }],
  } }))
  await page.route('**/api/web/records/Deal/views', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      items: saved ? [preset, saved] : [preset], preferences: { version: 1, favorites: [savedId] },
      canCreatePersonal: true, canCreateShared: false,
    } })
    const body = route.request().postDataJSON()
    expect(body).toEqual({ name: 'Sales', scope: 'personal', builtin: 'pipeline:main', filter: base })
    saved = { ...body, id, version: 1, editable: true }
    return route.fulfill({ status: 201, json: saved })
  })
  let selection: { filter?: object; search?: string } = {}
  await page.route('**/api/web/presentation/kanban', route => {
    const { query, columns } = route.request().postDataJSON()
    selection = query
    return route.fulfill({ json: { scope, columns: columns.map(() => ({ items: [], total: 0 })) } })
  })
  await page.goto('/crm/Deal')
  await page.getByRole('tab', { name: 'Sales', exact: true }).click()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  const control = settings.getByRole('button', { name: 'View filter' })
  await control.click()
  const dialog = page.getByRole('dialog', { name: 'View filter' })
  await expect(dialog.getByRole('region', { name: 'Smart filters' })).toHaveCount(0)
  await expect(dialog.getByRole('combobox', { name: 'Smart filters' })).toHaveCount(0)
  const input = dialog.getByRole('combobox', { name: 'Value', exact: true })
  await input.fill('Cancelled')
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('Cancelled')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(control).toHaveAttribute('aria-pressed', 'false')
  expect(saved).toBeUndefined()
  await control.click()
  await input.fill(base.value)
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(control).toHaveAttribute('aria-pressed', 'true')
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(() => selection.filter).toEqual(base)
  const tools = page.locator('[data-shell=filters]')
  await tools.getByRole('button', { name: 'Open deals' }).click()
  await tools.getByRole('button', { name: 'Search' }).click()
  await tools.getByRole('textbox').fill('Stu')
  await expect.poll(() => selection).toMatchObject({ search: 'Stu', filter: { op: 'and', args: [base, quick] } })
  await tools.getByRole('textbox').fill('')
  await tools.getByRole('button', { name: 'Open deals' }).click()
  await expect.poll(() => selection.filter).toEqual(base)
  await page.getByRole('tab', { name: 'Table', exact: true }).click()
  await expect(tools.getByRole('button', { name: 'View filter' })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Sales', exact: true }).click()
  selection = {}
  await page.reload()
  await expect.poll(() => selection.filter).toEqual(base)
})

for (const locale of ['ru', 'en']) {
  test(`reviews linked configuration and reports package issues in ${locale}`, async ({ page }) => {
    const ru = locale === 'ru'
    if (ru) await russianManager(page)
    const keys = ['Deal', 'Order', 'Position']
    const objects = keys.map(key => ({ key, instance: true, open: true, addFields: true, addRelations: true }))
    const pack = {
      format: 'mpcrm.configuration', version: 1, records: [],
      objects: {
        Deal: { fields: { orders: { type: 'relation_many' } }, relations: { orders: { targets: ['Order'] } } },
        Order: { fields: { position: { type: 'parent', settings: { allowCreate: true, disabledCreateTargets: ['Position'] } } }, relations: { position: { targets: ['Deal', 'Position'] } } },
        Position: { fields: { rank: { type: 'enum', settings: { optionSource: { kind: 'catalog', catalogId: id } } } } },
      },
      catalogs: { [id]: { key: 'orderRank', name: 'Rank', names: { ru: 'Ранг', en: 'Rank' }, options: ['normal'] } },
    }
    await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
    await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: { revision, objects, fieldTypes: [], relationTargets: [] } }))
    const kept: string[][] = []
    await page.route('**/api/web/admin/configuration/**', route => {
      expect(route.request().url()).toMatch(/\/preview$/)
      const body = route.request().postDataJSON()
      const catalog = body.package.catalogs[id]
      if (catalog.extra || typeof catalog.key !== 'string') return route.fulfill({ status: 400, json: { error: 'invalid_import',
        issues: [{ code: catalog.extra ? 'unknown_property' : 'invalid_catalog_key',
          path: '/catalogs/' + id + (catalog.extra ? '/extra' : '/key'), severity: 'error' }] } })
      expect(body.package).toEqual(pack)
      const keep = keys.filter(key => body.choices['/objects/' + key] === 'keep')
      kept.push(keep)
      return route.fulfill({ json: { revision, digest: candidate, objects: keep.length ? [] : ['Order'],
        differences: keys.map(label => ({ kind: 'object', label, path: '/objects/' + label })),
        creationChanges: keep.length ? undefined : [{ object: 'Order', field: 'position', targets: ['Position'] }], records: 0, conflicts: [],
        dependencies: { Deal: ['Order'], Order: ['Deal', 'Position'] }, matches: {}, external: {} } })
    })
    await page.goto('/crm/settings/transfer')
    const picker = page.getByLabel(ru ? 'Файл конфигурации' : 'Configuration file')
    const upload = (value: unknown) => picker.setInputFiles({ name: 'transfer.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(value)) })
    const preview = page.getByRole('button', { name: ru ? 'Предпросмотр' : 'Preview', exact: true })
    const unchanged = page.getByText(ru ? 'Изменений для применения нет.' : 'No changes to apply.')
    await upload(pack)
    await preview.click()
    const warning = page.getByText(ru ? /Исключения по типам сняты/ : /Type exclusions removed/)
    await expect(warning).toContainText('Order.position')
    await expect(warning).toContainText('Position')
    await page.getByRole('button', { name: ru ? 'Посмотреть различия' : 'Review differences' }).click()
    const dialog = page.getByRole('dialog')
    for (const key of keys) {
      const row = dialog.getByRole('group', { name: (ru ? 'Объект · ' : 'Object · ') + key })
      await row.getByRole('button', { name: ru ? 'Оставить' : 'Keep', exact: true }).click()
    }
    await dialog.getByRole('button', { name: ru ? 'Применить выбор' : 'Apply choices' }).click()
    await expect(unchanged).toBeVisible()
    await expect(warning).toHaveCount(0)
    expect(kept).toEqual([[], keys])
    await expect(page.getByRole('button', { name: ru ? 'Применить конфигурацию' : 'Apply configuration' })).toHaveCount(0)
    await upload({ ...pack, catalogs: { [id]: { ...pack.catalogs[id], extra: 'secret' } } })
    await preview.click()
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('/catalogs/' + id + '/extra')
    await expect(alert).toContainText(ru ? 'Удалите неизвестное свойство' : 'Remove the unknown property')
    await expect(alert).not.toContainText('secret')
    await expect(unchanged).toHaveCount(0)
    await upload({ ...pack, catalogs: { [id]: { ...pack.catalogs[id], key: 42 } } })
    await preview.click()
    await expect(alert).toContainText('/catalogs/' + id + '/key')
    await expect(alert).toContainText(ru ? 'Начните ключ' : 'Start the list key')
    await upload(pack)
    await preview.click()
    await expect(warning).toBeVisible()
    await expect(page.getByText('/catalogs/' + id + '/key')).toHaveCount(0)
    expect(kept).toEqual([[], keys, []])
  })
}

test('changing object type preserves independent capabilities and survives reload', async ({ page }) => {
  const document = { settings: { label: 'Deal', tasksEnabled: true, calendarEnabled: true },
    fields: { code: { type: 'short_text' } } }
  const entry = savedDealEntry(document)
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [object] } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [], objects: [{ ...entry, properties: [...entry.properties,
      { path: '/settings/objectType', editable: true, value: 'basic', declaration: { choices: ['basic', 'contact', 'catalog'] } }] }],
  } }))
  await page.goto('/crm/settings/Deal')
  const type = page.getByRole('combobox', { name: 'Object type' })
  await expect(type).toHaveText('Basic')
  const saved = await saveDeal(page, { change: async () => {
    await type.click()
    await expect(page.getByRole('option', { name: 'System' })).toHaveCount(0)
    await page.getByRole('option', { name: 'Catalog', exact: true }).click()
  } })
  expect(saved.settings).toEqual({ ...document.settings, objectType: 'catalog' })
  expect(saved.fields).toEqual(document.fields)
  await page.reload()
  await expect(type).toHaveText('Catalog')
})
