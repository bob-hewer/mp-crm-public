import { expect, test } from './iam'

const revision = 'a'.repeat(64)
const digest = 'b'.repeat(64)
const source = 'ec05d73f-44a7-45bc-80e9-dbbc003b2554'
const local = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const other = '64901900-bba0-4b2f-ba7e-10c97de237fe'
const summary = { revision, digest, objects: ['Order'], records: 0, dependencies: {}, matches: {}, external: {}, conflicts: [] }
const entry = { key: 'Order', instance: true, open: true, addFields: true, addRelations: true }

test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, objects: [entry], fieldTypes: [], relationTargets: [],
  } }))
})

test('exports selected roles and never merges a same-name role without an explicit target', async ({ page }) => {
  const pack = { format: 'mpcrm.configuration', version: 1, objects: { Order: {} }, records: [],
    roles: { [source]: { name: 'Sales', key: 'seller', permissions: {} }, [other]: { name: 'Office', key: 'office', permissions: {} } } }
  let imported = false
  await page.route('**/api/web/records/Role/query', route => route.fulfill({ json: { items: imported
    ? [{ id: local, version: 2, values: { name: 'Sales' } }]
    : [{ id: source, version: 1, values: { name: 'Sales' } }, { id: other, version: 1, values: { name: 'Office' } }],
  } }))
  await page.route('**/api/web/admin/configuration/export', route => {
    expect(route.request().postDataJSON()).toEqual({ mode: 'selective', objects: ['Order'], records: {}, roles: [source, other] })
    return route.fulfill({ json: pack })
  })
  const choose = async (name: RegExp, option: RegExp, multiple = false) => {
    await page.getByRole('combobox', { name }).click()
    await page.getByRole('option', { name: option }).click()
    if (multiple) await page.keyboard.press('Escape')
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto('/crm/settings/export')
  await choose(/Object definitions/, /Order/, true)
  await page.getByRole('switch', { name: 'Include permissions' }).click()
  await choose(/Roles to transfer/, /Sales/, true)
  await choose(/Roles to transfer/, /Office/, true)
  const download = page.waitForEvent('download')
  await button('Download JSON').click()
  const file = await download
  imported = true
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(await file.path())
  await page.route('**/api/web/admin/configuration/preview', route => route.fulfill({ json: summary }))
  const preview = async () => {
    const request = page.waitForRequest('**/api/web/admin/configuration/preview')
    await button('Preview').click()
    await expect(button('Apply configuration')).toBeVisible()
    return (await request).postDataJSON()
  }
  expect((await preview()).roles).toEqual({ [source]: { action: 'skip' }, [other]: { action: 'skip' } })
  await choose(/Role.*Sales/, /^Merge$/)
  await expect(button('Preview')).toBeDisabled()
  await choose(/Local role.*Sales/, /Sales/)
  await choose(/Role.*Office/, /^Create$/)
  await page.getByRole('textbox', { name: /New role name.*Office/ }).fill('Operations')
  await page.getByRole('textbox', { name: /New role key.*Office/ }).fill('salesOps')
  const reviewed = await preview()
  expect(reviewed.roles).toEqual({ [source]: { action: 'merge', target: local }, [other]: { action: 'create', name: 'Operations', key: 'salesOps' } })
  await page.route('**/api/web/admin/configuration/apply', route => {
    expect(route.request().postDataJSON()).toEqual({ ...reviewed, digest })
    return route.fulfill({ json: summary })
  })
  await button('Apply configuration').click()
  await expect(page.getByText('Import completed', { exact: true })).toBeVisible()
})

test('limits a role to selected actions and fields, even for an incoming object', async ({ page }) => {
  const read = '/objects/Order/read'
  const role = { name: 'Sales', key: 'seller', permissions: { [read]: { fields: ['name', 'amount'] },
    '/objects/Order/delete': {}, '/settings/tasks': {} } }
  const pack = { format: 'mpcrm.configuration', version: 1, objects: { Order: {} }, records: [], roles: { [source]: role } }
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, objects: [], fieldTypes: [], relationTargets: [],
  } }))
  await page.route('**/api/web/admin/configuration/preview', route => route.fulfill({ json: summary }))
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles({ name: 'role.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(pack)) })
  await page.getByRole('combobox', { name: /Role.*Sales/ }).click()
  await page.getByRole('option', { name: 'Create', exact: true }).click()
  await page.getByRole('switch', { name: /Select permissions.*Sales/ }).click()
  const select = async (name: RegExp, option: RegExp) => {
    await page.getByRole('combobox', { name }).click()
    await page.getByRole('option', { name: option }).click()
    await page.keyboard.press('Escape')
  }
  await select(/Permissions.*Sales/, /Order.*read/i)
  await select(/Fields.*Order.*read/i, /amount/)
  const request = page.waitForRequest('**/api/web/admin/configuration/preview')
  await page.getByRole('button', { name: 'Preview' }).click()
  expect((await request).postDataJSON().roles).toEqual({
    [source]: { action: 'create', name: 'Sales', key: 'seller', permissions: [read], fields: { [read]: ['name'] } },
  })
})

const root = '/objects/Order'
const title = root + '/settings/title'
const cost = root + '/fields/amount'
const differences = [
  { kind: 'object', path: root, label: 'Order', children: [
    { kind: 'setting', path: title, label: 'Title' },
    { kind: 'field', path: cost, label: 'Amount' },
  ] },
  { kind: 'role', path: '/roles/' + source, label: 'Sales' },
]

test('shows the effective choice at each level and submits only explicit decisions', async ({ page }) => {
  const pack = { format: 'mpcrm.configuration', version: 1, objects: { Order: {} }, records: [] }
  await page.route('**/api/web/admin/configuration/preview', route => route.fulfill({ json: { ...summary, differences } }))
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles({ name: 'order.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(pack)) })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Preview').click()
  await button('Review differences').click()
  const dialog = page.getByRole('dialog')
  const pick = (name: string, choice: string) => dialog.getByRole('group', { name, exact: true })
    .getByRole('button', { name: choice, exact: true })
  await expect(pick('Object · Order', 'Replace')).toHaveAttribute('aria-pressed', 'true')
  await expect(pick('Role · Sales', 'Replace')).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: /Expand.*Order/ }).click()
  await pick('Object · Order', 'Keep').click()
  await expect(pick('Setting · Title', 'Keep')).toHaveAttribute('aria-pressed', 'true')
  await pick('Field · Amount', 'Replace').click()
  await pick('Object · Order', 'Replace').click()
  await expect(pick('Setting · Title', 'Replace')).toHaveAttribute('aria-pressed', 'true')
  await pick('Object · Order', 'Keep').click()
  await expect(pick('Field · Amount', 'Replace')).toHaveAttribute('aria-pressed', 'true')
  await expect(pick('Setting · Title', 'Keep')).toHaveAttribute('aria-pressed', 'true')
  const preview = page.waitForRequest('**/api/web/admin/configuration/preview')
  await dialog.getByRole('button', { name: 'Apply choices' }).click()
  expect((await preview).postDataJSON().choices).toEqual({ [root]: 'keep', [cost]: 'replace' })
  await button('Review differences').click()
  await pick('Object · Order', 'Replace').click()
  await button('Cancel').click()
  await page.route('**/api/web/admin/configuration/apply', route => route.fulfill({ json: summary }))
  const apply = page.waitForRequest('**/api/web/admin/configuration/apply')
  await button('Apply configuration').click()
  expect((await apply).postDataJSON()).toEqual({ ...(await preview).postDataJSON(), digest })
})

test('transfers interface translations independently of definitions', async ({ page }) => {
  const pack = { format: 'mpcrm.configuration', version: 1, objects: {}, records: [],
    messages: { en: { 'crm.close': 'Done' } } }
  await page.route('**/api/web/admin/configuration/export', route => {
    expect(route.request().postDataJSON()).toEqual({ mode: 'selective', includeMessages: true, objects: [], records: {} })
    return route.fulfill({ json: pack })
  })
  await page.route('**/api/web/admin/configuration/preview', route => {
    expect(route.request().postDataJSON()).toMatchObject({ package: pack, includeMessages: true, choices: {} })
    return route.fulfill({ json: { ...summary, objects: [], settings: ['/messages/en/crm.close'] } })
  })
  const toggle = page.getByRole('switch', { name: 'Interface translations' })
  await page.goto('/crm/settings/export')
  await toggle.click()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download JSON' }).click()
  const file = await download
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(await file.path())
  await expect(toggle).toBeChecked()
  await toggle.click()
  const preview = page.getByRole('button', { name: 'Preview', exact: true })
  await expect(preview).toBeDisabled()
  await toggle.click()
  await preview.click()
  await expect(page.getByRole('button', { name: 'Apply configuration' })).toBeEnabled()
})
