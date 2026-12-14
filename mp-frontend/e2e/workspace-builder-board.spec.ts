import { expect, test } from './iam'

const revision = 'a'.repeat(64)
const candidate = 'b'.repeat(64)
const scope = { revision: candidate, acl: 1, cursor: 1, objects: ['Deal'] }
const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const choices = ['new', 'won', 'lost'].map(key => ({ key, label: key[0].toUpperCase() + key.slice(1) }))
const object = { object: 'Deal', navigation: true, label: 'Deals', actions: ['read', 'create', 'update'] }
const fields = Object.fromEntries(['name', 'phase'].map(key => [key, {
  type: key === 'name' ? 'short_text' : 'enum', multiple: false, create: true, update: key === 'name',
  settings: key === 'phase' ? { label: 'Stage', options: choices } : { label: 'Name' },
  attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }],
}]))

test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(data => {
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

test('starts with an empty menu and publishes a reviewed pipeline with explicit reopening', async ({ page }) => {
  let reviewed: string | null = null
  let published = false
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: published ? candidate : revision, items: published ? [object] : [],
  } }))
  await page.route('**/api/web/admin/metadata**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      revision, relationTargets: [], fieldTypes: ['short_text', 'enum'].map(key => ({ key, instanceOpen: true })), objects: [],
    } })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.url().endsWith('/preview')) {
      reviewed = req.postData()
      const doc = req.postDataJSON().objects.Deal
      expect(doc.fields.phase.settings.options).toEqual([choices[0], { key: 'review', label: 'Review' }, ...choices.slice(1)])
      expect(doc.settings.pipeline.transitions).toEqual([
        { from: 'new', to: 'review' }, { from: 'new', to: 'lost' }, { from: 'new', to: 'won' },
        { from: 'review', to: 'won' }, { from: 'review', to: 'lost' },
        { from: 'won', to: 'new' }, { from: 'lost', to: 'new' },
      ])
      return route.fulfill({ json: { revision, candidate, objects: [{
        key: 'Deal', open: true, addFields: true, addRelations: true,
        fields: ['name', 'phase'].map(key => ({ key, open: true })),
      }] } })
    }
    expect(req.postData()).toBe(reviewed)
    published = true
    return route.fulfill({ json: { revision: candidate } })
  })
  await page.goto('/crm/settings')
  await page.getByRole('textbox', { name: 'Object name' }).fill('Deals')
  await page.getByRole('textbox', { name: 'Object key' }).fill('Deal')
  await page.getByRole('button', { name: 'Add field' }).click()
  await page.getByRole('textbox', { name: 'Field name' }).fill('Stage')
  await page.getByRole('textbox', { name: 'Field key' }).fill('phase')
  await page.getByRole('combobox', { name: 'Field type' }).click()
  await page.getByRole('option', { name: 'Single choice' }).click()
  await page.getByRole('textbox', { name: /Options/ }).fill('new = New\nreview = Review\nwon = Won\nlost = Lost')
  await page.getByRole('switch', { name: 'Use as pipeline stages' }).click()
  await page.getByRole('switch', { name: /Allow reopening/ }).click()
  await page.getByText('Allowed transitions', { exact: true }).click()
  await page.getByRole('combobox', { name: 'From New', exact: true }).click()
  await page.getByRole('option', { name: 'Won' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-field-usage=card]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Preview' }).click()
  await expect(page.getByText('Stage · phase')).toBeVisible()
  expect(published).toBe(false)
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page).toHaveURL('/crm/Deal')
  await expect(page.getByRole('link', { name: 'Deals' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'New record' })).toBeVisible()
})

test('drags a pipeline card through preview and opens the corresponding analytics group', async ({ page }) => {
  const row = { id, version: 1, values: { name: 'Acme', phase: 'new' } }
  let preview: string | null = null
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: candidate, items: [object] } }))
  await page.route('**/api/web/records/Deal/' + id + '/*', route => {
    const req = route.request()
    if (req.url().endsWith('/pipeline')) return route.fulfill({ json: {
      modelRevision: candidate, version: row.version, field: 'phase', stage: 'new', kind: 'start',
      history: [], transitions: [{ from: 'new', to: 'won', kind: 'complete' }],
    } })
    if (req.url().endsWith('/transition-preview')) {
      preview = req.postData()
      expect(req.postDataJSON()).toEqual({ modelRevision: candidate, version: 1, to: 'won', values: {} })
      return route.fulfill({ json: { id, version: 2, values: { ...row.values, phase: 'won' } } })
    }
    expect(req.url()).toMatch(/\/transition$/)
    expect(req.postData()).toBe(preview)
    expect(req.headers()['idempotency-key']).toBeTruthy()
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
  await page.getByRole('button', { name: 'Kanban', exact: true }).click()
  const won = page.getByRole('region', { name: 'Won', exact: true })
  await page.getByRole('button', { name: 'Acme' }).dragTo(won.locator('[data-items]'), { steps: 12 })
  await expect(won.getByRole('button', { name: 'Acme' })).toBeVisible()
  await page.getByRole('button', { name: 'Analytics', exact: true }).click()
  await page.getByRole('button', { name: /Won.*1/ }).click()
  await expect(page.getByRole('dialog').getByText('Acme')).toBeVisible()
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
  const accounts = page.getByRole('button', { name: 'Accounts', exact: true })
  await accounts.click()
  const dialog = page.getByRole('dialog', { name: 'Accounts' })
  const input = dialog.getByRole('textbox', { name: 'Login' })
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
  for (const [mode, button] of [['Password reset', 'Create reset link'], ['Unlock account', 'Confirm unlock']]) {
    const count = changes.length
    await page.getByRole('button', { name: 'Accounts', exact: true }).click()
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
  await expect(page.getByText('Acme')).toBeVisible()
  await page.getByRole('button', { name: 'Restore', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Restore' })
  await dialog.getByRole('textbox', { name: 'Reference' }).fill('A01')
  await dialog.getByRole('button', { name: 'Preview' }).click()
  await expect(dialog.getByText(/Affected records.*3/)).toBeVisible()
  expect(restored).toBe(false)
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('No records', { exact: true })).toBeVisible()
  expect(restored).toBe(true)
})
