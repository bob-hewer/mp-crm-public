import { routeLive } from './live-route'
import type { Page } from '@playwright/test'
import { expect, test } from './iam'
import { resolvedColor } from './danger'
import { saveDeal, savedDealEntry } from './object-save'
import type { Layout } from '../src/workspace/schema'
import type { Definition, Manager, Policy } from '../src/workspace/builder-model'

const revision = 'a'.repeat(64)

test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  await routeLive(page, ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
})

test('a settings reader searches catalogs and translations independently without editing rights', async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: { locale: 'en' } }, canManage: false,
  } }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { metadata: ['read'], catalogs: ['read'], localization: ['read'] },
  } }))
  const deal = savedDealEntry({ settings: { label: 'Deal', pluralLabel: 'Deals', translations: { ru: { label: 'Сделка', pluralLabel: 'Сделки' } } } })
  const other = { ...savedDealEntry({ settings: { label: 'Sale', translations: { ru: { label: 'Продажа' } } } }), key: 'Sale' }
  const archived = { ...savedDealEntry({ settings: { label: 'Contract', archived: true } }), key: 'Contract' }
  await page.route('**/api/web/admin/metadata**', route => route.fulfill({ json: {
    revision, objects: [deal, other, archived], relationTargets: [], fieldTypes: [],
    optionCatalogs: { 'eeb11b42-42e5-4db4-b254-c9faf388e537': { key: 'customerLevel', name: 'Levels', options: ['standard'] } },
  } }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: [{ key: 'repeat', label: 'Returning', color: 'neutral', active: true }],
  } }))
  const menu = page.locator('[data-shell=menu]')
  const open = (name: string) => menu.getByRole('button', { name, exact: true }).click()
  const search = page.getByRole('textbox', { name: 'Search', exact: true })
  const expand = page.getByRole('button', { name: 'Search', exact: true })
  await page.goto('/crm/settings/metadata')
  await expect(page).toHaveURL('/crm/settings')
  const pages = page.getByRole('navigation', { name: 'Record pages' })
  await expect(pages).toContainText('Total records 2')
  await page.getByRole('tab', { name: 'Archived' }).click()
  await expect(pages).toContainText('Total records 1')
  await expect(page.getByRole('row', { name: /Contract/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Object actions|New object|Transfer configuration/ })).toHaveCount(0)
  await open('Catalogs')
  await expand.click()
  await search.fill('CUSTOMERLEVEL')
  await expect(page.getByRole('row', { name: /Levels/ })).toBeVisible()
  await expect(pages.getByRole('combobox', { name: 'Records per page' })).toContainText('50')
  await search.fill('repeat')
  await expect(page.getByRole('row', { name: /Levels/ })).toHaveCount(0)
  await page.getByRole('row', { name: /Tags.*Returning/ }).click()
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Value', exact: true })).toHaveAttribute('readonly')
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await page.evaluate(() => {
    document.addEventListener('transitionrun', event => {
      if (event.target instanceof Element && event.target.matches('[data-field-type=long_text] [data-field-caption] > label')) {
        document.documentElement.dataset.captionMotion = event.propertyName
      }
    })
  })
  await open('Translations')
  await expect(search).toHaveValue('')
  await search.fill('сДЕлкИ')
  await expect(page.getByRole('button', { name: /Sale.label ·/ })).toHaveCount(0)
  await page.getByRole('button', { name: /Deal.pluralLabel · Сделки/ }).click()
  const title = page.getByRole('textbox', { name: 'label', exact: true })
  await expect(title).toHaveValue('Сделка')
  await expect(title).not.toBeEditable()
  await expect(page.locator('[data-field-type=long_text] [data-field-caption] > label').first()).toHaveCSS('translate', 'none')
  expect(await page.locator('html').getAttribute('data-caption-motion')).toBeNull()
  await expect(page.getByRole('button', { name: /^(Save|Cancel|Reset ·)/ })).toHaveCount(0)
  await open('Catalogs')
  await expect(search).toHaveValue('repeat')
  await expect(page.getByRole('button', { name: /Create list|Add view/ })).toHaveCount(0)
  await open('Translations')
  await expect(title).toHaveValue('Сделка')
  // A removed object cannot be reopened through search after a refresh.
  deal.properties = []
  await page.reload()
  await expect(title).toHaveValue('Продажа')
  await search.fill('Deal.label')
  await expect(page.getByRole('button', { name: /Deal.label ·/ })).toHaveCount(0)
})

test('archived field search stays with its object and restoration preserves the definition', async ({ page }) => {
  const field = { type: 'short_text', settings: { label: 'Contract number', archived: true, maxLength: 128 } }
  const definition = { settings: { label: 'Sale' }, fields: {
    reference: field, detail: { type: 'short_text', settings: { label: 'Detail', archived: true } },
    amount: { type: 'integer', settings: { label: 'Amount' } },
  } }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, objects: [savedDealEntry(definition)], relationTargets: [], fieldTypes: [],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: definition }, records: [],
  } }))
  await page.setViewportSize({ width: 390, height: 670 })
  await page.goto('/crm/settings')
  const expand = page.getByRole('button', { name: 'Search', exact: true })
  const search = page.getByRole('textbox', { name: 'Search', exact: true })
  await expand.click()
  await search.fill('deal')
  await expect(search).toBeInViewport({ ratio: 1 })
  const object = page.getByRole('row', { name: /Sale.*Deal/ })
  await object.click()
  const fields = page.getByRole('tab', { name: 'Fields', exact: true })
  await fields.click()
  const archive = page.getByRole('switch', { name: 'Show archived fields' })
  const row = page.getByRole('row', { name: /Contract number/ })
  await expect(row).toHaveCount(0)
  await archive.click()
  await expand.click()
  await search.fill('CONTRACT')
  await expect(search).toBeInViewport({ ratio: 1 })
  await expect(archive).toBeInViewport({ ratio: 1 })
  await expect(row).toBeVisible()
  await expect(page.getByRole('row', { name: /Detail/ })).toHaveCount(0)
  await search.fill('referen')
  await row.click()
  const dialog = page.getByRole('dialog', { name: 'Contract number' })
  await expect(dialog.getByRole('textbox', { name: 'Field name' })).toHaveValue('Contract number')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('tab', { name: 'Relations' }).click()
  await expect(search).toHaveCount(0)
  await fields.click()
  await page.getByRole('button', { name: 'Object manager' }).click()
  await expect(search).toHaveValue('deal')
  await object.click()
  await expect(fields).toHaveAttribute('aria-selected', 'true')
  await expect(archive).toBeChecked()
  await expect(search).toHaveValue('referen')
  await row.getByRole('button', { name: 'Field actions · Contract number' }).click()
  const saved = await saveDeal(page, { tab: 'Fields', change: () =>
    page.getByRole('menuitem', { name: 'Restore field' }).click() })
  expect(saved.fields).toEqual({ ...definition.fields, reference: { ...field, settings: { ...field.settings, archived: false } } })
  await expect(row).toHaveCount(0)
  await archive.click()
  await expect(row).toBeVisible()
  await expect(page.getByRole('row', { name: /Amount/ })).toBeVisible()
  await page.reload()
  await expect(row).toBeVisible()
})

test('viewing a protected field returns focus to the row after a click outside', async ({ page }) => {
  const item = { key: 'Task', instance: false, open: true, addFields: true, addRelations: true, overrideSource: {},
    fields: [{ key: 'id', open: false, properties: [{ path: '/type', editable: false, value: 'short_text' }] }] }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [item], fieldTypes: [],
  } }))
  await page.goto('/crm/settings/Task')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  const row = page.getByRole('row', { name: /id.*id/i })
  await row.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeFocused()
  await expect(dialog.getByRole('button', { name: 'Apply changes' })).toHaveCount(0)
  await page.mouse.click(12, 12)
  await expect(dialog).toHaveCount(0)
  await expect(row).toBeFocused()
})

test('Task fields use admin overrides and attach custom fields to one list or board', async ({ page }) => {
  const list = '95e91ce9-57c4-4858-8ff6-a30d92759293'
  const board = '7edf48d1-ec71-4383-8120-c0a2004ead72'
  const existing = { type: 'short_text', settings: { label: 'Client brief' } }
  const property = { path: '/settings/required', editable: true }
  const item = { key: 'Task', instance: false, open: true, addFields: true, addRelations: true,
    overrideSource: { fields: { brief: existing }, settings: { taskFieldScopes: { brief: 'inbox' } } },
    properties: [{ path: '/settings/taskFieldScopes', editable: true, value: { brief: 'inbox' } }],
    fields: [{ key: 'name', open: false, properties: [{ path: '/type', editable: false, value: 'short_text' }] },
      { key: 'brief', open: true, properties: [
        { path: '/type', editable: false, value: existing.type },
        { path: '/settings/label', editable: true, value: existing.settings.label }, property,
      ] }] }
  const posted: unknown[] = []
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64)]
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: versions[posted.length], relationTargets: [], objects: [item],
      fieldTypes: [{ key: 'short_text', instanceOpen: true, properties: [property] }],
    } })
    const body = route.request().postDataJSON()
    posted.push(body)
    item.overrideSource = body.objects.Task
    item.properties[0].value = item.overrideSource.settings.taskFieldScopes
    return route.fulfill({ json: { revision: versions[posted.length] } })
  })
  await page.route('**/admin/configuration/export', () => { throw Error('Factory objects cannot be exported') })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [
    { object: 'Deal', navigation: true, tasksEnabled: true, label: 'Sales', actions: ['read'] },
  ] } }))
  await page.route('**/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Production' } }],
  } }))
  await page.route('**/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: board, version: 1, values: { name: 'Review', listId: list, listName: 'Production' } }],
  } }))
  await page.goto('/crm/settings/Task')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('cell', { name: 'Client brief', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const apply = dialog.getByRole('button', { name: 'Apply changes' })
  const mode = dialog.getByRole('combobox', { name: 'Field availability' })
  const target = dialog.getByRole('combobox', { name: 'Task list' })
  await expect(target).toHaveValue('Inbox')
  await target.click()
  await expect(page.getByRole('option', { name: 'Sales' })).toBeVisible()
  await page.getByRole('option', { name: 'Production' }).click()
  const refresh = page.waitForResponse(response => response.url().endsWith('/admin/metadata') && response.request().method() === 'GET')
  await apply.click()
  await refresh
  const first = { revision, objects: { Task: { settings: { taskFieldScopes: { brief: 'list:' + list } }, fields: { brief: existing } } } }
  expect(posted).toEqual([first])
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Add field' }).click()
  await dialog.getByRole('textbox', { name: 'Field name' }).fill('Take')
  await dialog.getByRole('textbox', { name: 'Field key' }).fill('take')
  await mode.click()
  await page.getByRole('option', { name: 'Board', exact: true }).click()
  await expect(apply).toBeDisabled()
  await dialog.getByRole('combobox', { name: 'Board', exact: true }).click()
  await page.getByRole('option', { name: 'Production · Review' }).click()
  const required = dialog.getByRole('switch', { name: 'Required' })
  await required.click()
  await expect(apply).toBeDisabled()
  await expect(dialog.getByText('A required field must be available to all tasks.')).toBeVisible()
  await required.click()
  await apply.click()
  await expect.poll(() => posted).toEqual([first, { revision: versions[1], objects: { Task: {
    settings: { taskFieldScopes: { brief: 'list:' + list, take: 'board:' + board } },
    fields: { brief: existing, take: { type: 'short_text', settings: { label: 'Take' } } },
  } } }])
})

test('rollup filters stay with the collection when editing its path', async ({ page }) => {
  const calculation = { path: 'lines', aggregate: 'count' }
  const total = { type: 'rollup', settings: { label: 'Line count', calculation } }
  const fields = { total, lines: { type: 'relation_many' }, invoices: { type: 'relation_many' } }
  const relations = { lines: { targets: ['Line'] }, invoices: { targets: ['Invoice'] } }
  const object = { open: true, instance: true, addFields: true, addRelations: true }
  const deal = { ...object, key: 'Deal', fields: [
    { key: 'total', open: true, properties: [
      { path: '/type', editable: false, value: total.type },
      { path: '/settings/label', editable: true, value: total.settings.label },
      { path: '/settings/calculation', editable: true, declaration: { shape: { properties: {
        path: {}, aggregate: {}, filter: { kind: 'document' },
      } } } },
    ] },
    ...Object.entries(relations).map(([key, value]) => ({ key, open: true, properties: [
      { path: '/type', editable: false, value: 'relation_many' }, { path: '/relation', editable: true, value },
      { path: '/settings/label', editable: true, value: key === 'lines' ? 'Order lines' : 'Invoices' },
    ] })),
  ] }
  const targets = ['Line', 'Invoice']
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, fieldTypes: [{ key: 'date', instanceOpen: true, composition: { component: 'date',
      attributes: [{ suffix: '', role: 'value', kind: 'date', storage: 'column' }] } }],
    relationTargets: targets, objects: [deal, ...targets.map(key => ({ ...object, key, fields: [
      { key: 'paid', open: true, properties: [
        { path: '/type', editable: false, value: 'date' },
        { path: '/settings/label', editable: true, value: 'Payment date' },
      ] },
    ] }))],
  } }))
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { fields, relations } }, records: [],
  } }))
  for (const key of targets) {
    await page.route('**/records/' + key + '/schema', route => route.fulfill({ json: {
      object: key, revision, maxHops: 2, fields: {
        checklist: { type: 'checklist', create: true, update: true, multiple: true,
          attributes: ['text', 'checked'].map(role => ({ key: 'checklist' + role, role, kind: role === 'text' ? 'text' : 'boolean',
            sortable: false, operators: ['contains', 'notContains'] })) },
        paid: { type: 'date', create: true, update: true, multiple: false, settings: { label: key + ' payment' },
          attributes: [{ key: 'paid', role: 'value', kind: 'date', sortable: true, operators: ['isNull'] }] },
      },
    } }))
  }
  await page.route('**/records/Invoice/views', route => route.fulfill({ json: {
    items: [{ id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', scope: 'personal', version: 1, editable: true,
      name: 'Today', smartFilter: true, filter: { field: 'paid', op: 'eq', value: { context: 'today' } } }],
    preferences: { version: 0, favorites: [] }, canCreateShared: false, canCreatePersonal: true,
  } }))
  await page.route('**/records/Line/views', route => route.fulfill({ json: {
    items: [{ id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', scope: 'personal', version: 1, editable: true,
      name: 'Unpaid', smartFilter: true, filter: { field: 'paid', op: 'isNull' } }],
    preferences: { version: 0, favorites: [] }, canCreateShared: false, canCreatePersonal: true,
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  const field = page.getByRole('cell', { name: 'Line count', exact: true })
  await field.click()
  const open = page.getByRole('button', { name: 'Filter records for aggregation', exact: true })
  const apply = page.getByRole('button', { name: 'Apply', exact: true })
  const confirm = page.getByRole('button', { name: 'Apply changes' })
  await expect(page.getByRole('textbox', { name: 'Calculation path' })).toHaveCount(0)
  const relation = page.getByRole('combobox', { name: 'Target relation' })
  const value = page.getByRole('combobox', { name: 'Object field' })
  const aggregate = page.getByRole('combobox', { name: 'Aggregation' })
  await expect(relation).toHaveText('Order lines')
  await expect(value).toHaveText('')
  await expect(aggregate).toHaveText('Record count')
  const tag = page.getByText('Line payment · Empty', { exact: true })
  await open.click()
  await expect(page.getByRole('region', { name: 'Smart filters' })).toHaveCount(0)
  const presets = page.getByRole('combobox', { name: 'Smart filters' })
  await presets.click()
  await page.getByRole('option', { name: 'Unpaid' }).click()
  await expect(presets).toHaveText('Unpaid')
  await apply.click()
  await expect(tag).toBeVisible()
  await value.click()
  await expect(page.getByRole('option', { name: 'Related records' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Payment date' }).click()
  await expect(tag).toBeVisible()
  await aggregate.click()
  await expect(page.getByRole('option', { name: 'Sum' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Maximum' }).click()
  await relation.click()
  await page.getByRole('option', { name: 'Invoices' }).click()
  await expect(aggregate).toHaveText('Record count')
  await expect(open).toBeEnabled()
  await expect(page.getByText('Invoice payment · Empty')).toHaveCount(0)
  await open.click()
  await presets.click()
  await expect(page.getByText('No compatible smart filters.', { exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Today' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  await relation.click()
  await page.getByRole('option', { name: 'Order lines' }).click()
  await expect(open).toBeEnabled()
  await expect(tag).toHaveCount(0)
  await open.click()
  await apply.click()
  await open.click()
  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  await expect(tag).toHaveCount(0)
  await open.click()
  await apply.click()
  await value.click()
  await page.getByRole('option', { name: 'Payment date' }).click()
  await aggregate.click()
  await page.getByRole('option', { name: 'Maximum' }).click()
  const saved = await saveDeal(page, { tab: 'Fields', change: () => confirm.click() })
  expect(saved.fields.total.settings?.calculation).toEqual({
    path: 'lines.paid', aggregate: 'max', filter: { op: 'isNull', field: 'paid' },
  })
})

test('lookup selects related fields by their localized names', async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  const object = { open: true, instance: true, addFields: true, addRelations: true }
  const link = (key: string, target: string, label: string) => ({ key, open: true, properties: [
    { path: '/type', editable: false, value: 'relation' },
    { path: '/relation', editable: true, value: { targets: [target] } },
    { path: '/settings/label', editable: true, value: label },
  ] })
  const text = (key: string, label: string) => ({ key, open: true, properties: [
    { path: '/type', editable: false, value: 'short_text' },
    { path: '/settings/label', editable: true, value: label },
  ], attributes: [{ key, role: 'value', kind: 'text', storage: 'column', open: true }] })
  const deal = { ...object, key: 'Deal', fields: [link('artist', 'Artist', 'Artist'), link('assignee', 'User', 'Assignee')], properties: [
    { path: '/settings/translations', editable: true, value: { ru: { fields: { artist: 'Артист', assignee: 'Ответственный' } } } },
  ] }
  const artist = { ...object, key: 'Artist', fields: [text('alias', 'Псевдоним'), link('manager', 'Person', 'Менеджер')] }
  const person = { ...object, key: 'Person', fields: [text('surname', 'Фамилия'), text('phone', 'Телефон'), link('deputy', 'Person', 'Заместитель')] }
  const user = { key: 'User', open: false, addFields: false, addRelations: false, fields: [
    { key: 'login', open: false, calculationKind: 'text' },
    { key: 'name', open: false, calculationKind: 'text' },
    { key: 'userType', open: false },
  ] }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, maxHops: 9, objects: [deal, artist, person, user], relationTargets: ['Artist', 'Person', 'User'],
    fieldTypes: [{ key: 'short_text', instanceOpen: true }, ...['lookup', 'rollup'].map(key => ({
      key, instanceOpen: true, properties: [{ path: '/settings/calculation', editable: true }],
    }))],
  } }))
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: {
      fields: { artist: { type: 'relation' }, assignee: { type: 'relation' } },
      relations: { artist: { targets: ['Artist'] }, assignee: { targets: ['User'] } },
    } }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Поля', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить поле' }).click()
  const dialog = page.getByRole('dialog', { name: 'Добавить поле' })
  await dialog.getByRole('textbox', { name: 'Название поля' }).fill('Телефон менеджера')
  await dialog.getByRole('textbox', { name: 'Ключ поля' }).fill('managerPhone')
  await dialog.getByRole('combobox', { name: 'Тип поля' }).click()
  await expect(page.getByRole('option', { name: /Роллап/ })).toBeVisible()
  await page.getByRole('option', { name: /Лукап/ }).click()
  await expect(dialog.getByRole('textbox', { name: 'Путь вычисления' })).toHaveCount(0)
  await expect(dialog.getByRole('combobox', { name: 'Операция агрегации' })).toHaveCount(0)
  await dialog.getByRole('combobox', { name: 'Целевая связь' }).click()
  await page.getByRole('option', { name: 'Ответственный', exact: true }).click()
  const value = dialog.getByRole('combobox', { name: 'Поле объекта' })
  await value.click()
  await expect(page.getByRole('option')).toHaveText(['Логин', 'Имя'])
  await page.getByRole('option', { name: 'Имя', exact: true }).click()
  await expect(value).toHaveText('Имя')
  await dialog.getByRole('combobox', { name: 'Целевая связь' }).click()
  await expect(page.getByRole('option', { name: 'Артист.Менеджер.Заместитель', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Артист.Менеджер.Заместитель.Заместитель' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Артист.Менеджер.Заместитель', exact: true }).click()
  await expect(value).toHaveText('Фамилия')
  await dialog.getByRole('combobox', { name: 'Целевая связь' }).click()
  await expect(page.getByRole('option', { name: 'Артист.Менеджер.Заместитель.Заместитель', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Артист.Менеджер.Заместитель.Заместитель.Заместитель' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Артист.Менеджер', exact: true }).click()
  await dialog.getByRole('combobox', { name: 'Поле объекта' }).click()
  await page.getByRole('option', { name: 'Телефон', exact: true }).click()
  await dialog.getByRole('combobox', { name: 'Режим лукапа' }).click()
  await page.getByRole('option', { name: 'Скопировать один раз' }).click()
  const saved = await saveDeal(page, { ru: true, tab: 'Поля',
    change: () => dialog.getByRole('button', { name: 'Применить изменения' }).click() })
  expect(saved.fields.managerPhone.settings).toMatchObject({
    materialized: true, calculation: { path: 'artist.manager.phone', mode: 'copy_once' },
  })
})

test('relation settings add a table to the shared card layout in all sizes', async ({ page }) => {
  const field = { type: 'relation_many', settings: { label: 'Contacts' } }
  const relation = { targets: ['Contact'] }
  const item = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    fields: [{ key: 'contacts', open: true, properties: [
      { path: '/type', editable: false, value: field.type },
      { path: '/settings/label', editable: true, value: field.settings.label },
      { path: '/relation', editable: false, value: relation },
    ] }] }
  await page.route('**/api/web/admin/metadata', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: { revision, relationTargets: ['Contact'], objects: [item], fieldTypes: [] } })
  })
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { fields: { contacts: field }, relations: { contacts: relation } } },
    records: [],
  } }))
  const schema = { object: 'Deal', revision, maxHops: 2, fields: {
    contacts: { ...field, ...relation, relation: 'many', multiple: true, create: true, update: true, attributes: [] },
  } }
  await page.route('**/records/Deal/schema', route => route.fulfill({ json: schema }))
  const summary: Layout[number] = { title: 'Overview', sections: [{ title: 'Links', columns: 1 }], groups: [
    { title: 'Quick links', style: 'tile', labelWidth: 160, width: 'full', widget: 'fields',
      rows: [['contacts']], settings: { contacts: { relationView: 'tags' } } },
  ] }
  let compact: Layout = [summary]
  let version = 5
  await page.route('**/records/Deal/layouts/*', route => {
    const request = route.request()
    expect(request.url()).toMatch(/\/layouts\/compact$/)
    if (request.method() === 'GET') return route.fulfill({ json: { schema, layout: {
      revision, version, content: compact, fields: ['contacts'],
    } } })
    expect(request.method()).toBe('PUT')
    const body = request.postDataJSON()
    expect(body).toMatchObject({ version: 5, revision, fields: ['contacts'] })
    compact = body.content
    version++
    return route.fulfill({ json: { ...body, version } })
  })
  async function openSettings() {
    await page.goto('/crm/settings/Deal')
    await page.getByRole('tab', { name: 'Relations', exact: true }).click()
    await page.getByRole('cell', { name: 'Contacts', exact: true }).click()
  }
  const table = page.getByRole('switch', { name: 'Related table in a separate section' })
  await openSettings()
  await expect(table).not.toBeChecked()
  await expect(page.getByRole('switch', { name: /Compact card|Full card/ })).toHaveCount(0)
  await table.click()
  await page.getByRole('button', { name: 'Apply changes' }).click()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(page.getByRole('tab', { name: 'Relations', selected: true })).toBeVisible()
  expect(version).toBe(6)
  expect(compact[0].groups[0]).toEqual(summary.groups[0])
  expect(compact[0].sections).toEqual([...summary.sections!, { title: 'Contacts', columns: 1 }])
  expect(compact[0].groups[1]).toMatchObject({ widget: 'relations', rows: [['contacts']], section: 1,
    settings: { contacts: { relationView: 'table' } } })
  await page.getByRole('cell', { name: 'Contacts', exact: true }).click()
  await expect(table).toBeChecked()
  await openSettings()
  await expect(table).toBeChecked()
})

test('shared options support reordering, localized edits and Enter in the persistent entry row', async ({ page }) => {
  const id = 'eeb11b42-42e5-4db4-b254-c9faf388e537'
  const review = { id: '60c91187-57d2-48c5-a91d-5d06f8731013', key: 'review', label: 'Review',
    labels: { ru: 'Проверка' }, order: 1, color: '#808080' }
  const optionCatalogs: Record<string, { name: string; options: unknown[] }> = { [id]: { name: 'Statuses', options: ['draft', review] } }
  const item = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    fields: [{ key: 'status', open: true, properties: [
      { path: '/settings/optionSource', editable: false, value: { kind: 'catalog', catalogId: id } },
    ] }] }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [item], fieldTypes: [], optionCatalogs,
  } }))
  await page.route('**/api/web/admin/metadata/catalogs', route => {
    const { id, name, options } = route.request().postDataJSON()
    optionCatalogs[id] = { name, options }
    return route.fulfill({ json: { revision: 'b'.repeat(64) } })
  })
  await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 0, items: [] } }))
  await page.goto('/crm/settings/catalogs')
  await expect(page.getByRole('row', { name: /Tags.*0 \/ 0.*All objects/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Object manager', exact: true })).toHaveCount(0)
  const catalog = page.getByRole('row', { name: /Review/ })
  await catalog.focus()
  await page.keyboard.press('Tab')
  const usage = catalog.getByText('1', { exact: true })
  await expect(usage).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveText('Deal.status')
  await expect(usage).toHaveAccessibleDescription('Deal.status')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tooltip')).toBeHidden()
  await catalog.click()
  await page.getByRole('textbox', { name: 'List name' }).fill('Order statuses')
  const list = page.getByRole('list', { name: 'Choices' })
  const moving = list.getByRole('listitem', { name: 'Move option · review' })
  const first = list.getByRole('listitem').first()
  await moving.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(first).toHaveAttribute('data-record', 'review')
  await page.keyboard.press('Escape')
  await expect(first).toHaveAttribute('data-record', 'draft')
  await expect(moving).not.toHaveAttribute('data-drop-slot')
  await expect(moving.getByRole('textbox', { name: 'Option key' })).not.toBeEditable()
  await moving.locator('[data-option-key]').dragTo(first, { targetPosition: { x: 16, y: 4 } })
  await expect(first).toHaveAttribute('data-record', 'review')
  const dialog = page.getByRole('dialog', { name: 'Shared list' })
  await expect(dialog).toHaveCSS('width', '688px')
  const picker = moving.getByRole('group', { name: 'Color and icon · review' })
  const bounds = (await picker.boundingBox())!
  const glyphs = await picker.locator('button > span').evaluateAll(nodes => nodes.map(node => {
    const { left, right } = node.getBoundingClientRect()
    return { left, right }
  }))
  expect(glyphs).toHaveLength(2)
  expect(bounds).toMatchObject({ width: 74, height: 32 })
  const divider = bounds.x + bounds.width / 2
  expect(glyphs[0].left - bounds.x).toBe(11)
  expect(bounds.x + bounds.width - glyphs[1].right).toBe(11)
  expect(divider - glyphs[0].right).toBe(8)
  expect(glyphs[1].left - divider).toBe(8)
  const line = moving.locator('[data-field-entry]').filter({ has: page.getByRole('textbox', { name: 'Value' }) })
  const value = line.getByRole('textbox')
  await expect(moving.locator('[data-field-caption]')).toHaveCount(0)
  await expect(line).toHaveCSS('box-shadow', 'none')
  await value.hover()
  await expect(line).toHaveCSS('box-shadow', /-1px/)
  await value.focus()
  await expect(line).toHaveCSS('box-shadow', /-2px/)
  await moving.getByRole('button', { name: 'Choose color' }).click()
  await expect(page.getByRole('button', { name: 'rose' })).toBeVisible()
  await page.getByRole('button', { name: 'rose' }).click()
  await moving.getByRole('button', { name: 'Choose icon' }).click()
  await page.getByRole('combobox', { name: 'Search icons' }).fill('star')
  await page.getByRole('option', { name: 'star', exact: true }).click()
  await expect(dialog.getByRole('combobox', { name: 'Option labels' })).toHaveCount(0)
  const appearance = dialog.getByRole('combobox', { name: 'Appearance' })
  await appearance.click()
  for (const shape of ['Badge', 'Pill']) {
    for (const variant of ['Soft', 'Subtle']) {
      const tag = page.getByRole('option', { name: shape + ' · ' + variant }).locator('.tag-frame')
      await expect(tag).toHaveCSS('border-width', '0px')
      await expect(tag).toHaveCSS('--border-width-action', variant === 'Subtle' ? '1px' : '0px')
    }
  }
  const pill = page.getByRole('option', { name: 'Pill · Soft' })
  await expect(pill.locator('.tag-frame')).toHaveText('Pill · Soft')
  await pill.click()
  await expect(appearance.locator('.tag-frame')).toHaveText('Pill · Soft')
  await expect(moving.locator('.tag-frame svg')).toBeVisible()
  await value.fill('Under review')
  await expect(moving.locator('.tag-frame')).toHaveText('Under review')
  const key = dialog.getByRole('textbox', { name: 'Option key' }).last()
  const name = dialog.getByRole('textbox', { name: 'Value' }).last()
  const add = dialog.getByRole('button', { name: 'Add option' })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(add).toBeDisabled()
  await expect(add).toHaveText('')
  await key.fill('inQueue-2')
  await expect(dialog.locator('[data-option-key] [data-field-entry]').last()).toHaveCSS('box-shadow', /-2px/)
  await expect(add).toBeDisabled()
  await name.fill('Waiting')
  await expect(add).toBeEnabled()
  await expect(dialog.getByRole('button', { name: 'Save list' })).toBeDisabled()
  await name.press('Enter')
  await expect(list.getByRole('listitem')).toHaveCount(3)
  await expect(list.getByRole('listitem').last().getByRole('textbox', { name: 'Option key' })).not.toBeEditable()
  await expect(key).toHaveValue('')
  await expect(key).toBeFocused()
  await expect(name).toHaveValue('')
  const request = page.waitForRequest('**/api/web/admin/metadata/catalogs')
  await page.getByRole('button', { name: 'Save list' }).click()
  const put = await request
  expect(put.method()).toBe('PUT')
  expect(put.postDataJSON()).toEqual({ revision, id, name: 'Order statuses',
    options: [
      { ...review, order: 0, icon: 'star', color: 'rose', labels: { ru: 'Проверка', en: 'Under review' } }, 'draft',
      { id: expect.any(String), key: 'inQueue-2', label: 'Waiting', labels: { en: 'Waiting' }, order: 2, color: 'neutral', active: true },
    ] })
  await expect(page.getByRole('row', { name: /Order statuses.*Under review.*Waiting.*3 \/ 3/ })).toBeVisible()
  await expect(page).toHaveURL(/\/crm\/settings\/catalogs$/)
})

test('saved date and rich text defaults use the administrative calendar and document editor', async ({ page }) => {
  const item = { key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    fields: [['due', 'date', 'Due date'], ['notes', 'rich_text', 'Notes']].map(([key, type, label]) => ({ key, open: true, properties: [
      { path: '/type', editable: false, value: type },
      { path: '/settings/label', editable: false, value: label },
      { path: '/settings/defaultValue', editable: true },
    ] })) }
  const paragraph = (text: string) => ({ schemaVersion: 1, doc: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text }] },
  ] } })
  let fields = {
    due: { type: 'date', settings: { label: 'Due date', defaultValue: '2026-12-15' } },
    notes: { type: 'rich_text', settings: { label: 'Notes', defaultValue: paragraph('Draft') } },
  }
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64)]
  let writes = 0
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: versions[writes], relationTargets: [], objects: [item], fieldTypes: [['date', 'date'], ['rich_text', 'json']].map(([key, kind]) => ({
        key, instanceOpen: true, composition: { attributes: [{ kind, role: 'value', suffix: '', storage: 'column' }] },
      })),
    } })
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(versions[writes])
    fields = body.objects.Deal.fields
    return route.fulfill({ json: { revision: versions[++writes] } })
  })
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { settings: { label: 'Deals' }, fields } }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('cell', { name: 'Due date', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Due date' })
  const date = dialog.getByRole('textbox', { name: 'Default value' })
  await expect(date).toHaveValue('12/15/2026')
  await expect(dialog.getByRole('button', { name: 'Choose date' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Choose date' }).click()
  await expect(page.getByRole('columnheader').filter({ hasText: /Monday|Sunday/ }).first()).toHaveAccessibleName('Monday')
  await page.keyboard.press('Escape')
  await expect(date).toHaveValue('12/15/2026')
  await date.selectText()
  await date.pressSequentially('12242026')
  await expect(date).toHaveValue('12/24/2026')
  await dialog.getByRole('button', { name: 'Try field' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Due date' })).toHaveValue('12/24/2026')
  await expect(dialog.locator('[data-field-usage=card]')).toHaveCount(0)
  const refresh = page.waitForResponse('**/configuration/export')
  await dialog.getByRole('button', { name: 'Apply changes' }).click()
  await refresh
  expect(writes).toBe(1)
  expect(fields.due.settings.defaultValue).toBe('2026-12-24')
  await page.getByRole('cell', { name: 'Notes', exact: true }).click()
  const notes = page.getByRole('dialog', { name: 'Notes' })
  const editor = notes.getByRole('textbox', { name: 'Default value' })
  await expect(editor).toHaveText('Draft')
  await editor.press('End')
  await editor.pressSequentially(' content')
  await notes.getByRole('button', { name: 'Apply changes' }).click()
  await expect.poll(() => writes).toBe(2)
  await expect(page.getByRole('tab', { name: 'Fields', exact: true, selected: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  expect(fields.due.settings.defaultValue).toBe('2026-12-24')
  expect(fields.notes.settings.defaultValue).toEqual(paragraph('Draft content'))
})

async function searchProfile(page: Page) {
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [] } }))
  const search = page.getByRole('combobox', { name: 'Global search' })
  await search.click()
  await search.fill('Profile')
  await page.getByRole('option', { name: /^Profile.*Personal settings/ }).click()
}

test('search keeps a new object draft until cancellation or successful creation', async ({ page }) => {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }],
  } }))
  await page.goto('/crm/settings/new')
  const name = page.getByRole('textbox', { name: 'Singular name' })
  await name.fill('Deal')
  await page.getByRole('textbox', { name: 'Object key' }).fill('Deal')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save.locator('svg')).toBeVisible()
  await expect(save).toHaveCSS('padding-inline-start', '6px')
  await expect(save).toHaveCSS('padding-inline-end', '15px')
  await searchProfile(page)
  await page.getByRole('alertdialog', { name: 'Leave without saving changes?' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(name).toHaveValue('Deal')
  const { settings } = await saveDeal(page)
  expect(settings.label).toBe('Deal')
  await searchProfile(page)
  await expect(page).toHaveURL('/crm/profile')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('card opening matrix publishes independent settings and restores them on reload', async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  const fieldTypes = [{ key: 'short_text', instanceOpen: true }]
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [], fieldTypes,
  } }))
  await page.goto('/crm/settings/new')
  await page.getByRole('textbox', { name: 'Ключ объекта', exact: true }).fill('Deal')
  await page.getByRole('textbox', { name: 'Название в единственном числе' }).fill('Сделка')
  const matrix = page.getByRole('table', { name: 'Открытие карточки' })
  await expect(matrix).toHaveCSS('caption-side', 'top')
  await expect(matrix.getByRole('row').first()).toHaveCSS('border-bottom-width', '0px')
  await expect(matrix.getByRole('combobox').first()).toHaveCSS('padding-inline-start', '16px')
  await expect(matrix.getByRole('columnheader')).toHaveText(['Напрямую', 'Из связи', 'Из календаря', 'Из канбана'])
  await expect(matrix.getByRole('rowheader')).toHaveText(['Открыть запись', 'Создать запись'])
  const panel = 'Боковая'
  const dialog = 'Модальная'
  const modes = matrix.getByRole('combobox')
  await expect(modes).toHaveText([panel, dialog, dialog, dialog, dialog, dialog, dialog, dialog])
  const changed = [dialog, panel, panel, dialog, panel, panel, dialog, panel]
  for (const [index, label] of changed.entries()) {
    if (index && label === dialog) continue
    await modes.nth(index).click()
    await page.getByRole('option', { name: label }).click()
  }
  const { settings } = await saveDeal(page, { ru: true, fieldTypes })
  expect(settings).toMatchObject({
    openCard: 'dialog', openRelatedCard: 'panel', openCalendarCard: 'panel',
    createCard: 'panel', createRelatedCard: 'panel', createBoardCard: 'panel',
  })
  await page.reload()
  await expect(modes).toHaveText(changed)
  await page.setViewportSize({ width: 390, height: 670 })
  const updated = page.waitForRequest(request => request.url().endsWith('/api/web/admin/metadata') && request.method() === 'POST')
  await matrix.getByRole('combobox', { name: 'Создать запись · Из связи' }).click()
  await page.getByRole('option', { name: dialog }).click()
  expect((await updated).postDataJSON().objects.Deal.settings).toMatchObject({ ...settings, createRelatedCard: 'dialog' })
  await expect(modes).toHaveText([dialog, panel, panel, dialog, panel, dialog, dialog, panel])
})

test('team and contact switches use only selected contact object types independently of the assignee', async ({ page }) => {
  const objects = ['Person', 'Company', 'Private', 'Project'].map(key => ({
    ...savedDealEntry({ settings: { label: key, objectType: key === 'Project' ? 'basic' : 'contact' } }), key,
  }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: ['User', 'Person', 'Company', 'Project'], objects, fieldTypes: [],
  } }))
  await page.goto('/crm/settings/new')
  await page.getByRole('textbox', { name: 'Object key', exact: true }).fill('Deal')
  await page.getByRole('textbox', { name: 'Singular name', exact: true }).fill('Deal')
  const toggle = (name: string) => page.getByRole('switch', { name, exact: true })
  const targets = page.getByRole('combobox', { name: 'Contact objects' })
  await expect(targets).toBeDisabled()
  await expect(toggle('Contact')).toBeEnabled()
  await expect(page.getByRole('heading', { name: 'Relation settings' })).toBeVisible()
  for (const [a, b] of [['Manual creation', 'Create from a relation field'], ['Assignee', 'Team'], ['Contact', 'Contacts']]) {
    const left = await toggle(a).boundingBox()
    const right = await toggle(b).boundingBox()
    expect(left!.y).toBeCloseTo(right!.y, 0)
    expect(left!.x).toBeLessThan(right!.x)
  }
  await toggle('Team').click()
  await expect(toggle('Assignee')).not.toBeChecked()
  await toggle('Contacts').click()
  await expect(targets).toBeEnabled()
  await targets.click()
  await expect(page.getByRole('option')).toHaveCount(2)
  await page.getByRole('option', { name: 'Person' }).click()
  await page.keyboard.press('Escape')
  await toggle('Contacts').click()
  await expect(targets).toBeDisabled()
  await toggle('Contacts').click()
  await expect(toggle('Contact')).not.toBeChecked()
  await toggle('Contact').click()
  const { settings } = await saveDeal(page)
  expect(settings).toMatchObject({ teamEnabled: true, contactEnabled: true, contactsEnabled: true, contactTargets: ['Person'] })
})

test('existing custom fields block only the conflicting switch and disabled links retain their targets', async ({ page }) => {
  const document = { settings: { label: 'Deal', contactsEnabled: false, contactTargets: ['Person'] },
    fields: { contacts: { type: 'parent_many', settings: { hidden: true } }, teamIds: { type: 'short_text' } } }
  const entry = savedDealEntry(document)
  const person = { ...savedDealEntry({ settings: { objectType: 'contact' } }), key: 'Person' }
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: ['User', 'Person'], fieldTypes: [], objects: [person, { ...entry, properties: [
      ...entry.properties, { path: '/settings/teamEnabled', editable: true },
    ] }],
  } }))
  await page.goto('/crm/settings/Deal')
  await expect(page.getByRole('switch', { name: 'Team', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: /Remove.*Person/ })).toHaveCount(0)
  const saved = await saveDeal(page, { change: () => page.getByRole('switch', { name: 'Contacts', exact: true }).click() })
  expect(saved.settings).toMatchObject({ contactsEnabled: true, contactTargets: ['Person'] })
  expect(saved.fields.teamIds).toEqual(document.fields.teamIds)
})

test('ownership and calendar switches are independent and reserve their field keys', async ({ page }) => {
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  const fieldTypes = ['short_text', 'relation', 'relation_many'].map(key => ({ key, instanceOpen: true }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: ['User', 'Group'], objects: [], fieldTypes,
  } }))
  await page.goto('/crm/settings/new')
  const input = (name: string) => page.getByRole('textbox', { name, exact: true })
  await input('Ключ объекта').fill('Deal')
  await input('Название в единственном числе').fill('Сделка')
  const calendar = page.getByRole('switch', { name: 'Календарь', exact: true })
  await calendar.click()
  await expect(calendar).toBeChecked()
  const owner = page.getByRole('switch', { name: 'Ответственный', exact: true })
  const group = page.getByRole('switch', { name: 'Группы доступа', exact: true })
  await owner.click()
  await expect(group).not.toBeChecked()
  await group.click()
  await expect(owner).toBeChecked()
  await page.getByRole('tab', { name: 'Поля', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить поле' }).click()
  const dialog = page.getByRole('dialog', { name: 'Добавить поле' })
  await input('Название поля').fill('Ссылка')
  const apply = dialog.getByRole('button', { name: 'Применить изменения' })
  const invalid = dialog.getByRole('alert').filter({ hasText: 'Недопустимый ключ поля' })
  for (const key of ['assignee', 'assigneeId', 'assigneeName', 'group', 'groupIds', 'groupNames',
    'scheduleStart', 'scheduleEnd', 'scheduleAllDay', 'scheduleDuration', 'scheduleDeadline']) {
    await input('Ключ поля').fill(key)
    await apply.click()
    await expect(invalid).toBeVisible()
    // A previous validation message must not satisfy the next submission.
    await invalid.getByRole('button', { name: 'Скрыть сообщение' }).click()
    await expect(invalid).toHaveCount(0)
  }
  await input('Ключ поля').fill('reference')
  await apply.click()
  await page.getByRole('tab', { name: 'Настройки', exact: true }).click()
  const { settings } = await saveDeal(page, { ru: true, fieldTypes })
  expect(settings).toMatchObject({ assigneeEnabled: true, groupEnabled: true, calendarEnabled: true })
  expect(settings).not.toHaveProperty('scheduleStartField')
  await expect(calendar).toBeChecked()
  await expect(owner).toBeChecked()
  await expect(group).toBeChecked()
  await page.setViewportSize({ width: 390, height: 670 })
  const updated = page.waitForRequest(request => request.url().endsWith('/api/web/admin/metadata') && request.method() === 'POST')
  await owner.click()
  expect((await updated).postDataJSON().objects.Deal.settings).toMatchObject({ assigneeEnabled: false, groupEnabled: true })
})

test('creates the record description only through object settings', async ({ page }) => {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [], fieldTypes: [{ key: 'rich_text', instanceOpen: true,
      composition: { attributes: [{ kind: 'json', role: 'value', suffix: '', storage: 'column' }] } }],
  } }))
  await page.goto('/crm/settings')
  const input = (name: string) => page.getByRole('textbox', { name, exact: true })
  await input('Singular name').fill('Deal')
  await input('Object key').fill('Deal')
  await input('Object description').fill('Help for administrators')
  const description = page.getByRole('switch', { name: 'Description', exact: true })
  await expect(description).not.toBeChecked()
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('button', { name: 'Add field' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add field' })
  await input('Field name').fill('Notes')
  await input('Field key').fill('description')
  const apply = dialog.getByRole('button', { name: 'Apply changes' })
  await apply.click()
  await expect(dialog.getByText(/Enable Description in object settings/)).toBeVisible()
  await input('Field key').fill('notes')
  await apply.click()
  await expect(page.getByRole('button', { name: 'Notes · notes' })).toBeVisible()
  await page.getByRole('tab', { name: 'Settings', exact: true }).click()
  await description.click()
  await expect(description).toBeChecked()
  const { fields, settings } = await saveDeal(page)
  expect(settings.description).toBe('Help for administrators')
  expect(fields.notes.type).toBe('rich_text')
  expect(fields.description).toEqual({ type: 'rich_text', settings: {
    label: 'Description', presentation: { layoutEditor: false },
  } })
  await expect(description).toBeChecked()
  await description.click()
  await expect(description).not.toBeChecked()
})

test('autosaves the primary checklist switch and reuses the same field after hiding it', async ({ page }) => {
  const preparation = { type: 'checklist', settings: { label: 'Preparation', defaultValue: [{ text: 'Call', checked: false }] } }
  let document: Definition = { settings: { label: 'Deal' }, fields: { preparation } }
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]
  let writes = 0
  let release!: () => void
  const firstWrite = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/admin/metadata', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: versions[writes], relationTargets: [], objects: [savedDealEntry(document)],
      fieldTypes: [{ key: 'checklist', instanceOpen: true }],
    } })
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(versions[writes])
    document = body.objects.Deal
    writes++
    if (writes === 1) await firstWrite
    return route.fulfill({ json: { revision: versions[writes] } })
  })
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  const toggle = page.getByRole('switch', { name: 'Checklist', exact: true })
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await toggle.click()
  await expect.poll(() => writes).toBe(1)
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeEnabled()
  expect(document.fields).toEqual({ preparation, checklist: { type: 'checklist', settings: {
    label: 'Checklist', presentation: { layoutEditor: false },
  } } })
  for (const enabled of [false, true]) {
    const refreshed = page.waitForResponse('**/admin/configuration/export')
    await toggle.click()
    if (!enabled) release()
    await refreshed
    await expect(toggle).toBeEnabled()
    await expect(toggle).toBeChecked({ checked: enabled })
    const presentation = { layoutEditor: false, create: enabled, compact: enabled, detail: enabled }
    expect(document.fields).toEqual({ preparation, checklist: { type: 'checklist', settings: { label: 'Checklist', presentation } } })
  }
  expect(writes).toBe(3)
})

test.describe('touch field help', () => {
  test.use({ hasTouch: true })
test('selects a field type from the available options and tries local choices without changing the default', async ({ page }) => {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [],
    fieldTypes: ['short_text', 'enum', 'multi_enum', 'contact', 'multi_contact'].map(key => ({
      key, instanceOpen: true,
      properties: ['description', 'descriptionEnabled', 'defaultValue'].map(name => ({ path: '/settings/' + name, editable: true })),
      composition: { attributes: [{ kind: 'text', role: 'value', suffix: '', storage: 'column' }] },
    })),
  } }))
  await page.goto('/crm/settings')
  const input = (name: string) => page.getByRole('textbox', { name, exact: true })
  const box = (name: string) => page.getByRole('combobox', { name, exact: true })
  await input('Singular name').fill('Deal')
  await input('Plural name').fill('Deals')
  await input('Object key').fill('Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('button', { name: 'Add field' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add field' })
  await input('Field name').fill('Priority')
  await input('Field key').fill('priority')
  await expect(box('Field type')).toHaveJSProperty('tagName', 'BUTTON')
  await box('Field type').click()
  await expect(page.getByRole('option')).toHaveText(['Short text', 'Enum', 'Multienum'])
  await page.getByRole('option', { name: 'Enum', exact: true }).click()
  await expect(box('Field type')).toHaveText('Enum')
  const help = dialog.getByRole('checkbox', { name: 'Description' })
  await expect(input('Description')).toHaveCount(0)
  await help.click()
  const message = ['Delivery priority', '{literal}', ...Array.from({ length: 60 }, (_, i) => 'Information line ' + (i + 1))].join('\n')
  await input('Description').fill(message)
  await help.click()
  await expect(input('Description')).toHaveCount(0)
  await help.click()
  await expect(input('Description')).toHaveValue(message)
  for (const [key, value] of [['normal', 'Normal'], ['high', 'High']]) {
    await dialog.getByRole('textbox', { name: 'Option key' }).last().fill(key)
    const name = dialog.getByRole('textbox', { name: 'Value', exact: true }).last()
    await name.fill(value)
    await name.press('Enter')
  }
  await box('Default value').click()
  await page.getByRole('option', { name: 'Normal' }).click()
  await page.getByRole('button', { name: 'Try field' }).click()
  const info = dialog.locator('[data-field-help=info]').and(page.getByRole('button', { name: 'Delivery priority {literal}' }))
  await expect(info).toHaveAttribute('tabindex', '-1')
  await expect(info).toHaveAttribute('aria-keyshortcuts', 'Shift+F1')
  const priority = box('Priority')
  await expect(priority).toHaveAccessibleDescription(message.replaceAll('\n', ' '))
  await priority.scrollIntoViewIfNeeded()
  const initial = await priority.boundingBox()
  await info.tap()
  const panel = page.getByRole('tooltip')
  await expect(panel).toHaveText(message)
  await expect(panel).toBeInViewport({ ratio: 1 })
  const bounds = (await panel.boundingBox())!
  const session = await page.context().newCDPSession(page)
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height - 10 }
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: bounds.y + 10 }] })
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await session.detach()
  await expect.poll(() => panel.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
  await info.tap()
  await expect(panel).toHaveCount(0)
  await priority.press('Shift+F1')
  await expect(panel).toHaveText(message)
  await expect(priority).toBeFocused()
  await page.keyboard.press('PageDown')
  await expect.poll(() => panel.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
  await page.keyboard.press('End')
  await expect.poll(() => panel.evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(priority).toBeFocused()
  expect(await priority.boundingBox()).toEqual(initial)
  await info.hover()
  await expect(panel).toHaveText(message)
  await panel.hover()
  await page.mouse.wheel(0, 1600)
  await expect.poll(() => panel.evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1)).toBe(true)
  await priority.press('Shift+F1')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await info.click()
  await expect(panel).toHaveText(message)
  await expect(priority).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(priority).toBeFocused()
  await expect(box('Priority')).toContainText('Normal')
  await box('Priority').click()
  await page.getByRole('option', { name: 'High' }).click()
  await expect(box('Priority')).toContainText('High')
  await expect(box('Default value')).toContainText('Normal')
  await expect(page.locator('[data-field-usage=card]')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Apply changes' }).click()
  await expect(page.getByRole('button', { name: 'Priority · priority' })).toBeVisible()
  const { fields } = await saveDeal(page)
  expect(fields.priority).toEqual({ type: 'enum', settings: {
    label: 'Priority', descriptionEnabled: true, description: message, defaultValue: 'normal',
    options: ['Normal', 'High'].map((label, order) => ({
      id: expect.any(String), key: label.toLowerCase(), label, labels: { en: label }, active: true, color: 'neutral', order,
    })),
  } })
})
})

async function relationBuilder(page: Page, objects: Record<string, Definition>) {
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]
  const types = ['relation', 'relation_many', 'parent', 'parent_many'].map(key => ({
    key, instanceOpen: true,
    properties: ['description', 'required', 'hidden', 'protected', 'showInFeed', 'allowCreateRelation', 'editability']
      .map(name => ({ path: '/settings/' + name, editable: true, ...(name === 'editability' &&
        { declaration: { choices: ['editable', 'read_only'] } }) })),
  }))
  let saves = 0
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/admin/configuration/export', route => {
    const [key] = route.request().postDataJSON().objects
    return route.fulfill({ json: { format: 'mpcrm.configuration', version: 1, records: [], objects: { [key]: objects[key] } } })
  })
  await page.route('**/admin/metadata', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      expect(body.revision).toBe(versions[saves])
      Object.assign(objects, body.objects)
      return route.fulfill({ json: { revision: versions[++saves] } })
    }
    return route.fulfill({ json: {
      revision: versions[saves], relationTargets: Object.keys(objects), fieldTypes: [
        ...types, ...(Object.values(objects).some(doc => Object.values(doc.fields!).some(f => f.type === 'short_text')) ?
          [{ key: 'short_text', instanceOpen: true,
            composition: { attributes: [{ suffix: '', storage: 'column', role: 'value', kind: 'text' }] } }] : []),
      ],
      objects: Object.entries(objects).map(([key, doc]) => ({
        key, open: true, instance: true, addFields: true, addRelations: true,
        properties: Object.entries(doc.settings!).map(([name, value]) => ({ path: '/settings/' + name, editable: true, value })),
        fields: Object.entries(doc.fields!).map(([key, field]) => ({
          key, open: true, properties: [
            { path: '/type', editable: false, value: field.type },
            { path: '/settings/label', editable: true, value: field.settings?.label },
            { path: '/relation', editable: true, value: doc.relations?.[key] },
            { path: '/settings/allowCreateRelation', editable: true, value: field.settings?.allowCreateRelation },
            { path: '/settings/toggleCreateWhen', editable: true, value: field.settings?.toggleCreateWhen },
            ...(field.type === 'short_text' ? [
              { path: '/settings/defaultValue', editable: true },
              { path: '/settings/formula', editable: true },
            ] : []),
            { path: '/settings/required', editable: true },
            { path: '/settings/visible', editable: true },
            { path: '/settings/hidden', editable: true },
            { path: '/settings/editability', editable: true, declaration: { choices: ['editable', 'read_only', 'api_only'] } },
            { path: '/settings/rules', editable: true, declaration: { shape: { properties: { visible: {}, required: {}, editable: {}, validation: {} } } } },
            { path: '/settings/filters', editable: true },
          ],
        })),
      })),
    } })
  })
  await page.route('**/records/*/schema', route => route.fulfill({ json: {
    object: route.request().url().split('/').at(-2), revision: versions[saves], maxHops: 1, fields: {
      manager: { type: 'relation', relation: 'one', targets: ['Contact'], create: true, update: true, multiple: false,
        settings: { label: 'Менеджер' }, attributes: [{ key: 'managerId', role: 'id', kind: 'uuid', sortable: false, operators: ['has'] }] },
      name: { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'Название' },
        attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true, operators: ['isNull'] }] },
    },
  } }))
  const dialog = page.getByRole('dialog', { name: /^(Добавить|Изменить) связь$/ })
  const left = dialog.getByRole('region', { name: 'Текущий объект' })
  const right = dialog.getByRole('region', { name: 'Целевой объект' })
  const middle = dialog.getByRole('region', { name: 'Связь', exact: true })
  const key = 'Ключ поля'
  const name = 'Название поля'
  const cascade = 'Каскадное удаление'
  const creation = 'Разрешить создание'
  const apply = dialog.getByRole('button', { name: 'Применить изменения' })
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  return { dialog, left, right, middle, key, name, cascade, creation, apply, save, saves: () => saves }
}

test('published conditions follow unsaved required changes in English', async ({ page }) => {
  const duplicateKeys: string[] = []
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes('same key')) duplicateKeys.push(message.text())
  })
  await relationBuilder(page, { Invoice: { settings: { label: 'Invoice', pluralLabel: 'Invoices' },
    fields: { memo: { type: 'short_text', settings: { label: 'Memo' } } } } })
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'en' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.goto('/crm/settings/Invoice')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('cell', { name: 'Memo', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Memo' })
  await expect(dialog.getByRole('textbox', { name: 'Default value' })).toBeVisible()
  expect(duplicateKeys).toEqual([])
  const conditions = dialog.getByRole('button', { name: 'Conditions and validation' })
  await conditions.click()
  await expect(dialog.getByRole('heading', { name: 'Saving prohibited if' })).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Hidden if' })).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Read-only if' })).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Required if' })).toBeVisible()
  const visible = dialog.getByRole('switch', { name: 'Visible by default' })
  await visible.click({ timeout: 3000 })
  await expect(dialog.getByRole('heading', { name: 'Visible if' })).toBeVisible()
  const hidden = dialog.getByRole('switch', { name: 'Hidden globally' })
  await hidden.click()
  await expect(visible).toBeDisabled()
  await expect(dialog.getByText('Hidden takes priority over this rule.')).toHaveCount(0)
  await hidden.click()
  await visible.click()
  await expect(dialog.getByRole('heading', { name: 'Hidden if' })).toBeVisible()
  const readOnly = dialog.getByRole('switch', { name: 'Read-only', exact: true })
  const api = dialog.getByRole('switch', { name: 'API only', exact: true })
  await readOnly.click({ timeout: 2500 })
  await expect(dialog.getByRole('heading', { name: 'Editable if' })).toBeVisible()
  await expect(api).toBeDisabled()
  await readOnly.click()
  await api.click()
  await expect(readOnly).toBeDisabled()
  await expect(readOnly).not.toBeChecked()
  await expect(dialog.getByRole('heading', { name: 'Read-only if' })).toBeVisible()
  await api.click()
  await expect(readOnly).toBeEnabled()
  const required = dialog.getByRole('switch', { name: 'Required', exact: true })
  await required.click()
  await expect(dialog.getByRole('heading', { name: 'Optional if' })).toBeVisible()
  await required.click()
  await expect(dialog.getByRole('heading', { name: 'Required if' })).toBeVisible()
  await conditions.click()
  expect(duplicateKeys).toEqual([])
})

test('configures a relation from both objects, retaining manual captions and endpoint settings', async ({ page }) => {
  const settings = (label: string, pluralLabel: string) => ({
    label, pluralLabel, translations: { ru: { label, pluralLabel } },
  })
  const objects: Record<string, Definition> = {
    Invoice: { settings: settings('Счёт', 'Счета'), fields: { contact: { type: 'short_text' } } },
    Contact: { settings: settings('Контакт', 'Контакты'), fields: { code: { type: 'integer' } } },
  }
  const { dialog, left, right, middle, key, name, cascade, creation, apply, save, saves } = await relationBuilder(page, objects)
  await page.goto('/crm/settings/Invoice')
  await page.getByRole('tab', { name: 'Связи', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить связь' }).click()
  await dialog.getByRole('combobox', { name: 'Связанный объект' }).click()
  await page.getByRole('option', { name: 'Контакты', exact: true }).click()
  await expect(left.getByRole('textbox', { name: key })).toHaveValue('contact2')
  await expect(left.getByRole('textbox', { name })).toHaveValue('Контакт')
  await expect(right.getByRole('textbox', { name: key })).toHaveValue('invoices')
  await expect(right.getByRole('textbox', { name })).toHaveValue('Счета')
  expect((await dialog.boundingBox())!.width).toBe(1008)
  expect((await left.boundingBox())!.x).toBeLessThan((await middle.boundingBox())!.x)
  expect((await middle.boundingBox())!.x).toBeLessThan((await right.boundingBox())!.x)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await right.getByRole('textbox', { name }).fill('Документы')
  await dialog.getByRole('combobox', { name: 'Тип связи' }).click()
  await page.getByRole('option', { name: 'Многие ко многим' }).click()
  await expect(right.getByRole('textbox', { name })).toHaveValue('Документы')
  await expect(left.getByRole('textbox', { name: key })).toHaveValue('contacts')
  await expect(left.getByRole('textbox', { name })).toHaveValue('Контакты')
  await expect(left.getByRole('switch', { name: creation })).toBeChecked()
  await left.getByRole('switch', { name: creation }).click()
  await expect(right.getByRole('switch', { name: creation })).toBeChecked()
  await expect(left.getByRole('switch', { name: cascade })).not.toBeChecked()
  const hint = 'Отправлять эту запись в корзину, если удалена последняя связанная запись в этом поле.'
  await expect(dialog.getByText(hint)).toHaveCount(0)
  await left.getByRole('button', { name: hint }).hover()
  await expect(page.getByRole('tooltip')).toHaveText(hint)
  await right.getByRole('switch', { name: cascade }).hover()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await right.getByRole('switch', { name: cascade }).press('Tab')
  await expect(right.getByRole('button', { name: hint })).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveText(hint)
  await left.getByRole('switch', { name: cascade }).click()
  await expect(right.getByRole('switch', { name: cascade })).not.toBeChecked()
  await apply.click()
  await expect(save).toHaveCount(0)
  await expect(page.getByRole('cell', { name: 'Контакты', exact: true })).toBeVisible()
  expect(saves()).toBe(1)
  await page.getByRole('cell', { name: 'Контакты', exact: true }).click()
  await expect(right.getByRole('textbox', { name })).toHaveValue('Документы')
  await right.getByRole('textbox', { name }).fill('Отмена')
  await page.mouse.click(12, 12)
  await expect(right.getByRole('textbox', { name })).toHaveValue('Отмена')
  await page.keyboard.press('Escape')
  await expect(right.getByRole('textbox', { name })).toHaveValue('Отмена')
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click()
  await page.getByRole('alertdialog', { name: 'Сохранить изменения?' }).getByRole('button', { name: 'Нет' }).click()
  await expect(dialog).toHaveCount(0)
  expect(saves()).toBe(1)
  expect(objects.Invoice.relations).toEqual({ contacts: { targets: ['Contact'], cascadeDelete: true } })
  expect(objects.Invoice.fields?.contacts.settings?.allowCreateRelation).toBeUndefined()
  expect(objects.Contact.relations).toEqual({ invoices: { targets: ['Invoice'], inverseOf: 'contacts' } })
  expect(objects.Contact.fields).toEqual({ code: { type: 'integer' },
    invoices: { type: 'relation_many', settings: { label: 'Документы', allowCreateRelation: false } } })
  await page.goto('/crm/settings/Contact')
  await page.getByRole('tab', { name: 'Связи', exact: true }).click()
  await page.getByRole('cell', { name: 'Документы', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Условия и проверка' })).toHaveCount(0)
  await expect(left.getByRole('heading', { name: 'Контакты' })).toBeVisible()
  await expect(right.getByRole('heading', { name: 'Счета' })).toBeVisible()
  await expect(left.getByRole('switch', { name: creation })).toBeChecked()
  await expect(right.getByRole('switch', { name: creation })).not.toBeChecked()
  await right.getByRole('switch', { name: creation }).click()
  await left.getByRole('switch', { name: creation }).click()
  await expect(right.getByRole('switch', { name: cascade })).toBeChecked()
  await expect(dialog.getByRole('textbox', { name: key })).toHaveCount(0)
  await right.getByRole('switch', { name: cascade }).click()
  await left.getByRole('switch', { name: cascade }).click()
  await right.getByRole('textbox', { name }).fill('Получатели')
  await page.setViewportSize({ width: 390, height: 720 })
  await expect.poll(async () => (await middle.boundingBox())!.y < (await left.boundingBox())!.y).toBe(true)
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await apply.click()
  await expect(save).toHaveCount(0)
  await expect.poll(saves).toBe(2)
  expect(objects.Contact.relations).toEqual({ invoices: { targets: ['Invoice'], inverseOf: 'contacts', cascadeDelete: true } })
  expect(objects.Invoice.relations).toEqual({ contacts: { targets: ['Contact'], cascadeDelete: false } })
  expect(objects.Invoice.settings?.translations).toMatchObject({ ru: { fields: { contacts: 'Получатели' } } })
  expect(objects.Invoice.fields?.contacts.settings?.allowCreateRelation).toBe(false)
  expect(objects.Contact.fields?.invoices.settings?.allowCreateRelation).toBe(true)
  const predicate = [{ field: 'name', op: 'isNull' }]
  const rules = { visible: predicate, validation: { invalidWhen: predicate, message: 'Укажите название' } }
  const filters = { Contact: predicate }
  Object.assign(objects.Invoice.fields!.contacts.settings!, { rules, filters, toggleCreateWhen: predicate })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/crm/settings/Invoice')
  await page.getByRole('tab', { name: 'Поля', exact: true }).click()
  await page.getByRole('cell', { name: 'Получатели', exact: true }).click()
  const field = page.getByRole('dialog', { name: 'Получатели' })
  await expect(field.getByRole('switch', { name: creation })).not.toBeChecked()
  await expect(field.getByRole('heading', { name: 'Создание разрешено, если' })).toBeVisible()
  await field.getByRole('switch', { name: creation }).click()
  await expect(field.getByRole('heading', { name: 'Создание запрещено, если' })).toBeVisible()
  await field.getByRole('button', { name: 'Условия и проверка' }).click()
  await expect(field.getByRole('heading', { name: 'Скрыто, если' })).toBeVisible()
  await expect(field.getByRole('heading', { name: 'Сохранение запрещено, если' })).toBeVisible()
  await expect(field.getByRole('heading', { name: 'Только чтение, если' })).toBeVisible()
  const required = field.getByRole('switch', { name: 'Обязательное поле' })
  await expect(field.getByRole('heading', { name: 'Обязательное, если', exact: true })).toBeVisible()
  await required.click()
  await expect(field.getByRole('heading', { name: 'Не обязательное, если' })).toBeVisible()
  await required.click()
  await expect(field.getByRole('heading', { name: 'Обязательное, если', exact: true })).toBeVisible()
  await expect(field.getByRole('heading', { name: 'Доступные записи для связи · Contact' })).toBeVisible()
  await field.getByRole('combobox', { name: 'Связь текущей карточки' }).first().click()
  await page.getByRole('option', { name: 'Менеджер' }).click()
  await expect(field.getByRole('combobox', { name: 'Сравнивать с' })).toHaveText('Выбираемая запись')
  await expect(field.getByRole('combobox', { name: 'Contact', exact: true })).toHaveCount(0)
  await field.getByRole('textbox', { name: 'Сообщение об ошибке' }).fill('Заполните название')
  await field.getByRole('button', { name: 'Применить изменения' }).click()
  await expect.poll(saves).toBe(3)
  expect(objects.Invoice.fields?.contacts.settings).toMatchObject({
    filters: { Contact: [...predicate, { op: 'matchesAllLinks', field: '$self', value: { source: 'manager' } }] },
    allowCreateRelation: true, toggleCreateWhen: predicate, rules: { visible: predicate, validation: { invalidWhen: predicate, message: 'Заполните название' } },
  })
})

async function enablePolymorphicCreation(page: Page) {
  const parent = (key: string, label: string): Definition => ({
    settings: { label }, fields: { [key]: { type: 'relation_many', settings: { label: 'Позиции', allowCreateRelation: false } } },
    relations: { [key]: { targets: ['Item'], inverseOf: 'owner' } },
  })
  const objects: Record<string, Definition> = {
    Order: parent('lines', 'Заказ'), Project: parent('items', 'Проект'),
    Item: { settings: { label: 'Позиция', pluralLabel: 'Позиции' },
      fields: { owner: { type: 'parent', settings: { label: 'Родитель', allowCreateRelation: false } } },
      relations: { owner: { targets: ['Order', 'Project'] } } },
  }
  const { dialog, left, creation, cascade, apply, saves } = await relationBuilder(page, objects)
  const create = left.getByRole('switch', { name: creation })
  const remove = left.getByRole('switch', { name: cascade })
  async function open(object: 'Item' | 'Order' | 'Project') {
    await page.goto('/crm/settings/' + object)
    await page.getByRole('tab', { name: 'Связи', exact: true }).click()
    await page.getByRole('cell', { name: object === 'Item' ? 'Родитель' : 'Позиции', exact: true }).click()
    await expect(create).toBeVisible()
    await expect(dialog.getByRole('switch', { name: creation })).toHaveCount(2)
    await expect(dialog.getByRole('switch', { name: cascade })).toHaveCount(1)
  }
  await open('Project')
  await expect(create).not.toBeChecked()
  await create.click()
  await apply.click()
  await expect.poll(saves).toBe(1)
  expect(objects.Item.fields?.owner.settings).toMatchObject({ allowCreateRelation: true })
  expect(objects.Project.fields?.items.settings?.allowCreateRelation).toBe(false)
  return { open, create, remove, apply, saves, objects }
}

test('configures polymorphic creation once for all targets', async ({ page }) => {
  const { open, create } = await enablePolymorphicCreation(page)
  await open('Order')
  await expect(create).toBeChecked()
  await open('Project')
  await expect(create).toBeChecked()
})

test('keeps reverse creation and cascade independent of polymorphic creation', async ({ page }) => {
  const { open, create, remove, apply, saves, objects } = await enablePolymorphicCreation(page)
  await open('Item')
  await expect(create).not.toBeChecked()
  await expect(remove).not.toBeChecked()
  await create.click()
  await remove.click()
  await apply.click()
  await expect.poll(saves).toBe(2)
  expect(objects.Order.fields?.lines.settings?.allowCreateRelation).toBe(true)
  expect(objects.Item.relations?.owner).toEqual({ targets: ['Order', 'Project'], cascadeDelete: true })
  await open('Item')
  await expect(create).toBeChecked()
  await expect(remove).toBeChecked()
  await create.click()
  await remove.click()
  await apply.click()
  await expect.poll(saves).toBe(3)
  expect(objects.Order.fields?.lines.settings?.allowCreateRelation).toBe(false)
  expect(objects.Item.relations?.owner).toEqual({ targets: ['Order', 'Project'], cascadeDelete: false })
  expect(objects.Item.fields?.owner.settings?.allowCreateRelation).toBe(true)
})

async function newLocaleField(page: Page, fieldType: Manager['fieldTypes'][number], values: Record<string, unknown>) {
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values },
    personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: { locale: 'ru' } }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }, fieldType],
    objects: [{ key: 'Deal', instance: true, open: true, addFields: true, addRelations: true, fields: [] }],
  } }))
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { fields: {} } }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Поля', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить поле' }).click()
  const dialog = page.getByRole('dialog', { name: 'Добавить поле' })
  await dialog.getByRole('combobox', { name: 'Тип поля' }).click()
  return dialog
}

for (const limited of [false, true]) test('phone fields save a region with ' + (limited ? 'selected regions' : 'the full catalog'), async ({ page }) => {
  const phone = { key: 'phone', instanceOpen: true,
    properties: [{ path: '/settings/defaultValue', editable: true }, { path: '/settings/defaultCountry', editable: true }],
    composition: { component: 'phone', attributes: [{ suffix: '', storage: 'column', role: 'value', kind: 'text' }] } }
  const dialog = await newLocaleField(page, phone, { availableCountries: limited ? ['RU', 'KZ'] : [], defaultCountry: 'RU' })
  await page.getByRole('option', { name: /^Телефон/ }).click()
  const country = dialog.getByRole('combobox', { name: 'Страна', exact: true })
  await expect(country).toHaveAccessibleDescription('Россия +7')
  const region = dialog.getByRole('combobox', { name: 'Регион по умолчанию' })
  await region.click()
  await expect(page.getByRole('option', { name: 'Германия +49' })).toHaveCount(limited ? 0 : 1)
  await page.getByRole('option', { name: 'Казахстан +7' }).click()
  await expect(country).toHaveAccessibleDescription('Казахстан +7')
  await country.click()
  await expect(page.getByRole('option', { name: 'Россия +7' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Германия +49' })).toHaveCount(limited ? 0 : 1)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await dialog.getByRole('textbox', { name: 'Название поля' }).fill('Мобильный')
  await dialog.getByRole('textbox', { name: 'Ключ поля' }).fill('mobile')
  const saved = await saveDeal(page, { ru: true, tab: 'Поля', fieldTypes: [phone],
    change: () => dialog.getByRole('button', { name: 'Применить изменения' }).click() })
  expect(saved.fields.mobile).toEqual({ type: 'phone', settings: { label: 'Мобильный', defaultCountry: 'KZ' } })
})

for (const limited of [false, true]) test('currency fields save defaults with ' + (limited ? 'selected currencies' : 'the full catalog'), async ({ page }) => {
  const currency = { key: 'currency', instanceOpen: true,
    properties: [{ path: '/settings/defaultValue', editable: true }, { path: '/settings/currency', editable: true },
      { path: '/settings/defaultCurrency', editable: true }],
    composition: { component: 'currency', attributes: [
      { suffix: 'Value', storage: 'column', role: 'value', kind: 'decimal' },
      { suffix: 'Currency', storage: 'column', role: 'currency', kind: 'text' },
    ] } }
  const dialog = await newLocaleField(page, currency, limited ? { availableCurrencies: ['EUR', 'KZT'], defaultCurrency: 'EUR' } : {})
  await page.getByRole('option', { name: /^Валюта/ }).click()
  const unit = dialog.getByRole('combobox', { name: 'Валюта', exact: true })
  await expect(unit).toHaveText(limited ? '€' : '')
  const fixed = dialog.getByRole('combobox', { name: 'Фиксированная валюта' })
  await fixed.click()
  await expect(page.getByRole('option', { name: /USD/ })).toHaveCount(limited ? 0 : 1)
  await fixed.press('Escape')
  const preferred = dialog.getByRole('combobox', { name: 'Валюта по умолчанию' })
  await preferred.click()
  await expect(page.getByRole('option', { name: /USD/ })).toHaveCount(limited ? 0 : 1)
  if (limited) {
    await page.getByRole('option', { name: /KZT/ }).click()
    await expect(unit).toHaveAccessibleDescription(/KZT/)
  } else await preferred.press('Escape')
  await dialog.getByRole('textbox', { name: 'Название поля' }).fill('Сумма')
  await dialog.getByRole('textbox', { name: 'Ключ поля' }).fill('amount')
  await unit.click()
  await expect(page.getByRole('option', { name: /USD/ })).toHaveCount(limited ? 0 : 1)
  await page.getByRole('option', { name: /EUR/ }).click()
  await dialog.getByRole('textbox', { name: 'Значение по умолчанию' }).fill('12,70')
  const saved = await saveDeal(page, { ru: true, tab: 'Поля', fieldTypes: [currency],
    change: () => dialog.getByRole('button', { name: 'Применить изменения' }).click() })
  expect(saved.fields.amount).toEqual({ type: 'currency',
    settings: { label: 'Сумма', ...(limited && { defaultCurrency: 'KZT' }), defaultValue: { value: '12.70', currency: 'EUR' } } })
  await page.getByRole('cell', { name: 'Сумма', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Значение по умолчанию' })).toHaveValue('12.70')
  await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Валюта', exact: true })).toHaveText('€')
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(release => { resolve = release })
  return { promise, resolve }
}

test('object switches stay editable and keep the latest choices through slow publication and refresh', async ({ page }) => {
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]
  const presentation = { create: true, detail: true, compact: true }
  let source: Definition = {
    settings: { label: 'Deal', priorityField: 'priority', priorityEnabled: true, calendarEnabled: true },
    fields: {
      description: { type: 'rich_text', settings: { presentation } },
      checklist: { type: 'checklist', settings: { presentation } },
    },
  }
  const posted: { revision: string; objects: { Deal: Definition } }[] = []
  const first = gate()
  const reading = gate()
  const refresh = gate()
  const last = gate()
  await page.route('**/api/web/admin/metadata', async route => {
    if (route.request().method() === 'GET') {
      const json = { revision: versions[posted.length], relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)] }
      if (posted.length === 2) {
        reading.resolve()
        await refresh.promise
      }
      return route.fulfill({ json })
    }
    const body = route.request().postDataJSON()
    posted.push(body)
    if (posted.length === 1) await first.promise
    if (posted.length === 3) await last.promise
    source = body.objects.Deal
    return route.fulfill({ json: { revision: versions[posted.length] } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  const toggle = (name: string) => page.getByRole('switch', { name, exact: true })
  const saved = page.getByText('Changes saved', { exact: true })
  await toggle('Description').click()
  await expect.poll(() => posted.length, { timeout: 500, intervals: [10, 30, 50] }).toBe(1)
  await toggle('Checklist').click()
  await toggle('Description').click()
  await toggle('Description').click()
  first.resolve()
  await reading.promise
  await toggle('Priority').click()
  await toggle('Calendar').click()
  const focused = await toggle('Calendar').elementHandle()
  refresh.resolve()
  await expect.poll(() => posted.length).toBe(3)
  await expect(saved).toHaveCount(0)
  last.resolve()
  await expect(saved).toHaveCount(1)
  expect(await focused.evaluate(node => node === document.activeElement)).toBe(true)
  expect(posted.map(post => post.revision)).toEqual(versions.slice(0, 3))
  await page.reload()
  for (const name of ['Description', 'Checklist', 'Priority', 'Calendar']) {
    await expect(toggle(name)).toBeVisible()
    await expect(toggle(name)).not.toBeChecked()
  }
})

test('object autosave reports a failed write with a retry and one confirmed result in the work area', async ({ page }) => {
  let source: Definition = { settings: { label: 'Deal', showNavigation: true } }
  let attempts = 0
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: attempts ? 'b'.repeat(64) : revision, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
    } })
    if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'metadata_unavailable' } })
    source = route.request().postDataJSON().objects.Deal
    return route.fulfill({ json: { revision: 'b'.repeat(64) } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  const toggle = page.getByRole('switch', { name: 'Show in navigation' })
  const area = page.getByTestId('work-area')
  await toggle.click()
  const error = area.getByRole('alert')
  const success = area.getByRole('status').filter({ hasText: 'Changes saved' })
  async function checkNotice(tone: 'error' | 'success') {
    const notice = tone === 'error' ? error : success
    await expect(notice).toHaveCount(1)
    const icon = notice.locator('svg').first()
    await expect(icon).toBeVisible()
    const workspace = (await area.boundingBox())!
    const box = (await notice.boundingBox())!
    expect(Math.abs(workspace.x + workspace.width / 2 - box.x - box.width / 2)).toBeLessThan(2)
    expect(box.y - workspace.y).toBeLessThan(45)
    const surface = await resolvedColor(notice, 'var(--card)')
    const text = await resolvedColor(notice, tone === 'error' ? 'var(--destructive)' : 'var(--card-foreground)')
    await expect(notice).toHaveCSS('background-color', surface)
    await expect(notice).toHaveCSS('color', text)
    const [red, green, , alpha] = await icon.evaluate(node => {
      const ctx = document.createElement('canvas').getContext('2d')!
      ctx.fillStyle = getComputedStyle(node).color
      ctx.fillRect(0, 0, 1, 1)
      return [...ctx.getImageData(0, 0, 1, 1).data]
    })
    expect(alpha).toBe(255)
    expect(tone === 'success' ? green - red : red - green).toBeGreaterThan(10)
  }
  await checkNotice('error')
  await expect(toggle).not.toBeChecked()
  await expect(success).toHaveCount(0)
  await error.getByRole('button', { name: 'Retry' }).click()
  await checkNotice('success')
  await expect(error).toHaveCount(0)
  expect(source.settings?.showNavigation).toBe(false)
})

test('approving a delayed migration only acknowledges the object name submitted with it', async ({ page }) => {
  let source: Definition = { settings: { label: 'Deal' }, fields: {
    total: { type: 'expression', settings: { materialized: true, expressionTemplate: { source: '{price}' } } },
  } }
  const delayed = gate()
  const names: string[] = []
  let current = revision
  const params = { from: 'decimal', to: 'text', irreversible: true }
  await page.route('**/api/web/admin/metadata', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: current, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
    } })
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(current)
    names.push(body.objects.Deal.settings.label)
    if (names.length === 1) {
      await delayed.promise
      return route.fulfill({ status: 400, json: { error: 'invalid_metadata_change', issues: [{
        object: 'Deal', field: 'total', code: 'migration_required', path: '/fields/total/settings', params,
      }] } })
    }
    if (names.length === 2) expect(body.retypes).toEqual([{ object: 'Deal', field: 'total', ...params }])
    else expect(body.retypes).toBeUndefined()
    current = (names.length === 2 ? 'b' : 'c').repeat(64)
    source = body.objects.Deal
    return route.fulfill({ json: { revision: current } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  const name = page.getByRole('textbox', { name: 'Singular name' })
  await name.fill('Sale')
  await expect.poll(() => names).toEqual(['Sale'])
  await name.fill('Purchase')
  delayed.resolve()
  await page.getByRole('button', { name: 'Archive previous values and publish' }).click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  expect(names).toEqual(['Sale', 'Sale', 'Purchase'])
  await page.reload()
  await expect(name).toHaveValue('Purchase')
})

test('cancelling a stored type change leaves a reviewable draft with retry and discard', async ({ page }) => {
  const source = { settings: { label: 'Deal' }, fields: {
    total: { type: 'expression', settings: { materialized: true, expressionTemplate: { source: '{price}' } } },
  } }
  let requests = 0
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
    } })
    expect(route.request().postDataJSON().retypes).toBeUndefined()
    requests++
    return route.fulfill({ status: 400, json: { error: 'invalid_metadata_change', issues: [{
      object: 'Deal', field: 'total', code: 'migration_required', path: '/fields/total/settings',
      params: { from: 'decimal', to: 'text', irreversible: true },
    }] } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  const name = page.getByRole('textbox', { name: 'Singular name' })
  await name.fill('Sale')
  const confirmation = page.getByRole('alertdialog', { name: 'Change stored result type?' })
  const cancel = confirmation.getByRole('button', { name: 'Cancel' })
  await cancel.click()
  const failure = page.getByRole('alert')
  await expect(failure).toContainText('requires a data migration')
  await expect(name).toHaveValue('Sale')
  expect(requests).toBe(1)
  await failure.getByRole('button', { name: 'Retry' }).click()
  await cancel.click()
  expect(requests).toBe(2)
  await failure.getByRole('button', { name: 'Refresh' }).click()
  await page.getByRole('alertdialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Yes' }).click()
  await expect(name).toHaveValue('Deal')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
  await expect(page).toHaveURL('/crm/profile')
})

for (const again of [false, true]) {
  test('a name edited during a conflict retry needs review against the concurrently accepted name' +
    (again ? ' after a second stale response' : ''), async ({ page }) => {
    let source: Definition = { settings: { label: 'Deal', historyEnabled: true, showNavigation: true } }
    let version = 0
    const current = () => version.toString(16).padStart(64, '0')
    const delayed = gate()
    const stale = gate()
    let retrying = false
    const writes: Definition[] = []
    await page.route('**/api/web/admin/metadata', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: {
        revision: current(), relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
      } })
      const post = route.request().postDataJSON()
      if (again && version === 2) {
        retrying = true
        source = { ...source, settings: { ...source.settings, description: 'External update' } }
        version++
        await stale.promise
      }
      if (post.revision !== current()) return route.fulfill({ status: 409, json: { error: 'metadata_revision_conflict' } })
      writes.push(post.objects.Deal)
      if (writes.length === 1) await delayed.promise
      source = post.objects.Deal
      version++
      return route.fulfill({ json: { revision: current() } })
    })
    await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
      format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
    } }))
    await page.goto('/crm/settings/Deal')
    const name = page.getByRole('textbox', { name: 'Singular name' })
    await expect(name).toHaveValue('Deal')
    source = { settings: { label: 'Sale', historyEnabled: true, showNavigation: true } }
    version++
    await page.getByRole('switch', { name: 'History' }).click()
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0].settings).toMatchObject({ label: 'Sale', historyEnabled: false })
    if (again) {
      await page.getByRole('switch', { name: 'Show in navigation' }).click()
      delayed.resolve()
      await expect.poll(() => retrying).toBe(true)
    }
    await name.fill('Purchase')
    delayed.resolve()
    stale.resolve()
    const conflict = page.getByRole('dialog')
    await expect(conflict).toContainText('Sale')
    await expect(conflict).toContainText('Purchase')
    await expect(page.getByRole('textbox', { name: 'Singular name', includeHidden: true })).toHaveValue('Purchase')
    expect(writes).toHaveLength(1)
    await conflict.getByRole('button', { name: 'Replace with mine' }).click()
    await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
    expect(writes).toHaveLength(2)
    expect(source.settings).toMatchObject({ label: 'Purchase', historyEnabled: false })
    if (again) expect(source.settings).toMatchObject({ showNavigation: false, description: 'External update' })
  })
}

test('two object editors merge independent choices and require review before replacing a concurrent name', async ({ page, iam, browser, baseURL }) => {
  iam.canManageTheme = true
  // Independent sessions must not exchange the first publication via BroadcastChannel.
  await using context = await browser.newContext({ baseURL })
  const other = await context.newPage()
  await iam.attach(other)
  await routeLive(other, ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))))
  let source: Definition = { settings: { label: 'Deal', showNavigation: true, historyEnabled: true } }
  let version = 0
  let stale = 0
  const current = () => version.toString(16).padStart(64, '0')
  for (const tab of [page, other]) {
    await tab.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
    await tab.route('**/api/web/admin/metadata', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: {
        revision: current(), relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
      } })
      const post = route.request().postDataJSON()
      if (post.revision !== current()) {
        stale++
        return route.fulfill({ status: 409, json: { error: 'metadata_revision_conflict' } })
      }
      version++
      source = post.objects.Deal
      return route.fulfill({ json: { revision: current() } })
    })
    await tab.route('**/admin/configuration/export', route => route.fulfill({ json: {
      format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
    } }))
    await tab.goto('/crm/settings/Deal')
    await expect(tab.getByRole('textbox', { name: 'Singular name' })).toHaveValue('Deal')
  }
  await page.getByRole('switch', { name: 'History' }).click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await other.getByRole('switch', { name: 'Show in navigation' }).click()
  await expect(other.getByText('Changes saved', { exact: true })).toBeVisible()
  expect(stale).toBe(1)
  expect(source.settings).toMatchObject({ historyEnabled: false, showNavigation: false })
  await expect(other.getByRole('switch', { name: 'History' })).not.toBeChecked()
  await other.getByRole('textbox', { name: 'Singular name' }).fill('Sale')
  await expect.poll(() => source.settings?.label).toBe('Sale')
  const name = page.getByRole('textbox', { name: 'Singular name' })
  await name.fill('Purchase')
  const conflict = page.getByRole('dialog')
  await expect(conflict).toContainText('Sale')
  await expect(conflict).toContainText('Purchase')
  await conflict.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(name).toHaveValue('Purchase')
  await expect(page.getByText('Changes saved', { exact: true })).toHaveCount(0)
  expect(source.settings?.label).toBe('Sale')
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click()
  await expect(conflict).toContainText('Sale')
  await other.getByRole('textbox', { name: 'Singular name' }).fill('New deal')
  await expect.poll(() => source.settings?.label).toBe('New deal')
  await conflict.getByRole('button', { name: 'Replace with mine' }).click()
  await expect(conflict).toContainText('New deal')
  await expect(conflict).toContainText('Purchase')
  await conflict.getByRole('button', { name: 'Replace with mine' }).click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  expect(source.settings).toEqual({ label: 'Purchase', historyEnabled: false, showNavigation: false })
  await other.reload()
  await expect(other.getByRole('textbox', { name: 'Singular name' })).toHaveValue('Purchase')
})

test('a slow field refresh preserves the scrolled list and the next field dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 520 })
  let source: Definition = { settings: { label: 'Deal' }, fields: Object.fromEntries(Array.from({ length: 20 }, (_, n) =>
    ['line' + n, { type: 'short_text', settings: { label: 'Line ' + n } }])) }
  let writes = 0
  const delayed = gate()
  const opened = gate()
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64)]
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: versions[writes], relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source)],
    } })
    const post = route.request().postDataJSON()
    expect(post.revision).toBe(versions[writes])
    source = post.objects.Deal
    return route.fulfill({ json: { revision: versions[++writes] } })
  })
  await page.route('**/admin/configuration/export', async route => {
    const json = { format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [] }
    if (writes === 1) {
      opened.resolve()
      await delayed.promise
    }
    await route.fulfill({ json })
  })
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  const cell = (name: string) => page.getByRole('cell', { name, exact: true })
  await cell('Line 14').click()
  const input = page.getByRole('textbox', { name: 'Field name' })
  const apply = page.getByRole('button', { name: 'Apply changes' })
  await input.fill('Reference')
  await apply.click()
  await opened.promise
  const row = await cell('Line 15').elementHandle()
  await cell('Line 15').click()
  await input.fill('Location')
  const position = await row.boundingBox()
  expect(position).not.toBeNull()
  const refreshed = page.waitForResponse('**/admin/configuration/export')
  delayed.resolve()
  await refreshed
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Location')
  expect(await row.boundingBox()).toEqual(position)
  expect(writes).toBe(1)
  await apply.click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await expect(cell('Reference')).toBeVisible()
  await expect(cell('Location')).toBeVisible()
  expect(source.fields?.line14.settings?.label).toBe('Reference')
  expect(source.fields?.line15.settings?.label).toBe('Location')
})

async function editDeal(page: Page, ...responses: (ReturnType<typeof gate> & { fail?: boolean })[]) {
  const presentation = { create: true, detail: true, compact: true }
  let source: Definition = {
    settings: { label: 'Deal', historyEnabled: true, showNavigation: true },
    fields: {
      description: { type: 'rich_text', settings: { presentation } },
      checklist: { type: 'checklist', settings: { presentation } },
    },
  }
  const lead = { ...savedDealEntry({ settings: { label: 'Lead' } }), key: 'Lead', instance: false, overrideSource: {} }
  let writes = 0
  let version = revision
  await page.route('**/api/web/admin/metadata', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision: version, relationTargets: [], fieldTypes: [], objects: [savedDealEntry(source), lead],
    } })
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(version)
    const response = responses[writes++]
    await response?.promise
    if (response?.fail) return route.fulfill({ status: 503, json: { error: 'metadata_unavailable' } })
    version = writes.toString(16).padStart(64, '0')
    source = body.objects.Deal
    return route.fulfill({ json: { revision: version } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: source }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  return { version: () => version, publish: (next: string) => { version = next },
    writes: () => writes, toggle: (name: string) => page.getByRole('switch', { name, exact: true }) }
}

test('leaving the object editor for the profile waits for the latest queued edit', async ({ page }) => {
  const first = gate()
  const last = gate()
  const { writes, toggle } = await editDeal(page, first, last)
  await toggle('Description').click()
  await expect.poll(writes).toBe(1)
  await toggle('Checklist').click()
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
  await expect(page).toHaveURL('/crm/settings/Deal')
  first.resolve()
  await expect.poll(writes).toBe(2)
  await expect(page).toHaveURL('/crm/settings/Deal')
  last.resolve()
  await expect(page).toHaveURL('/crm/profile')
  await page.goBack()
  for (const name of ['Description', 'Checklist']) {
    await expect(toggle(name)).toBeVisible()
    await expect(toggle(name)).not.toBeChecked()
  }
})

test('a failed departure keeps both object edits for retry without replaying the cancelled navigation', async ({ page }) => {
  const failed = gate()
  const { writes, toggle } = await editDeal(page, { ...failed, fail: true })
  await toggle('Description').click()
  await expect.poll(writes).toBe(1)
  await toggle('Checklist').click()
  const profile = page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true })
  await profile.click()
  failed.resolve()
  const error = page.getByRole('alert')
  await expect(error).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(toggle('Description')).not.toBeChecked()
  await expect(toggle('Checklist')).not.toBeChecked()
  await expect(page.getByText('Changes saved', { exact: true })).toHaveCount(0)
  expect(writes()).toBe(1)
  await error.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await profile.click()
  await expect(page).toHaveURL('/crm/profile')
  await expect(error).toHaveCount(0)
  await page.goBack()
  for (const name of ['Description', 'Checklist']) {
    await expect(toggle(name)).toBeVisible()
    await expect(toggle(name)).not.toBeChecked()
  }
})

test('object and field access publish role rows together and keep a failed draft for retry', async ({ page }) => {
  const general = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const editors = '4abec4d7-68b2-48b9-bfd0-0960e980bed5'
  const sales = '91c9a09e-0727-425c-b9fc-ad7fa5b9689b'
  const definition = { settings: { label: 'Deal' }, fields: { cost: { type: 'integer', settings: { label: 'Cost' } } } }
  const item = savedDealEntry(definition)
  const objects = [{ ...item, fields: item.fields.map(field => ({ ...field, grantActions: ['read', 'create', 'update', 'read_feed'] })) }]
  const grant = (roleId: string, scope: Policy['grants'][number]['scope']) => ({ roleId, scope, action: 'read' })
  const defaults = ['assign', 'attach', 'comment', 'create', 'delete', 'read', 'read_feed', 'relate', 'update']
    .map<Policy['grants'][number]>(action => ({ roleId: general, action, scope: action === 'delete' ? 'own' : 'all' }))
  const editorRead = grant(editors, 'all')
  const initial = [...defaults, editorRead, grant(sales, 'own')]
  let acl: Policy = { revision, availableScopes: ['all', 'own'], defaultRoleId: general, protectedRoleIds: [general], grants: initial }
  const writes: Policy[] = []
  await page.route('**/admin/metadata', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: { revision: acl.revision, objects, fieldTypes: [], relationTargets: [] } })
  })
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: definition }, records: [],
  } }))
  await page.route('**/records/Role/query', route => route.fulfill({ json: { items: [
    { id: general, version: 1, values: { name: 'General' } },
    { id: editors, version: 1, values: { name: 'Editors' } },
    { id: sales, version: 1, values: { name: 'Sales' } },
  ] } }))
  await page.route('**/admin/acl/Deal', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: acl })
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = req.postDataJSON()
    expect(body.revision).toBe(acl.revision)
    writes.push(body)
    if (writes.length === 1) return route.fulfill({ status: 503, json: { error: 'acl_unavailable' } })
    acl = { ...body, revision: String(writes.length).repeat(64) }
    return route.fulfill({ status: 204 })
  })

  await page.goto('/crm/settings/Deal')
  const access = page.getByRole('tab', { name: 'Access', exact: true })
  await access.click()
  const table = page.getByRole('table', { name: 'Role permissions' })
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const fields = page.getByRole('tab', { name: 'Fields', exact: true })
  const read = (name: string) => table.getByRole('combobox', { name: 'Read · ' + name, exact: true })
  const choose = (name: string) => page.getByRole('option', { name, exact: true }).click()
  await expect(table.getByRole('rowheader')).toHaveText(['Editors', 'General', 'Sales'])
  const fixed = table.getByRole('row', { name: /General/ })
  await expect(fixed.getByRole('combobox')).toHaveCount(0)
  await expect(fixed.getByRole('cell')).toHaveText(['All', 'Yes', 'All', 'Own', 'All', '—', 'All', 'All', 'All', 'No'])
  await read('Sales').click()
  await choose('All')
  await table.getByRole('button', { name: 'Editors' }).click()
  await read('Editors · Cost').click()
  await choose('Own')
  await fields.click()
  const prompt = page.getByRole('alertdialog', { name: 'Save changes?' })
  await expect(prompt.getByRole('button')).toHaveText(['No', 'Yes'])
  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  await expect(read('Editors · Cost')).toHaveText('Own')
  expect(writes).toHaveLength(0)
  await fields.click()
  await prompt.getByRole('button', { name: 'Yes' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(read('Sales')).toHaveText('All')
  await expect(read('Editors · Cost')).toHaveText('Own')
  expect(acl.grants).toEqual(initial)
  await fields.click()
  await prompt.getByRole('button', { name: 'Yes' }).click()
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual(writes[0])
  expect(acl.grants).toEqual([...defaults, { ...editorRead, fieldAccess: { cost: 'own' } }, grant(sales, 'all')])

  await expect(fields).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('row', { name: /Cost/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Cost' })
  await page.setViewportSize({ width: 390, height: 640 })
  const name = dialog.getByRole('textbox', { name: 'Field name' })
  await name.fill('Amount')
  await dialog.getByRole('tab', { name: 'Access' }).click()
  await expect(save).toBeInViewport({ ratio: 1 })
  await expect(table.getByRole('rowheader')).toHaveText(['Editors', 'General', 'Sales'])
  await expect(fixed.getByRole('combobox')).toHaveCount(0)
  await expect(table.getByRole('columnheader')).toHaveText(['Role', 'Read', 'Edit', 'Feed'])
  await expect(fixed.getByRole('cell')).toHaveText(['All', 'All', 'All'])
  await expect(read('Editors · Cost')).toHaveText('Own')
  await read('Editors · Cost').click()
  await choose('Same as object')
  await read('Sales · Cost').click()
  await choose('No')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(prompt).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  expect(writes).toHaveLength(2)
  await expect(read('Sales · Cost')).toHaveText('No')
  await save.click()
  await expect.poll(() => writes.length).toBe(3)
  await expect(save).toBeDisabled()
  expect(acl.grants).toEqual([...defaults, editorRead, { ...grant(sales, 'all'), fieldAccess: { cost: 'none' } }])
  await dialog.getByRole('tab', { name: 'Settings' }).click()
  await expect(name).toHaveValue('Amount')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await prompt.getByRole('button', { name: 'No' }).click()
  await access.click()
  await table.getByRole('button', { name: 'Sales' }).click()
  await expect(read('Sales · Cost')).toHaveText('No')
})

test('discarding a failed permissions write clears the guard for tabs and the object directory', async ({ page }) => {
  const saves = [gate(), gate()]
  let count = 0
  await page.route('**/admin/acl/Deal', async route => {
    if (route.request().method() === 'PUT') {
      await saves[count++].promise
      return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    }
    return route.fulfill({ json: {
      revision, grants: [], availableScopes: ['all'], defaultRoleId: '439d64f1-2432-4453-a3ba-911d5c9ca0cc',
    } })
  })
  await page.route('**/records/Role/query', route => route.fulfill({ json: { items: [{ id: '4abec4d7-68b2-48b9-bfd0-0960e980bed5', version: 1, values: { name: 'Sales' } }] } }))
  await editDeal(page)
  for (const [index, save] of saves.entries()) {
    await page.getByRole('tab', { name: 'Access' }).click()
    await page.getByRole('combobox', { name: 'Read · Sales', exact: true }).click()
    await page.getByRole('option', { name: 'All', exact: true }).click()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => count).toBe(index + 1)
    if (index) await page.getByRole('button', { name: 'Object manager' }).click()
    else await page.getByRole('tab', { name: 'Fields', exact: true }).click()
    save.resolve()
    await page.getByRole('button', { name: 'Leave without saving' }).click()
    if (index) await expect(page).toHaveURL('/crm/settings')
    else {
      await expect(page.getByRole('tab', { name: 'Fields', exact: true, selected: true })).toBeVisible()
      await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
      await expect(page).toHaveURL('/crm/profile')
      await page.goBack()
    }
  }
})

test('object permissions survive a cancelled search and release navigation once saved', async ({ page }) => {
  const roleId = '4abec4d7-68b2-48b9-bfd0-0960e980bed5'
  const grant = { action: 'read', scope: 'all', roleId }
  const save = gate()
  let saved = false
  await page.route('**/admin/acl/Deal', async route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON().grants).toEqual([grant])
      await save.promise
      publish('e'.repeat(64))
      saved = true
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ json: {
      revision: saved ? 'e'.repeat(64) : revision, grants: saved ? [grant] : [], availableScopes: ['all'], defaultRoleId: '00000000-0000-4000-8000-000000000002',
    } })
  })
  await page.route('**/records/Role/query', route => route.fulfill({ json: { items: [{ id: '4abec4d7-68b2-48b9-bfd0-0960e980bed5', version: 1, values: { name: 'Sales' } }] } }))
  const { publish } = await editDeal(page)
  await page.getByRole('tab', { name: 'Access' }).click()
  const read = page.getByRole('combobox', { name: 'Read · Sales', exact: true })
  await read.click()
  await page.getByRole('option', { name: 'All', exact: true }).click()
  await searchProfile(page)
  const cancel = page.getByRole('alertdialog', { name: 'Leave without saving changes?' }).getByRole('button', { name: 'Cancel' })
  await expect(cancel).toBeVisible()
  await cancel.click()
  await expect(read).toContainText('All')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await searchProfile(page)
  await expect(read).toBeVisible()
  save.resolve()
  await expect(page).toHaveURL('/crm/profile')
  expect(saved).toBe(true)
  await page.goBack()
  await expect(read).toContainText('All')
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
})

test('switching to permissions or returning to the object manager waits for publication without a discard prompt', async ({ page }) => {
  const permissions = gate()
  const catalog = gate()
  await page.route('**/admin/acl/Deal', route => route.fulfill({ json: {
    revision: version(), grants: [], availableScopes: ['all'], defaultRoleId: '439d64f1-2432-4453-a3ba-911d5c9ca0cc',
  } }))
  await page.route('**/records/Role/query', route => route.fulfill({ json: { items: [] } }))
  const { version, writes } = await editDeal(page, permissions, catalog)
  const history = page.getByRole('switch', { name: 'History' })
  const navigation = page.getByRole('switch', { name: 'Show in navigation' })
  await history.click()
  await page.getByRole('tab', { name: 'Access' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(history).toBeVisible()
  permissions.resolve()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Settings', exact: true }).click()
  await expect(history).not.toBeChecked()
  await navigation.click()
  await page.getByRole('button', { name: 'Object manager' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(navigation).toBeVisible()
  catalog.resolve()
  await expect(page).toHaveURL('/crm/settings')
  await page.getByRole('row', { name: /Lead/ }).click()
  await expect(page).toHaveURL('/crm/settings/Lead')
  await page.goBack()
  await page.getByRole('row', { name: /Deal/ }).click()
  await expect(history).toBeVisible()
  await expect(history).not.toBeChecked()
  await expect(navigation).not.toBeChecked()
  expect(writes()).toBe(2)
})

test('correcting an incomplete object name keeps the editor open after a blocked departure', async ({ page }) => {
  const { writes } = await editDeal(page)
  const name = page.getByRole('textbox', { name: 'Singular name' })
  await name.fill('')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await name.fill('Quote')
  await expect(page.getByText('Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await name.fill('')
  await page.getByRole('button', { name: 'Object manager' }).click()
  const discard = page.getByRole('alertdialog', { name: 'Discard changes?' })
  await discard.getByRole('button', { name: 'No' }).click()
  await expect(name).toHaveValue('')
  await page.getByRole('button', { name: 'Object manager' }).click()
  await discard.getByRole('button', { name: 'Yes' }).click()
  await expect(page).toHaveURL('/crm/settings')
  await expect(page.getByRole('row', { name: /Quote/ })).toBeVisible()
  expect(writes()).toBe(1)
})

test('a new departure after correcting the name follows only the last destination', async ({ page }) => {
  const save = gate()
  const { writes } = await editDeal(page, save)
  const name = page.getByRole('textbox', { name: 'Singular name' })
  const profile = page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true })
  await name.fill('')
  await profile.click()
  await name.fill('Quote')
  await profile.click()
  await page.getByRole('button', { name: 'Object manager' }).click()
  await expect.poll(writes).toBe(1)
  await expect(page).toHaveURL('/crm/settings/Deal')
  save.resolve()
  await expect(page).toHaveURL('/crm/settings')
  await expect(page.getByRole('row', { name: /Quote/ })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL('/crm/settings/Deal')
  await expect(name).toHaveValue('Quote')
  expect(writes()).toBe(1)
})

for (const entry of ['object', 'field']) test(entry + ' matrix resolves a stale permission without losing other edits', async ({ page }) => {
  const fixed = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const roleId = '4abec4d7-68b2-48b9-bfd0-0960e980bed5'
  const definition = { settings: { label: 'Deal' }, fields: { cost: { type: 'integer', settings: { label: 'Cost' } } } }
  const item = savedDealEntry(definition)
  const objects = [{ ...item, fields: item.fields.map(field => ({ ...field, grantActions: ['read'] })) }]
  const read = { roleId, action: 'read', scope: 'all' } as const
  const remote = { roleId: fixed, action: 'read', scope: 'all' } as const
  let acl: Policy = { revision, defaultRoleId: fixed, protectedRoleIds: [fixed], availableScopes: ['all', 'own'], grants: [read] }
  const writes: Policy[] = []
  await page.route('**/admin/metadata', route => route.fulfill({ json: {
    revision: acl.revision, objects, fieldTypes: [], relationTargets: [],
  } }))
  await page.route('**/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: definition }, records: [],
  } }))
  await page.route('**/records/Role/query', route => route.fulfill({ json: { items: [
    { id: fixed, version: 1, values: { name: 'Protected' } }, { id: roleId, version: 1, values: { name: 'Sales' } },
  ] } }))
  await page.route('**/admin/acl/Deal', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: acl })
    const body: Policy = route.request().postDataJSON()
    if (body.revision !== acl.revision) return route.fulfill({ status: 409, json: { error: 'acl_conflict' } })
    writes.push(body)
    acl = { ...body, revision: 'c'.repeat(64) }
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/settings/Deal')
  if (entry === 'field') {
    await page.getByRole('tab', { name: 'Fields', exact: true }).click()
    await page.getByRole('row', { name: /Cost/ }).click()
  }
  await page.getByRole('tab', { name: 'Access', exact: true }).click()
  const choice = page.getByRole('combobox', { name: entry === 'field' ? 'Read · Sales · Cost' : 'Read · Sales', exact: true })
  await choice.click()
  await page.getByRole('option', { name: 'Own' }).click()
  acl = { ...acl, revision: 'b'.repeat(64), grants: entry === 'field' ?
    [remote, { ...read, fieldAccess: { cost: 'none', margin: 'own' } }] : [remote] }
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  const review = page.getByRole('dialog', { name: /Sales/ })
  await expect(review).toContainText('Own')
  await expect(review).toContainText('No')
  await review.getByRole('button', { name: 'Cancel' }).click()
  await expect(choice).toHaveText('Own')
  expect(writes).toHaveLength(0)
  await save.click()
  await review.getByRole('button', { name: 'Replace with mine' }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].grants).toEqual(expect.arrayContaining([remote, entry === 'field' ?
    { ...read, fieldAccess: { cost: 'own', margin: 'own' } } : { ...read, scope: 'own' }]))
})
