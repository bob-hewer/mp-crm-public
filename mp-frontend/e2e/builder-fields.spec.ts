import { expect, test } from './iam'
import { saveDeal } from './object-save'
import type { Layout } from '../src/workspace/schema'
import type { Definition } from '../src/workspace/builder-model'

const revision = 'a'.repeat(64)

test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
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
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision, relationTargets: [], objects: [item],
      fieldTypes: [{ key: 'short_text', instanceOpen: true, properties: [property] }],
    } })
    posted.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: 'b'.repeat(64) } })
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
  await apply.click()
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
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => posted).toEqual([{ revision, objects: { Task: {
    settings: { taskFieldScopes: { brief: 'list:' + list, take: 'board:' + board } },
    fields: { brief: existing, take: { type: 'short_text', settings: { label: 'Take' } } },
  } } }])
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
  expect(version).toBe(5)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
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
  await expect(dialog).toHaveCSS('width', '640px')
  await moving.getByRole('button', { name: 'Choose color' }).click()
  await page.getByRole('button', { name: 'rose' }).click()
  await moving.getByRole('button', { name: 'Choose icon' }).click()
  await page.getByRole('combobox', { name: 'Search icons' }).fill('star')
  await page.getByRole('option', { name: 'star', exact: true }).click()
  await expect(dialog.getByRole('combobox', { name: 'Option labels' })).toHaveCount(0)
  const appearance = dialog.getByRole('combobox', { name: 'Appearance' })
  await appearance.click()
  const pill = page.getByRole('option', { name: 'Pill · Soft' })
  await expect(pill.locator('.tag-frame')).toHaveText('Pill · Soft')
  await pill.click()
  await expect(appearance.locator('.tag-frame')).toHaveText('Pill · Soft')
  await expect(moving.locator('.tag-frame svg')).toBeVisible()
  await moving.getByRole('textbox', { name: 'Value' }).fill('Under review')
  await expect(moving.locator('.tag-frame')).toHaveText('Under review')
  const key = dialog.getByRole('textbox', { name: 'Option key' }).last()
  const name = dialog.getByRole('textbox', { name: 'Value' }).last()
  const add = dialog.getByRole('button', { name: 'Add option' })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(add).toBeDisabled()
  await expect(add).toHaveText('')
  await key.fill('inQueue-2')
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
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [item], fieldTypes: [['date', 'date'], ['rich_text', 'json']].map(([key, kind]) => ({
      key, instanceOpen: true, composition: { attributes: [{ kind, role: 'value', suffix: '', storage: 'column' }] },
    })),
  } }))
  const paragraph = (text: string) => ({ schemaVersion: 1, doc: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text }] },
  ] } })
  await page.route('**/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: { settings: { label: 'Deals' }, fields: {
      due: { type: 'date', settings: { label: 'Due date', defaultValue: '2026-12-15' } },
      notes: { type: 'rich_text', settings: { label: 'Notes', defaultValue: paragraph('Draft') } },
    } } }, records: [],
  } }))
  await page.goto('/crm/settings/Deal')
  await page.getByRole('tab', { name: 'Fields', exact: true }).click()
  await page.getByRole('cell', { name: 'Due date', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Due date' })
  const date = dialog.getByRole('textbox', { name: 'Default value' })
  await expect(date).toHaveValue('12/15/2026')
  await expect(dialog.getByRole('button', { name: 'Choose date' })).toBeVisible()
  await date.selectText()
  await date.pressSequentially('12242026')
  await expect(date).toHaveValue('12/24/2026')
  await dialog.getByRole('button', { name: 'Try field' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Due date' })).toHaveValue('12/24/2026')
  await expect(dialog.locator('[data-field-usage=card]')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Apply changes' }).click()
  await page.getByRole('cell', { name: 'Notes', exact: true }).click()
  const notes = page.getByRole('dialog', { name: 'Notes' })
  const editor = notes.getByRole('textbox', { name: 'Default value' })
  await expect(editor).toHaveText('Draft')
  await editor.press('End')
  await editor.pressSequentially(' content')
  await notes.getByRole('button', { name: 'Apply changes' }).click()
  const { fields } = await saveDeal(page, { tab: 'Fields' })
  expect(fields.due.settings.defaultValue).toBe('2026-12-24')
  expect(fields.notes.settings.defaultValue).toEqual(paragraph('Draft content'))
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

test('finds a field type by its description and tries local choices without changing the default', async ({ page }) => {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [],
    fieldTypes: ['short_text', 'enum', 'multi_enum', 'contact', 'multi_contact'].map(key => ({
      key, instanceOpen: true,
      properties: ['description', 'defaultValue'].map(name => ({ path: '/settings/' + name, editable: true })),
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
  await box('Field type').fill('contact')
  await expect(page.getByRole('option')).toHaveCount(0)
  await box('Field type').fill('multi_enum')
  await expect(page.getByRole('option')).toHaveCount(1)
  await box('Field type').fill('one option')
  await expect(page.getByRole('option')).toHaveCount(1)
  await expect(page.getByRole('option')).toContainText('Choose one option')
  await box('Field type').press('Enter')
  await expect(box('Field type')).toHaveValue('Enum')
  await input('Description').fill('Delivery priority')
  for (const [key, value] of [['normal', 'Normal'], ['high', 'High']]) {
    await dialog.getByRole('textbox', { name: 'Option key' }).last().fill(key)
    const name = dialog.getByRole('textbox', { name: 'Value', exact: true }).last()
    await name.fill(value)
    await name.press('Enter')
  }
  await box('Default value').click()
  await page.getByRole('option', { name: 'Normal' }).click()
  await page.getByRole('button', { name: 'Try field' }).click()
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
    label: 'Priority', description: 'Delivery priority', defaultValue: 'normal',
    options: ['Normal', 'High'].map((label, order) => ({
      id: expect.any(String), key: label.toLowerCase(), label, labels: { en: label }, active: true, color: 'neutral', order,
    })),
  } })
})

test('configures a relation from both objects, retaining manual captions and endpoint settings', async ({ page }) => {
  const versions = [revision, 'b'.repeat(64), 'c'.repeat(64)]
  const types = ['relation', 'relation_many', 'parent', 'parent_many'].map(key => ({
    key, instanceOpen: true,
    properties: ['description', 'required', 'hidden', 'protected', 'showInFeed', 'allowCreate', 'editability']
      .map(name => ({ path: '/settings/' + name, editable: true, ...(name === 'editability' &&
        { declaration: { choices: ['editable', 'read_only'] } }) })),
  }))
  const settings = (label: string, pluralLabel: string) => ({
    label, pluralLabel, translations: { ru: { label, pluralLabel } },
  })
  const objects: Record<string, Definition> = {
    Invoice: { settings: settings('Счёт', 'Счета'), fields: { contact: { type: 'short_text' } } },
    Contact: { settings: settings('Контакт', 'Контакты'), fields: { code: { type: 'integer' } } },
  }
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
      revision: versions[saves], fieldTypes: types, relationTargets: Object.keys(objects),
      objects: Object.entries(objects).map(([key, doc]) => ({
        key, open: true, instance: true, addFields: true, addRelations: true,
        properties: Object.entries(doc.settings!).map(([name, value]) => ({ path: '/settings/' + name, editable: true, value })),
        fields: Object.entries(doc.fields!).map(([key, field]) => ({
          key, open: true, properties: [
            { path: '/type', editable: false, value: field.type },
            { path: '/settings/label', editable: true, value: field.settings?.label },
            { path: '/relation', editable: true, value: doc.relations?.[key] },
          ],
        })),
      })),
    } })
  })
  await page.route('**/records/*/schema', route => route.fulfill({ json: {
    object: route.request().url().split('/').at(-2), revision: versions[saves], maxHops: 2, fields: {},
  } }))
  const dialog = page.getByRole('dialog')
  const left = dialog.getByRole('region', { name: 'Текущий объект' })
  const right = dialog.getByRole('region', { name: 'Целевой объект' })
  const middle = dialog.getByRole('region', { name: 'Связь', exact: true })
  const key = 'Ключ поля'
  const name = 'Название поля'
  const cascade = 'Каскадное удаление'
  const apply = dialog.getByRole('button', { name: 'Применить изменения' })
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  await page.goto('/crm/settings/Invoice')
  await page.getByRole('tab', { name: 'Связи', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить связь' }).click()
  await dialog.getByRole('combobox', { name: 'Связанный объект' }).click()
  await page.getByRole('option', { name: 'Контакты', exact: true }).click()
  await expect(left.getByRole('textbox', { name: key })).toHaveValue('contact2')
  await expect(left.getByRole('textbox', { name })).toHaveValue('Контакт')
  await expect(right.getByRole('textbox', { name: key })).toHaveValue('invoices')
  await expect(right.getByRole('textbox', { name })).toHaveValue('Счета')
  expect((await dialog.boundingBox())!.width).toBe(980)
  expect((await left.boundingBox())!.x).toBeLessThan((await middle.boundingBox())!.x)
  expect((await middle.boundingBox())!.x).toBeLessThan((await right.boundingBox())!.x)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await right.getByRole('textbox', { name }).fill('Документы')
  await dialog.getByRole('combobox', { name: 'Тип связи' }).click()
  await page.getByRole('option', { name: 'Многие ко многим' }).click()
  await expect(right.getByRole('textbox', { name })).toHaveValue('Документы')
  await expect(left.getByRole('textbox', { name: key })).toHaveValue('contacts')
  await expect(left.getByRole('textbox', { name })).toHaveValue('Контакты')
  await left.getByRole('switch', { name: cascade }).click()
  await expect(right.getByRole('switch', { name: cascade })).not.toBeChecked()
  await apply.click()
  expect(saves).toBe(0)
  await page.getByRole('button', { name: 'Контакты · contacts' }).click()
  await expect(right.getByRole('textbox', { name })).toHaveValue('Документы')
  await right.getByRole('textbox', { name }).fill('Отмена')
  await page.keyboard.press('Escape')
  await save.click()
  await expect.poll(() => saves).toBe(1)
  expect(objects.Invoice.relations).toEqual({ contacts: { targets: ['Contact'], cascadeDelete: true } })
  expect(objects.Contact.relations).toEqual({ invoices: { targets: ['Invoice'], inverseOf: 'contacts' } })
  expect(objects.Contact.fields).toEqual({ code: { type: 'integer' },
    invoices: { type: 'relation_many', settings: { label: 'Документы' } } })
  await page.goto('/crm/settings/Contact')
  await page.getByRole('tab', { name: 'Связи', exact: true }).click()
  await page.getByRole('cell', { name: 'Документы', exact: true }).click()
  await expect(left.getByRole('heading', { name: 'Контакты' })).toBeVisible()
  await expect(right.getByRole('heading', { name: 'Счета' })).toBeVisible()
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
  await save.click()
  await expect.poll(() => saves).toBe(2)
  expect(objects.Contact.relations).toEqual({ invoices: { targets: ['Invoice'], inverseOf: 'contacts', cascadeDelete: true } })
  expect(objects.Invoice.relations).toEqual({ contacts: { targets: ['Contact'], cascadeDelete: false } })
  expect(objects.Invoice.settings?.translations).toMatchObject({ ru: { fields: { contacts: 'Получатели' } } })
})
