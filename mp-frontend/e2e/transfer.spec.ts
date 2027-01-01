import { routeLive } from './live-route'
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
  await routeLive(page, ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))))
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

const full = { format: 'mpcrm.system', version: 1, archive: 'Y2lwaGVydGV4dA==' }
const password = 'separate sample phrase'
const losses = { objects: [], fields: [], records: {} }
const restored = { ...summary, records: 932, losses }
const systemFile = { name: 'system.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(full)) }

test('downloads a protected full package and restores a clean installation in one action', async ({ page, iam }) => {
  await page.route('**/api/web/admin/configuration/export', route => {
    expect(route.request().postDataJSON()).toEqual({ mode: 'full', password })
    return route.fulfill({ json: full })
  })
  await page.goto('/crm/settings/export')
  await page.getByRole('combobox', { name: 'Transfer mode' }).click()
  await page.getByRole('option', { name: 'Entire system' }).click()
  await expect(page.getByRole('combobox', { name: 'Object definitions' })).toHaveCount(0)
  const passphrase = page.getByLabel(/Package password/)
  await expect(passphrase).toHaveAttribute('type', 'password')
  await passphrase.fill('short')
  const download = page.getByRole('button', { name: 'Download encrypted package' })
  await expect(download).toBeDisabled()
  await passphrase.fill(password)
  const saving = page.waitForEvent('download')
  await download.click()
  const file = await saving
  expect(file.suggestedFilename()).toBe('mpcrm.system.json')
  await expect(passphrase).toHaveValue('')
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(await file.path())
  await expect(passphrase).toHaveValue('')
  let steps: string[] = []
  await page.route('**/api/web/admin/configuration/*', route => {
    const req = route.request()
    const applying = req.url().endsWith('/apply')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.headers()['content-type']).toBe('application/json')
    expect(req.postDataJSON()).toEqual({ mode: 'full', password, package: full, choices: {}, ...applying && { digest } })
    steps.push(applying ? 'apply' : 'preview')
    return route.fulfill({ json: restored })
  })
  await passphrase.fill(password)
  await page.getByRole('button', { name: 'Start transfer' }).click()
  await expect(page.getByText('System restored', { exact: true })).toBeVisible()
  expect(steps).toEqual(['preview', 'apply'])
  iam.state = 'login_required'
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page).toHaveURL('/login')
})

test('cancels a replacement and reconfirms changed losses without losing field choices', async ({ page }) => {
  const fresh = 'c'.repeat(64)
  const applies: string[] = []
  const record = { path: root + '/records/' + source, label: 'Invoice 42', kind: 'record' }
  await page.route('**/api/web/admin/configuration/*', route => {
    const req = route.request()
    const { choices, digest: confirmed } = req.postDataJSON()
    if (req.url().endsWith('/apply')) {
      applies.push(confirmed)
      expect(choices).toEqual({ [cost]: 'keep' })
      if (confirmed === digest) return route.fulfill({ status: 409, json: { error: 'import_conflict' } })
      return route.fulfill({ json: restored })
    }
    return route.fulfill({ json: { ...restored, digest: applies.length ? fresh : digest,
      differences: [{ ...differences[0], children: [...differences[0].children!, record] }],
      losses: { objects: ['Quote'], fields: choices[cost] === 'keep' ? [] : ['Order.amount'],
        records: { Order: applies.length ? [source, local] : [source] } },
    } })
  })
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(systemFile)
  await page.getByLabel(/Package password/).fill(password)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Start transfer').click()
  const warning = page.getByRole('dialog', { name: 'Replace this system?' })
  await expect(warning.getByText('Objects to delete · 1')).toBeVisible()
  await expect(warning.getByText('Fields to remove or replace · 1')).toBeVisible()
  await warning.getByText('Affected records · 1').click()
  await expect(warning.getByText(source, { exact: false })).toBeVisible()
  await button('Cancel').click()
  await expect(warning).toHaveCount(0)
  expect(applies).toEqual([])
  await button('Start transfer').click()
  await button('Review differences').click()
  const tree = page.getByRole('dialog', { name: 'Review differences' })
  await tree.getByRole('button', { name: /Expand.*Order/ }).click()
  await expect(tree.getByRole('group', { name: 'Record · Invoice 42' })).toBeVisible()
  const keep = tree.getByRole('group', { name: 'Field · Amount' }).getByRole('button', { name: 'Keep' })
  await keep.click()
  await button('Apply choices').click()
  await expect(warning.getByText('Affected records · 1')).toBeVisible()
  await expect(warning.getByText(/Fields to remove/)).toHaveCount(0)
  await button('Confirm replacement').click()
  await expect(warning.getByText('Affected records · 2')).toBeVisible()
  await expect(warning.getByText(/Data changed/)).toBeVisible()
  expect(applies).toEqual([digest])
  await button('Review differences').click()
  await tree.getByRole('button', { name: /Expand.*Order/ }).click()
  await expect(keep).toHaveAttribute('aria-pressed', 'true')
  await tree.getByRole('button', { name: 'Cancel' }).click()
  await button('Confirm replacement').click()
  await expect(page.getByText('System restored', { exact: true })).toBeVisible()
  expect(applies).toEqual([digest, fresh])
})

test('explains blocked system imports, leaves the password editable and retries with a fresh review', async ({ page }) => {
  let issue = 'system_attachment'
  let applied = 0
  await page.route('**/api/web/admin/configuration/preview', route => {
    const code = route.request().postDataJSON().password !== password ? 'system_password' : issue
    return code ? route.fulfill({ status: 400, json: { error: 'invalid_import', issues: [
      { path: '/package/archive', code, severity: 'error', params: { uploadLimit: 1024 } },
    ] } }) : route.fulfill({ json: restored })
  })
  await page.route('**/api/web/admin/configuration/apply', route => {
    applied++
    return route.fulfill({ json: restored })
  })
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(systemFile)
  const secret = page.getByLabel(/Package password/)
  const start = page.getByRole('button', { name: 'Start transfer' })
  await secret.fill('wrong sample phrase')
  await start.click()
  const error = page.getByRole('alert')
  await expect(error).toContainText(/password/i)
  await secret.fill(password)
  await start.click()
  await expect(error).toContainText(/attachment/i)
  await expect(secret).toHaveValue(password)
  expect(applied).toBe(0)
  issue = 'system_file_size'
  await start.click()
  await expect(error).toContainText(/upload limit of 1024 bytes/i)
  issue = 'system_size'
  await start.click()
  await expect(error).toContainText(/300 MiB.*512 MiB/)
  expect(applied).toBe(0)
  issue = ''
  await start.click()
  await expect(page.getByText('System restored', { exact: true })).toBeVisible()
  expect(applied).toBe(1)
})

test('rechecks selective record losses after a stale confirmation', async ({ page }) => {
  const pack = { format: 'mpcrm.configuration', version: 1, objects: {}, records: [
    { object: 'Order', id: source, values: { name: 'New title' } },
    { object: 'Order', id: local, values: { name: 'Revised title' } },
  ] }
  let applied = 0
  await page.route('**/api/web/admin/configuration/preview', route => route.fulfill({ json: {
    ...summary, records: 2, losses: { ...losses, records: { Order: applied ? [source, local] : [source] } },
  } }))
  await page.route('**/api/web/admin/configuration/apply', route => {
    applied++
    return route.fulfill({ status: 409, json: { error: 'import_conflict' } })
  })
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles({ name: 'orders.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(pack)) })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Preview').click()
  await button('Apply configuration').click()
  await expect(page.getByText('Affected records · 1')).toBeVisible()
  await button('Confirm import').click()
  await expect(page.getByText('Affected records · 2')).toBeVisible()
  expect(applied).toBe(1)
  await button('Cancel').click()
})

test('shows the confirmed restore on the login page if session revocation arrived first', async ({ page }) => {
  let reply!: () => void
  const committed = new Promise<void>(resolve => { reply = resolve })
  await page.route('**/api/web/admin/configuration/*', async route => {
    if (route.request().url().endsWith('/apply')) {
      await page.route('**/api/web/iam/auth', auth => auth.fulfill({ json: { state: 'login_required' } }))
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      await committed
    }
    await route.fulfill({ json: restored })
  })
  await page.goto('/crm/settings/transfer')
  await page.getByLabel('Configuration file').setInputFiles(systemFile)
  await page.getByLabel(/Package password/).fill(password)
  await page.getByRole('button', { name: 'Start transfer' }).click()
  await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
  const success = page.getByText('System restored', { exact: true })
  await expect(success).toHaveCount(0)
  reply()
  await expect(success).toBeVisible()
  await expect(page.getByText('Sign in with your account from the source installation.')).toBeVisible()
})
