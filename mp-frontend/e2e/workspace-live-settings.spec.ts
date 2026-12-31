import type { WebSocketRoute } from '@playwright/test'
import { expect, test } from './iam'
import { actions, id, openLiveWorkspace, schema, watchWorkspace, workspaceRoutes } from './workspace-fixture'

test.use({ locale: 'ru-RU' })

test('workspace changes reach two tabs, retain neighboring input and flag simultaneous edits', async ({ page, context, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const other = await context.newPage()
  await iam.attach(other)
  const state = {
    aclRevision: 1, canManage: true, personal: { revision: 0, values: {} },
    workspace: { revision: 1, formatVersion: 1, values: { timeZone: 'UTC', displayFormat: 'national' } },
  }
  const tabs = await Promise.all([page, other].map(async tab => {
    const channel = await watchWorkspace(tab)
    await tab.route('**/api/web/workspace', route => route.fulfill({ json: state }))
    await openLiveWorkspace(tab, '/crm/general')
    const zone = tab.getByRole('combobox', { name: 'Часовой пояс CRM' })
    await expect(zone).toHaveValue('UTC')
    await expect.poll(() => channel.sessions.length).toBe(1)
    return { channel, zone, phone: tab.getByRole('combobox', { name: 'Отображение телефона' }) }
  }))
  await tabs[0].zone.fill('Tokyo')
  await page.getByRole('option', { name: 'Asia/Tokyo' }).click()
  state.workspace.revision++
  state.workspace.values.displayFormat = 'compact'
  for (const { channel, phone } of tabs) {
    channel.notify('workspace')
    await expect(phone).toContainText('Без разделителей')
  }
  await expect(tabs[0].zone).toHaveValue('Asia/Tokyo')
  state.workspace.revision++
  state.workspace.values.timeZone = 'Europe/Moscow'
  for (const { channel } of tabs) channel.notify('workspace')
  await expect(tabs[1].zone).toHaveValue('Europe/Moscow')
  const conflict = page.getByRole('alert').filter({ hasText: 'Настройки на сервере изменились' })
  await expect(conflict).toContainText('На сервере · Europe/Moscow')
  await expect(conflict).toContainText('Ваше значение · Asia/Tokyo')
  await expect(tabs[0].zone).toHaveValue('Asia/Tokyo')
  expect(iam.requests.filter(req => req.method() === 'PUT')).toHaveLength(0)
  await conflict.getByRole('button', { name: 'Загрузить с сервера' }).click()
  await expect(tabs[0].zone).toHaveValue('Europe/Moscow')
})

for (const scenario of [
  { name: 'currency', label: 'Валюта по умолчанию', field: 'defaultCurrency', choices: 'availableCurrencies',
    unavailable: 'EUR', allowed: 'USD', search: 'EUR', replacement: 'USD', live: true },
  { name: 'phone region', label: 'Регион по умолчанию', field: 'defaultCountry', choices: 'availableCountries',
    unavailable: 'DE', allowed: 'KZ', search: 'Германия', replacement: 'Казахстан', live: false },
]) {
  for (const revert of [false, true]) test('a concurrently restricted ' + scenario.name + (revert
    ? ' allows returning to the server value and leaving after a conflict'
    : ' requires a new default before saving'), async ({ page, iam }) => {
    iam.state = 'authenticated'
    iam.canManageTheme = true
    const channel = await watchWorkspace(page)
    const live = scenario.live && !revert
    const state = { aclRevision: 1, canManage: true, personal: { revision: 0, values: {} },
      workspace: { revision: 1, formatVersion: 1, values: { timeZone: 'UTC', ...(revert && scenario.live && { defaultCurrency: 'USD' }) } } }
    const writes: object[] = []
    await page.route('**/api/web/{admin/,}workspace', route => {
      if (route.request().method() === 'PUT') {
        const data = route.request().postDataJSON()
        writes.push(data)
        if (data.revision !== state.workspace.revision) return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
        state.workspace = { ...data, revision: data.revision + 1 }
      }
      return route.fulfill({ json: state })
    })
    await page.goto('/crm/general')
    const value = page.getByRole('combobox', { name: scenario.label })
    const save = page.getByRole('button', { name: 'Сохранить', exact: true })
    await value.fill(scenario.search)
    await page.getByRole('option', { name: new RegExp(scenario.search) }).click()
    await expect.poll(() => channel.sessions.length).toBe(1)
    state.workspace = { ...state.workspace, revision: 2, values: { ...state.workspace.values, [scenario.choices]: [scenario.allowed] } }
    if (live) channel.notify('workspace')
    else await save.click()
    const conflict = page.getByRole('alert').filter({ hasText: 'Настройки на сервере изменились' })
    await expect(conflict).toContainText('Ваше значение · ' + scenario.unavailable)
    await expect(conflict.getByRole('button', { name: 'Применить к новой версии' })).toHaveCount(0)
    expect(writes).toHaveLength(live ? 0 : 1)
    await value.click()
    await expect(page.getByRole('option', { name: new RegExp(scenario.search) })).toHaveCount(0)
    if (revert) {
      await page.getByRole('option', { name: scenario.live ? /USD/ : 'Без региона' }).click()
      await expect(conflict).toHaveCount(0)
      await expect(save).toBeDisabled()
      await page.locator('a[href="/crm/settings"]').click()
      await expect(page).toHaveURL('/crm/settings')
      expect(writes).toHaveLength(1)
      return
    }
    await page.getByRole('option', { name: new RegExp(scenario.replacement) }).click()
    await save.click()
    await expect(page.getByText('Настройки сохранены')).toBeVisible()
    expect(state.workspace).toEqual({ revision: 3, formatVersion: 1, values: {
      timeZone: 'UTC', [scenario.choices]: [scenario.allowed], [scenario.field]: scenario.allowed,
    } })
  })
}

test('rechecks a suspended workspace, rejects old replies and restores lost access on reconnect', async ({ page, iam }) => {
  iam.state = 'authenticated'
  // An older theme read must not confer rights removed from the workspace.
  iam.canManageTheme = true
  let allowed = true
  let aclRevision = 1
  let delay = false
  let release!: () => void
  let blocked = false
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/workspace', async route => {
    const json = {
      aclRevision, canManage: allowed, adminActions: allowed ? undefined : {},
      workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 0, values: {} },
    }
    if (delay) {
      blocked = true
      delay = false
      await pending
    }
    await route.fulfill({ json })
  })
  const { sessions, notify } = await watchWorkspace(page)
  await page.goto('/crm/profile')
  const general = page.locator('[data-shell=menu]').getByRole('button', { name: 'Общие' })
  await expect(general).toBeVisible()
  await expect.poll(() => sessions.length).toBe(1)
  delay = true
  notify('workspace')
  await expect.poll(() => blocked).toBe(true)
  allowed = false
  aclRevision++
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(general).toHaveCount(0)
  await expect.poll(() => sessions.length).toBe(2)
  release()
  await sessions.at(-1)!.close()
  const connected = sessions.length
  await expect.poll(() => sessions.length).toBeGreaterThan(connected)
  await expect(general).toHaveCount(0)
  allowed = true
  aclRevision++
  const before = sessions.length
  await sessions.at(-1)!.close()
  await expect.poll(() => sessions.length).toBeGreaterThan(before)
  await expect(general).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Полное имя' })).toBeVisible()
})

test('keeps a local name on a conflicting profile change and ignores a late confirmation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let name = 'Anne'
  let version = 1
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const { sessions, notify } = await watchWorkspace(page)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    aclRevision: 1, canManage: false, adminActions: {},
    workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 0, values: {} },
  } }))
  await page.route('**/api/web/profile', async route => {
    if (route.request().method() === 'PUT') {
      name = route.request().postDataJSON().name
      version++
      const json = { subjectId: iam.subjectId, ...iam.profile, name, version }
      await pending
      return route.fulfill({ json })
    }
    await route.fulfill({ json: { subjectId: iam.subjectId, ...iam.profile, name, version } })
  })
  await page.goto('/crm/profile')
  const input = page.getByRole('textbox', { name: 'Полное имя' })
  const menu = page.locator('[data-shell=menu]').getByRole('button', { name: 'Меню пользователя' })
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  await expect(input).toHaveValue(name)
  await expect.poll(() => sessions.length).toBe(1)
  await input.fill('Local')
  await save.click()
  await expect.poll(() => version).toBe(2)
  name = 'Remote'
  version++
  notify('profile')
  await expect(menu).toContainText(name)
  release()
  await expect(input).toHaveValue(name)
  await input.fill('My draft')
  name = 'Another'
  version++
  notify('profile')
  await expect(menu).toContainText(name)
  await expect(input).toHaveValue('My draft')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(save).toBeDisabled()
})

test('two open cards follow the menu, schema, layout, views and revoked CRM access', async ({ page, context, iam }) => {
  iam.state = 'authenticated'
  const other = await context.newPage()
  await iam.attach(other)
  let allowed = true
  let revision = 1
  let membership = 0
  let label = 'Orders'
  let name = 'First'
  let stage = true
  const tabs = await Promise.all([page, other].map(async tab => {
    await tab.setViewportSize({ width: 1720, height: 900 })
    await workspaceRoutes(tab)
    const streams = new Map<WebSocketRoute, number>()
    const channel = await watchWorkspace(tab, socket => {
      const selection = 1 + (streams.get(socket) ?? 0)
      streams.set(socket, selection)
      socket.onClose(() => streams.delete(socket))
      const row = { id, version: 1, values: { name: 'Example', stage: 'new' } }
      socket.send(JSON.stringify({ type: selection === 1 ? 'ready' : 'update', selection, cursor: 1,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
    await tab.route('**/api/web/workspace', route => route.fulfill({ json: {
      aclRevision: revision + membership, canManage: false, adminActions: allowed ? { crm: ['read'] } : {},
      workspace: { revision, formatVersion: 1, values: { navigation: [
        { id: 'object-Order', kind: 'object', objectKey: 'Order', parentId: null, label },
      ] } }, personal: { revision: 0, values: {} },
    } }))
    const model = () => ({ ...schema, revision: String(revision), fields: { ...schema.fields,
      name: { ...schema.fields.name, settings: { label: 'Field ' + revision } },
    } })
    await tab.route('**/api/web/records', route => route.fulfill({ json: {
      revision: String(revision), items: allowed ? [{ object: 'Order', navigation: true, label: 'Orders',
        actions: revision === 1 ? actions : ['read'] }] : [],
    } }))
    await tab.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model() }))
    await tab.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
      revision: String(revision), items: [{ id, version: 1, actions: revision === 1 ? actions : ['read'] }],
    } }))
    await tab.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
      items: [{ id, name, version: revision, editable: false, scope: 'shared' }], preferences: { version: 0, favorites: [] },
      canCreatePersonal: false, canCreateShared: false,
    } }))
    await tab.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
      schema: model(), layout: { revision: String(revision), version: stage ? 1 : 2,
        fields: stage ? ['name', 'stage'] : ['name'], content: [{ title: 'Main', groups: [
          { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields',
            rows: stage ? [['name'], ['stage']] : [['name']] },
        ] }] },
    } }))
    await tab.goto('/crm/Order')
    await tab.getByRole('table').getByRole('link', { name: 'Example', exact: true }).click()
    const card = tab.getByRole('region', { name: 'Карточка' })
    await expect(card.locator('[data-placement=stage]')).toBeVisible()
    await expect(tab.getByRole('tab', { name })).toBeVisible()
    await expect.poll(() => channel.sessions.length + streams.size).toBe(3)
    return { tab, channel, card, menu: tab.locator('[data-shell=menu]'), streams }
  }))
  label = 'Approved'
  name = 'Shared'
  stage = false
  for (const { tab, channel, card, menu } of tabs) {
    channel.notify('workspace', 'views', 'layout')
    await expect(menu.getByRole('button', { name: label })).toBeVisible()
    await expect(tab.getByRole('tab', { name })).toBeVisible()
    await expect(card.locator('[data-placement=stage]')).toHaveCount(0)
  }
  revision++
  const resync = JSON.stringify({ type: 'resync', cursor: 0, personal: true, presence: [] })
  for (const { tab, channel, card, streams } of tabs) {
    channel.sessions[0].send(resync)
    streams.forEach((_, socket) => socket.send(resync))
    await expect(card).toContainText('Field 2')
    await expect(tab.getByRole('table')).toContainText('Field 2')
    await expect(tab.getByRole('button', { name: 'Новая запись' })).toHaveCount(0)
  }
  // A membership edit retires the live selection without changing metadata.
  membership++
  for (const { tab, channel, streams } of tabs) {
    const previous = [...streams.keys()]
    channel.sessions[0].send(resync)
    previous.forEach(socket => socket.send(resync))
    await expect.poll(() => [...streams.keys()].filter(socket => !previous.includes(socket)).length).toBe(2)
    await expect(tab.getByRole('table').getByRole('link', { name: 'Example', exact: true })).toBeVisible()
  }
  revision++
  allowed = false
  for (const { tab, channel, card, menu } of tabs) {
    channel.sessions[0].send(resync)
    channel.sessions[0].send(resync)
    await expect(card).toHaveCount(0)
    await expect(menu.getByRole('button', { name: label })).toHaveCount(0)
    await expect(tab).toHaveURL('/crm/profile')
    await expect(tab.getByText('Example', { exact: true })).toHaveCount(0)
    await expect(tab.getByText(/Запись недоступна/)).toBeVisible()
    await expect(tab.getByRole('table')).toHaveCount(0)
  }
  await page.goto('/crm/Order')
  await expect(page).toHaveURL('/crm/profile')
  await expect(page.getByText(/Нет доступа или элемент больше недоступен/)).toBeVisible()
  await page.reload()
  await expect(page).toHaveURL('/crm/profile')
  await expect(page.getByText(/Нет доступа или элемент больше недоступен/)).toHaveCount(0)
  await page.goBack()
  await expect(page).toHaveURL('/crm/profile')
})
