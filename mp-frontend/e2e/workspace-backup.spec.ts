import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('an administrator previews a compatible subset and verifies the committed catalog revision', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const file = Buffer.from('archive fixture')
  const selected = ['entity:Invoice', 'records:Invoice']
  const unsupported = ['permissions']
  const digest = '2'.repeat(64)
  const requests: string[] = []
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/admin/imports/legacy/**', route => {
    const req = route.request()
    const { pathname, searchParams } = new URL(req.url())
    const step = pathname.split('/').at(-1)!
    requests.push(step)
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(req.headers()['content-type']).toBe('application/zip')
    expect(req.postDataBuffer()).toEqual(file)
    if (step === 'sections') {
      expect(searchParams.size).toBe(0)
      return route.fulfill({ json: { selected, unsupported } })
    }
    expect(searchParams.getAll('section')).toEqual([selected[0]])
    expect(searchParams.get('digest')).toBe(step === 'apply' ? digest : null)
    return route.fulfill({ json: {
      selected: [selected[0]], unsupported, digest, objects: ['Invoice'], records: 0,
      revision: step === 'apply' ? 'accepted' : 'fixture',
    } })
  })
  let releaseCheck!: () => void
  const check = new Promise<void>(resolve => { releaseCheck = resolve })
  await page.route('**/api/web/admin/metadata', async route => {
    expect(route.request().method()).toBe('GET')
    requests.push('verify')
    await check
    if (requests.length === 4) return route.fulfill({ json: { revision: 'newer' } })
    return route.fulfill({ json: { revision: 'accepted' } })
  })
  await page.goto('/crm/backup')
  await expect(page).toHaveURL('/crm/settings/transfer')
  await expect(page.getByRole('tab', { name: 'Import', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('region', { name: 'Import package' })).toHaveCSS('padding', '5px 10px')
  await expect(page.locator('input[type=file]')).toHaveCount(1)
  await page.getByLabel('Configuration file').setInputFiles({ name: 'v1.zip', mimeType: 'application/octet-stream', buffer: file })
  await page.getByRole('button', { name: 'Inspect archive' }).click()
  await expect(page.getByText('permissions', { exact: true })).toBeVisible()
  const preview = page.getByRole('button', { name: 'Preview import' })
  await expect(preview).toBeDisabled()
  await page.getByRole('checkbox', { name: 'Definition · Invoice' }).click()
  await preview.click()
  await expect(page.getByText(/Catalog revision.*fixture/)).toBeVisible()
  expect(requests).toEqual(['sections', 'preview'])
  const apply = page.getByRole('button', { name: 'Import selection' })
  await apply.click()
  await expect(page.getByText('Checking the catalog revision…')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Archive import' }).getByText('Import completed')).toBeInViewport()
  await expect(page.getByText('Records imported · 0')).toBeVisible()
  await expect(apply).toHaveCount(0)
  await expect(page.getByText(/Catalog revision.*accepted/)).toBeVisible()
  const retry = page.getByRole('button', { name: 'Check catalog revision again' })
  await expect(retry).toBeDisabled()
  releaseCheck()
  const warning = page.getByRole('alert').filter({ hasText: 'differs from' })
  await expect(warning).toBeVisible()
  await warning.getByRole('button', { name: 'Dismiss message' }).click()
  await expect(warning).toHaveCount(0)
  await retry.click()
  await expect(page.getByText('Catalog revision matches the import receipt')).toBeVisible()
  await expect(page.getByText('Import completed')).toBeVisible()
  await page.getByRole('button', { name: 'Choose another archive' }).click()
  await expect(page.getByLabel('Configuration file')).toBeEnabled()
  await expect(page.getByText('Import completed')).toHaveCount(0)
  expect(requests).toEqual(['sections', 'preview', 'apply', 'verify', 'verify'])
})

test('a full transfer shows affected roles and fields before confirmation and keeps the warning counts on the receipt', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const selected = ['entity:Invoice']
  const unsupported = ['access', 'records:User']
  const digest = '2'.repeat(64)
  const requests: string[] = []
  const rights = ['settings.read', 'settings.update', 'users.read', 'users.create', 'users.update', 'roles.read',
    'roles.create', 'roles.update', 'sharedFilters.update', 'jobs.update', 'jobs.*']
  const positions = [
    ['v:new', 'v:review'], ['v:review', 'v:won'], ['u', 'v:closed'], ['v:sent', 'u'],
  ].map(([savedColumn, currentColumn], index) => ({
    section: 'kanban', object: 'Order', field: 'status', setting: 'columnMismatch',
    recordId: '61157829-f542-4621-b0b6-6b7cd8b715a' + index, savedColumn, currentColumn,
  }))
  const warningDetails = [
    { code: 'legacy_board_inactive', count: positions.length, examples: positions },
    { code: 'legacy_permission_admin', count: rights.length,
      examples: rights.map(setting => ({ section: 'permissions', role: 'sales_lead', setting })) },
    { code: 'legacy_view_color', count: 2, examples: [
      { section: 'list', object: 'Invoice', field: 'assignee.name', setting: 'tableColoring' },
    ] },
    { code: 'legacy_permission_module', count: 13, examples: [
      { section: 'permissions', role: 'sales_lead', setting: 'tasks.read' },
    ] },
  ]
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/admin/imports/legacy/**', route => {
    const { pathname, searchParams } = new URL(route.request().url())
    const step = pathname.split('/').at(-1)!
    requests.push(step)
    if (step === 'sections') return route.fulfill({ json: { selected, unsupported, restoreAvailable: true } })
    expect(searchParams.get('restore')).toBe('true')
    expect(searchParams.get('digest')).toBe(step === 'apply' ? digest : null)
    return route.fulfill({ json: {
      selected: [...selected, ...unsupported], unsupported: [], digest, objects: ['Invoice'], records: 3,
      revision: step === 'apply' ? 'accepted' : 'fixture',
      warnings: warningDetails.map(item => item.code), warningDetails,
    } })
  })
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: { revision: 'accepted' } }))
  await page.goto('/crm/backup')
  await page.getByLabel('Configuration file').setInputFiles({
    name: 'v1.zip', mimeType: 'application/octet-stream', buffer: Buffer.from('archive fixture'),
  })
  await page.getByRole('button', { name: 'Inspect archive' }).click()
  await page.getByRole('button', { name: 'Preview import' }).click()
  await expect(page.getByText('Import preview with warnings')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Apply transfer' })).toHaveCount(0)
  const previous = page.getByRole('region', { name: 'Positions in previous columns' })
  await previous.getByRole('button', { name: /Occurrences · 4/ }).click()
  const column = (key: string) => key === 'u' ? 'unassigned' : key.slice(2)
  for (const { recordId, savedColumn, currentColumn } of positions) {
    const row = previous.getByText(new RegExp('Order.*status.*Record ' + recordId))
    await expect(row).toContainText('Manual position from column ' + column(savedColumn))
    await expect(row).toContainText('Column from the record ' + column(currentColumn))
  }
  await previous.getByRole('button', { name: /Occurrences · 4/ }).click()
  const access = page.getByRole('region', { name: 'Access and data' })
  const admin = access.getByRole('button', { name: /Occurrences · 11/ })
  const permissions = access.getByRole('list', { name: 'Archive details' })
  await admin.click()
  await expect(permissions.getByRole('listitem')).toHaveCount(11)
  for (const right of rights) await expect(permissions).toContainText('Setting ' + right + ' (')
  await expect(permissions).toContainText('jobs.update (cancel and retry background jobs)')
  await admin.click()
  const toggle = access.getByRole('button', { name: /Occurrences · 13/ })
  const role = access.getByText(/Permissions.*Role sales_lead.*Setting tasks.read/)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.press('Enter')
  await expect(role).toBeVisible()
  await toggle.press('Space')
  await expect(role).toBeHidden()
  const appearance = page.getByRole('region', { name: 'Appearance' })
  await appearance.getByRole('button', { name: /Occurrences · 2/ }).click()
  await expect(appearance.getByText(/List.*Object Invoice.*Field assignee.name.*Setting tableColoring/)).toBeVisible()
  expect(requests).toEqual(['sections', 'preview'])
  await page.getByRole('button', { name: 'Transfer with omissions' }).click()
  await expect(page.getByText('Catalog revision matches the import receipt')).toBeVisible()
  await expect(page.getByText('Import completed with warnings')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Choose another archive' })).toHaveCount(0)
  await expect(page.locator('input[type=file]')).toHaveCount(0)
  await expect(page.getByText('Warnings · 3')).toBeVisible()
  await admin.click()
  await expect(permissions.getByRole('listitem')).toHaveCount(11)
  await admin.click()
  await toggle.click()
  await expect(role).toBeVisible()
  expect(requests).toEqual(['sections', 'preview', 'apply'])
})

test('metadata editing alone cannot open data transfer through new or legacy links', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { metadata: ['read', 'update'] },
  } }))
  const requests: string[] = []
  page.on('request', request => {
    if (request.url().includes('/api/web/admin/')) requests.push(request.url())
  })
  for (const path of ['/crm/backup', '/crm/settings/transfer', '/crm/settings/export', '/crm/settings/transfer-history']) {
    await page.goto(path)
    await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Data transfer', exact: true })).toHaveCount(0)
    await expect(page.getByRole('tablist', { name: 'Data transfer' })).toHaveCount(0)
    await expect(page.getByLabel('Configuration file')).toHaveCount(0)
  }
  expect(requests).toEqual([])
})

test('a running ZIP transfer becomes a readable error and stays in history after reopening', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const operation = {
    id: '1c575f49-85c3-493f-9539-f04e01f3cbaf', kind: 'legacy', startedAt: '2026-01-07T19:25:32Z',
    objects: 0, catalogs: 0, records: 0, warnings: 0,
  }
  let failed = false
  await page.route('**/api/web/admin/configuration/history*', route => route.fulfill({ json: [failed
    ? { ...operation, state: 'failed', finishedAt: '2026-01-07T19:25:35Z', error: 'import_conflict' }
    : { ...operation, state: 'running' },
  ] }))
  await page.goto('/crm/settings/transfer-history')
  const row = page.getByRole('row', { name: /ZIP import/ })
  await expect(row).toContainText('Running')
  await expect(row).not.toContainText('Records')
  failed = true
  await expect(row).toContainText('Failed')
  await expect(row).toContainText('Preview again before applying.')
  await page.getByRole('tab', { name: 'Import', exact: true }).click()
  await expect(page.getByLabel('Configuration file')).toBeVisible()
  await page.getByRole('tab', { name: 'Operation history' }).click()
  await expect(row).toContainText('Preview again before applying.')
})
