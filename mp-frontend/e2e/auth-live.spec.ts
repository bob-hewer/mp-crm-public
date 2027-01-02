import { expect, test, type Locator, type Page } from '@playwright/test'
import product from '../../package.json' with { type: 'json' }
import { checkSearchContacts } from './search-contacts-live'
import { checkSearchTags } from './search-tags-live'
import { openUserMenu } from './user-menu'
import { checkCardSources } from './card-sources-live'
import { checkTaskTypes } from './task-types-live'
import { checkCalendarCreation } from './calendar-create-live'
import { checkKanban, checkPipelineBoard, checkRecordBoard } from './kanban-live'

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? ''
const login = process.env.MPCRM_E2E_LOGIN?.trim() ?? ''
const password = process.env.MPCRM_E2E_PASSWORD ?? ''
const local = /^http:\/\/localhost:[1-9]\d{0,4}\/?$/.test(baseURL) && URL.canParse(baseURL)

test.skip(!local || !login || !password, 'Live sign-in requires a localhost URL with a port and an existing test account.')
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

// Playwright includes fill() values in action titles and failure reports.
async function enterCredential(field: Locator, value: string) {
  await expect(field).toBeEditable()
  await field.focus()
  await field.evaluate((input, text) => {
    if (!(input instanceof HTMLInputElement)) throw new Error('Expected a sign-in input')
    input.setRangeText(text, 0, input.value.length, 'end')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, value)
}

async function checkWithCleanup(page: Page, name: string, check: () => Promise<void>, cleanup: () => Promise<void>) {
  try {
    await test.step(name, check)
  } catch (failure) {
    // A timeout can close the page. Cleanup on a still-open page is best
    // effort after a failure, so the original step and assertion survive.
    if (!page.isClosed()) await cleanup().catch(() => {})
    throw failure
  }
  await cleanup()
}

async function checkGoogleSignIn(page: Page, configured: boolean) {
  await page.getByRole('button', { name: /^(Connect|Подключить) Google Drive$/ }).click()
  const editor = page.getByRole('dialog', { name: /Google Drive/ })
  await expect(editor.getByLabel(/Service account key|Ключ сервисного аккаунта/)).toBeAttached()
  const signIn = editor.getByRole('button', { name: /^(Sign in with Google|Войти через Google)$/ })
  if (configured) {
    let attempts = 0
    const start = '**/api/web/admin/storage/oauth/start'
    await page.route(start, route => { attempts++; return route.abort() })
    await page.route('https://accounts.google.com/**', route => { attempts++; return route.abort() })
    await signIn.click()
    const warning = page.getByRole('alertdialog', { name: /^(Full access to|Полный доступ к) Google Drive$/ })
    await expect(warning).toContainText(/outside the selected folder|за пределами выбранной папки/)
    await warning.getByRole('button', { name: /^(Cancel|Отмена)$/ }).click()
    await expect(warning).toHaveCount(0)
    await expect(signIn).toBeVisible()
    await expect(page).toHaveURL('/crm/storage-connections')
    expect(attempts).toBe(0)
    await page.unroute(start)
  } else {
    await expect(signIn).toHaveCount(0)
  }
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
}

async function checkStorageSignIn(page: Page, configured: boolean) {
  const catalog = new URL('/crm/storage-connections', baseURL).href
  // The first response headers can belong to a canceled request. Read only a
  // completed GET issued by this catalog, after the previous page is gone.
  const providers = page.waitForEvent('requestfinished', request =>
    request.method() === 'GET' && request.url().endsWith('/api/web/admin/storage/oauth') && request.headers().referer === catalog)
  await page.goto(catalog)
  const response = await (await providers).response()
  expect(response?.status()).toBe(200)
  expect(await response!.json()).toEqual(configured ? ['google_drive', 'yandex_disk'] : [])
  await expect(page.getByRole('heading', { name: /^(Connections|Подключения)\s*0$/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /^(Add local folder|Локальная папка)$/ })).toHaveCount(0)
  await checkGoogleSignIn(page, configured)
  await checkYandexSignIn(page, configured)
}

// Only the Yandex consent screen is synthetic. The installed CRM owns the
// callback, the session, the unchanged catalog and the live client settings.
async function checkYandexSignIn(page: Page, configured: boolean) {
  const connect = page.getByRole('button', { name: /^(Connect Yandex Disk|Подключить Яндекс Диск)$/ })
  if (!configured) {
    await expect(connect).toHaveCount(0)
    return
  }
  await connect.click()
  const dialog = page.getByRole('dialog', { name: /Yandex Disk|Яндекс Диск/ })
  await expect(dialog.getByLabel(/^(Access token|Токен доступа)$/)).toHaveCount(0)
  await page.route('https://oauth.yandex.ru/**', route => {
    if (!route.request().isNavigationRequest()) return route.abort()
    const target = new URL(route.request().url())
    const callback = new URL('/api/web/admin/storage/oauth/yandex_disk/callback', baseURL)
    expect(target.searchParams.get('redirect_uri')).toBe(callback.href)
    callback.searchParams.set('state', target.searchParams.get('state') ?? '')
    callback.searchParams.set('error', 'access_denied')
    return route.fulfill({ contentType: 'text/html', body: '<a href="' + callback.href + '">Decline</a>' })
  })
  await dialog.getByRole('button', { name: /^(Sign in with Yandex|Войти через Яндекс)$/ }).click()
  await page.getByRole('link', { name: 'Decline' }).click()
  await expect(dialog).toContainText(/Sign-in canceled|Вход отменён/)
  await expect(page).toHaveURL('/crm/storage-connections')
  await page.keyboard.press('Escape')
}

async function checkOutgoingEditor(page: Page) {
  await page.goto('/crm/webhooks')
  const title = /^(New webhook|Создать вебхук)$/
  await page.getByRole('button', { name: title }).click()
  const dialog = page.getByRole('dialog', { name: title })
  await expect(dialog.getByRole('textbox', { name: /Webhook name|Название вебхука/ })).toBeEditable()
  await expect(dialog.getByText(/WORKFLOW_HTTP_ORIGINS/)).toBeVisible()
  await expect(dialog.getByRole('switch', { name: /^(Primary address|Основной адрес)$/ })).toBeChecked()
  await expect(dialog.getByRole('button', { name: /^(Add address|Добавить адрес)$/ })).toBeDisabled()
  await dialog.getByRole('combobox', { name: /^(Request body|Тело запроса)$/ }).click()
  for (const name of [/Custom body|Произвольное тело/, /Entire record|Вся запись/, /Selected fields|Выбранные поля/, /Changes only|Только изменения/]) {
    await expect(page.getByRole('option', { name })).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('button', { name: /^(Save|Сохранить)$/ })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
}

async function previewDisabledWebhook(page: Page, marker: string) {
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: /^(Sample record|Запись для примера)$/ }).click()
  await page.getByRole('option', { name: marker, exact: true }).click()
  const response = page.waitForResponse('**/api/web/admin/outgoing/preview')
  await dialog.getByRole('button', { name: /^(Preview request|Предпросмотр запроса)$/ }).click()
  const preview = await response
  expect(preview.status()).toBe(200)
  const sample = await preview.json()
  expect(JSON.parse(sample.body)).toEqual([expect.objectContaining({ object: 'ContainerSave', event: 'test' })])
  expect(sample.items).toEqual([{ destination: 'primary' }, { destination: 'additional' }])
  await expect(dialog.getByRole('button', { name: /^(Send test request|Отправить тестовый запрос)$/ })).toBeEnabled()
  await expect(dialog).not.toContainText('/disabled')
}

const actionField = /^(Action|Экшен)$/
const addAction = /^(Add action|Добавить экшен)$/

async function createAction(page: Page, key: string, label: string, scope: 'record' | 'global' | 'selection') {
  const dialog = page.getByRole('dialog', { name: addAction })
  await dialog.getByRole('textbox', { name: /^(Name|Название)$/ }).fill(label)
  await dialog.getByRole('textbox', { name: /^(Key|Ключ)$/ }).fill(key)
  await expect(dialog.getByRole('combobox', { name: /^(Automation|Автоматизация)$/ })).toHaveCount(0)
  if (scope === 'global') {
    await dialog.getByRole('switch', { name: /^(Global action|Глобальный экшен)$/ }).click()
    await expect(dialog.getByRole('combobox', { name: /^(Object|Объект|Run for|Область запуска)$/ })).toHaveCount(0)
  }
  if (scope === 'selection') {
    await dialog.getByRole('combobox', { name: /^(Run for|Область запуска)$/ }).click()
    await page.getByRole('option', { name: /^(Selected records|Выбранные записи)$/ }).click()
    await dialog.getByRole('textbox', { name: /^(Button text|Текст кнопки)$/ }).fill('Review selected')
    await dialog.getByRole('button', { name: /^(Choose icon|Выбрать иконку)$/ }).click()
    await page.getByRole('combobox', { name: /^(Search icons|Поиск иконок)$/ }).fill('check')
    await page.getByRole('option', { name: 'check', exact: true }).click()
  }
  const write = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/api/web/admin/workflow-actions/' + key))
  await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
  const applied = await write
  expect(applied.status()).toBe(200)
  const command = await applied.json()
  expect(command).toMatchObject({ key, revision: 1, published: 0, settings: {
    label, scope, placements: ['button'], object: scope === 'global' ? '' : 'ContainerSave',
    ...scope === 'selection' && { button: { label: 'Review selected', icon: 'check' } },
  } })
  expect(command).not.toHaveProperty('process')
  expect(command).not.toHaveProperty('outgoingId')
  await expect(dialog).toHaveCount(0)
}

async function checkDisabledOutgoingRule(page: Page, origin: string, marker: string) {
  await page.goto('/crm/webhooks')
  const label = 'Disabled order rule ' + crypto.randomUUID()
  await page.getByRole('button', { name: /^(New webhook|Создать вебхук)$/ }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('button', { name: /^(Publish|Опубликовать)$/ })).toBeDisabled()
  await dialog.getByRole('textbox', { name: /Webhook name|Название вебхука/ }).fill(label)
  await dialog.getByRole('combobox', { name: /^(Object|Объект)$/ }).click()
  await page.getByRole('option', { name: 'ContainerSave', exact: true }).click()
  const trigger = dialog.getByRole('combobox', { name: /^(Trigger type|Тип триггера)$/ })
  const update = /^(Update record|Изменение записи)$/
  await trigger.click()
  await page.getByRole('option', { name: update }).click()
  await dialog.getByRole('textbox', { name: /Path starting|Путь от/ }).fill('/disabled')
  await dialog.getByRole('button', { name: /^(Add address|Добавить адрес)$/ }).click()
  const additional = dialog.getByRole('group', { name: /^(Additional address|Дополнительный адрес)$/ })
  await additional.getByRole('textbox').fill('/disabled-other')
  await additional.getByRole('switch').click()
  await dialog.getByRole('combobox', { name: /^(Request body|Тело запроса)$/ }).click()
  await page.getByRole('option', { name: /^(Entire record|Вся запись) / }).click()
  const batch = dialog.getByRole('switch', { name: /^(Batch delivery|Пакетная отправка)$/ })
  const size = dialog.getByRole('textbox', { name: /^(Batch size|Размер пакета)$/ })
  await expect(batch).not.toBeChecked()
  await batch.click()
  await size.fill('12')
  const rate = dialog.getByRole('switch', { name: /^(Rate limit|Ограничение частоты)$/ })
  const requests = dialog.getByRole('textbox', { name: /^(Requests|Число запросов)$/ })
  await expect(rate).not.toBeChecked()
  await rate.click()
  await requests.fill('7')
  await dialog.getByRole('combobox', { name: /^(Period|Период)$/ }).click()
  await page.getByRole('option', { name: /^(Minute|Минута)$/ }).click()
  const response = page.waitForResponse(r => r.url().endsWith('/api/web/admin/outgoing') && r.request().method() === 'POST')
  await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
  const saved = await response
  expect(saved.status()).toBe(201)
  const rule = await saved.json()
  expect(rule).toMatchObject({ label, active: false, object: 'ContainerSave', trigger: { events: ['update'] },
    http: { origin, bodyMode: 'record', batchSize: 12, rateLimit: { requests: 7, period: 'minute' } },
    additional: { origin, active: false, keepURL: true } })
  expect(rule.additional).not.toHaveProperty('url')
  await expect(dialog).toHaveCount(0)
  await page.reload()
  const row = page.getByRole('article').filter({ hasText: label })
  await row.getByRole('button', { name: /^(Edit webhook|Изменить вебхук)$/ }).click()
  await expect(trigger).toHaveText(update)
  await expect(batch).toBeChecked()
  await expect(size).toHaveValue('12')
  await expect(rate).toBeChecked()
  await expect(requests).toHaveValue('7')
  await expect(additional.getByRole('switch')).not.toBeChecked()
  await expect(additional.getByRole('button', { name: /^(Replace URL|Заменить URL)$/ })).toBeVisible()
  await expect(dialog.getByText(/^(Not published|Не опубликовано)$/)).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: /^(Tracked fields|Отслеживаемые поля)$/ })).toBeVisible()
  await previewDisabledWebhook(page, marker)
  await expect(rate).toBeChecked()
  await expect(requests).toHaveValue('7')
  const history = await page.request.get('/api/web/admin/outgoing/' + rule.id + '/history')
  expect(history.status()).toBe(200)
  expect((await history.json()).items).toEqual([])
  const key = 'send' + crypto.randomUUID().replaceAll('-', '')
  await trigger.click()
  await page.getByRole('option', { name: actionField }).click()
  await dialog.getByRole('button', { name: addAction }).click()
  await createAction(page, key, label, 'record')
  await expect(dialog.getByRole('combobox', { name: actionField })).toContainText(key)
  const unchanged = await page.request.get('/api/web/admin/outgoing/' + rule.id)
  expect(unchanged.status()).toBe(200)
  expect(await unchanged.json()).toEqual(rule)
  const subscribe = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/api/web/admin/outgoing/' + rule.id))
  await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
  const updated = await subscribe
  expect(updated.status()).toBe(200)
  expect(await updated.json()).toMatchObject({ id: rule.id, actionKey: key, active: false, object: 'ContainerSave', scope: 'record' })
  await expect(dialog).toHaveCount(0)
  const catalog = await page.request.get('/api/web/actions')
  expect(catalog.status()).toBe(200)
  expect((await catalog.json()).items).toContainEqual(expect.objectContaining({ key, disabled: true }))
}

// Use a separate cookie jar and an invited reader on the disposable installation.
async function taskReader(page: Page, peer: Page, token: string, roleKey: 'taskReader' | 'boardReader' = 'taskReader') {
  const origin = new URL(baseURL).origin
  const credentials = { login: 'reader-' + crypto.randomUUID() + '@example.com', password: crypto.randomUUID() }
  const headers = { origin, 'x-csrf-token': token }
  const invitation = await page.request.post('/api/web/admin/iam/invitations', {
    headers, data: { login: credentials.login },
  })
  expect(invitation.status()).toBe(201)
  const key = new URLSearchParams(new URL((await invitation.json()).url).hash.slice(1)).get('invitationKey')
  const registered = await peer.request.post('/api/web/iam/register', {
    headers: { origin }, data: { ...credentials, invitationKey: key },
  })
  expect(registered.status()).toBe(201)
  const challenge = await peer.request.post('/api/web/iam/login/challenge', { headers: { origin } })
  expect(challenge.status()).toBe(200)
  const signedIn = await peer.request.post('/api/web/iam/login', {
    headers: { origin, 'x-csrf-token': (await challenge.json()).csrfToken }, data: credentials,
  })
  expect(signedIn.status()).toBe(200)
  const { subjectId } = await (await peer.request.get('/api/web/iam/auth')).json()
  // Keep folder visibility on the built-in navigation grants. Only the
  // named board scenario needs explicit read access to boards and stages.
  const role = await page.request.post('/api/web/records/Role', { headers, data: {
    values: { key: roleKey, name: roleKey === 'taskReader' ? 'Task reader' : 'Board reader', users: [{ id: subjectId }] },
  } })
  expect(role.status()).toBe(201)
  const endpoint = '/api/web/admin/acl/roles/' + roleKey
  const { definition, revision, roleId } = await (await page.request.get(endpoint)).json()
  definition.admin.tasks.read = true
  const read = [{ roleId, action: 'read', scope: 'all' }]
  const saved = await page.request.put(endpoint, { headers, data: {
    definition, revision, policies: { Task: read, ...roleKey === 'boardReader' && { TaskBoard: read, TaskStage: read } },
  } })
  expect(saved.status()).toBe(204)
  await peer.goto('/crm/tasks/all')
  await expect(peer.getByRole('button', { name: /^(Add · Personal|Добавить · Личные)$/ })).toBeVisible()
  await expect(peer.getByRole('button', { name: /^(Add · Shared|Добавить · Общие)$/ })).toHaveCount(0)
  return subjectId as string
}

async function checkTaskMenu(page: Page, marker: string) {
  const session = await (await page.request.get('/api/web/iam/auth')).json()
  const peer = await page.context().browser()!.newPage({ baseURL })
  const section = (tab: Page, personal: boolean) => tab.locator('[data-shell=menu]').getByRole('group', {
    name: personal ? /^(Personal|Личные)$/ : /^(Shared|Общие)$/,
  })
  const button = (tab: Page, personal: boolean, name: string) => section(tab, personal).getByRole('button', { name, exact: true })
  async function create(tab: Page, personal: boolean, folder: boolean, name: string) {
    const group = section(tab, personal)
    await group.getByRole('button', { name: /^(Add|Добавить) · / }).click()
    await tab.getByRole('menuitem', { name: folder ? /^(Folder|Папка)$/ : /^(List|Список)$/ }).click()
    const input = group.getByRole('textbox', { name: /^(Menu label|Название в меню)$/ })
    await expect(input).toBeFocused()
    await input.fill(name)
    const saved = tab.waitForResponse(personal && folder ? '**/workspace/preferences' :
      folder ? '**/records/TaskFolder' : '**/records/TaskList')
    await input.press('Enter')
    const response = await saved
    expect(response.status()).toBe(personal && folder ? 200 : 201)
    await expect(button(tab, personal, name)).toBeVisible()
    return response.json()
  }
  async function update(list: { id: string; version: number }, values: object) {
    const result = await page.request.patch('/api/web/records/TaskList/' + list.id, {
      headers: { origin: new URL(baseURL).origin, 'x-csrf-token': session.csrfToken, 'idempotency-key': crypto.randomUUID() },
      data: { values, version: list.version },
    })
    expect(result.status()).toBe(200)
    list.version = (await result.json()).version
  }
  async function placePersonal(tab: Page, list: string, folder: string) {
    await section(tab, true).getByRole('button', { name: new RegExp(' · ' + list + '$') }).click()
    await tab.getByRole('menuitem', { name: /^(Move to folder|Переместить в папку)$/ }).hover()
    const saved = tab.waitForResponse('**/workspace/preferences')
    await tab.getByRole('menuitem', { name: folder, exact: true }).click()
    expect((await saved).status()).toBe(200)
    const collapsed = tab.waitForResponse('**/workspace/preferences')
    await button(tab, true, folder).click()
    expect((await collapsed).status()).toBe(200)
    await expect(button(tab, true, folder)).toHaveAttribute('aria-expanded', 'false')
    await expect(button(tab, true, list)).toBeHidden()
  }
  try {
    const reader = await taskReader(page, peer, session.csrfToken)
    await page.goto('/crm/tasks/all')
    const personal = 'personal-' + marker
    const common = 'shared-' + marker
    const name = 'team-' + marker
    const privateList = 'private-' + marker
    await create(peer, true, false, privateList)
    await create(page, true, true, personal)
    const folder = await create(page, false, true, common)
    await expect(button(peer, false, common)).toBeVisible()
    const list = await create(page, false, false, name)
    await page.reload()
    await peer.reload()
    await expect(button(page, true, personal)).toBeVisible()
    await expect(button(page, false, common)).toBeVisible()
    await expect(button(page, false, name)).toBeVisible()
    await expect(button(peer, false, common)).toBeVisible()
    await expect(button(peer, false, name)).toBeVisible()
    await expect(button(peer, true, personal)).toHaveCount(0)
    await expect(button(peer, true, privateList)).toBeVisible()
    await expect(button(page, true, privateList)).toHaveCount(0)
    const guestFolder = 'reader-' + marker
    const invitation = 'invited-' + marker
    await create(peer, true, true, guestFolder)
    const invited = await create(page, true, false, invitation)
    await placePersonal(page, invitation, personal)
    await update(invited, { sharingEnabled: true, members: [{ id: reader }] })
    await expect(button(peer, true, invitation)).toBeVisible()
    await expect(button(peer, true, personal)).toHaveCount(0)
    await placePersonal(peer, invitation, guestFolder)
    await page.reload()
    await peer.reload()
    await expect(button(page, true, personal)).toHaveAttribute('aria-expanded', 'false')
    await expect(button(peer, true, guestFolder)).toHaveAttribute('aria-expanded', 'false')
    await expect(button(page, true, guestFolder)).toHaveCount(0)
    await expect(button(peer, true, personal)).toHaveCount(0)
    await button(page, true, personal).click()
    await expect(button(page, true, invitation)).toBeVisible()
    await expect(button(peer, true, invitation)).toBeHidden()
    await button(peer, true, guestFolder).click()
    await expect(button(peer, true, invitation)).toBeVisible()

    const renamed = 'renamed-' + marker
    await section(page, false).getByRole('button', { name: new RegExp(' · ' + common + '$') }).click()
    await page.getByRole('menuitem', { name: /^(Rename|Переименовать)$/ }).click()
    const input = section(page, false).getByRole('textbox', { name: /^(Menu label|Название в меню)$/ })
    await expect(input).toHaveValue(common)
    await input.fill(renamed)
    await input.press('Enter')
    await expect(button(peer, false, renamed)).toBeVisible()
    await expect(section(peer, false).getByRole('button', { name: new RegExp(' · ' + renamed + '$') })).toHaveCount(0)

    // A clipped folder exposes only its reorder edge. Center the section
    // so the pointer actually lands inside the folder, away from autoscroll.
    const source = button(page, false, name)
    const destination = button(page, false, renamed)
    await expect(source).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowRight/)
    await section(page, false).evaluate(group => group.scrollIntoView({ block: 'center' }))
    await expect(source).toBeInViewport({ ratio: 1 })
    await expect(destination).toBeInViewport({ ratio: 1 })
    const moved = page.waitForResponse('**/records/TaskList/' + list.id)
    await source.dragTo(destination)
    const response = await moved
    expect(response.status()).toBe(200)
    expect(response.request().postDataJSON()).toEqual({ version: list.version, values: { folderId: folder.id } })
    list.version = (await response.json()).version
    await expect(button(peer, false, name)).toBeVisible()
    await update(list, { members: [{ id: session.subjectId }] })
    await expect(button(peer, false, name)).toHaveCount(0)
    await expect(button(peer, false, renamed)).toHaveCount(0)
    await expect(button(page, false, renamed)).toBeVisible()

    const second = 'second-' + marker
    const readable = await create(page, false, false, second)
    await update(readable, { folderId: folder.id })
    await expect(button(peer, false, renamed)).toBeVisible()
    await expect(button(peer, false, second)).toBeVisible()
    await expect(button(peer, false, name)).toHaveCount(0)
    await update(readable, { folderId: null })
    await expect(button(peer, false, renamed)).toHaveCount(0)
    await update(list, { folderId: null })
    await expect(button(peer, false, renamed)).toBeVisible()
    await expect(button(peer, false, name)).toHaveCount(0)
    await test.step('Inbox across sessions', () => checkTaskInbox(page, peer, reader, list.id, marker))
    await test.step('Configure task search fields', () => checkSearchFields(page, peer, session.csrfToken, marker))
  } finally {
    await peer.close()
  }
}

async function checkTaskInbox(page: Page, peer: Page, reader: string, listId: string, marker: string) {
  const session = await (await page.request.get('/api/web/iam/auth')).json()
  const name = 'inbox-' + marker
  const row = peer.getByRole('button', { name, exact: true })
  const lane = (id: string) => page.locator('[data-column="' + id + '"]')
  await Promise.all([page.goto('/crm/tasks/inbox'), peer.goto('/crm/tasks/inbox')])
  await expect(peer.getByRole('tab', { name: /^(List|Список)$/ })).toBeVisible()
  const entry = page.getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ })
  const saved = page.waitForResponse('**/records/Task/drafts/*/save')
  await entry.fill(name)
  await entry.press('Enter')
  const task = await (await saved).json()
  await expect(row).toBeVisible()
  await page.getByRole('tab', { name: /^(By assignee|По исполнителю)$/ }).click()
  await expect(lane('unassigned')).toContainText(name)
  async function update(values: object) {
    const reply = await page.request.patch('/api/web/records/Task/' + task.id, {
      headers: { origin: new URL(baseURL).origin, 'x-csrf-token': session.csrfToken, 'idempotency-key': crypto.randomUUID() },
      data: { version: task.version, values },
    })
    expect(reply.status()).toBe(200)
    task.version = (await reply.json()).version
  }
  for (const assigneeId of [reader, session.subjectId]) {
    await update({ assigneeId })
    await expect(lane(assigneeId)).toContainText(name)
    await expect(lane(assigneeId).locator('header').getByText('1', { exact: true })).toBeVisible()
    await expect(row).toBeVisible()
  }
  // The list is restricted to the administrator. Moving there takes the
  // task out of both Inboxes, even for the assignee who can still open it.
  await update({ listId })
  await expect(row).toHaveCount(0)
  await expect(lane(session.subjectId)).toHaveCount(0)
  await update({ listId: null })
  await expect(row).toBeVisible()
  await expect(lane(session.subjectId)).toContainText(name)
  await peer.reload()
  await expect(row).toBeVisible()
  await peer.getByRole('tab', { name: /^(Boards|Доски)$/ }).click()
  await expect(peer.locator('[data-column="open"]')).toContainText(name)
}

async function checkTaskList(page: Page, name: string) {
  await page.goto('/crm/tasks/all')
  const entry = page.getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ })
  await entry.fill(name)
  await page.locator('form').filter({ has: entry }).getByRole('button', { name: /^(Add|Добавить)$/ }).click()
  const task = page.getByRole('listitem').filter({ hasText: name })
  const badges = task.getByText(/^(Open|Открыта)$/)
  await expect(badges).toHaveCount(0)
  await page.getByRole('button', { name: /^(View options|Настройки представления)$/ }).click()
  await page.getByRole('menuitem', { name: /^(Configure|Настроить)$/ }).click()
  const dialog = page.getByRole('dialog', { name: /^(Configure|Настроить)$/ })
  await dialog.getByRole('combobox', { name: /^(Group by|Группировка)$/ }).click()
  await page.getByRole('option', { name: /^(Status|Статус)$/ }).click()
  const saved = page.waitForResponse(response => {
    const request = response.request()
    if (request.method() !== 'PUT' || !response.url().endsWith('/api/web/workspace/preferences')) return false
    const list = request.postDataJSON().values?.['recordViews.Task']?.tabs?.list
    return list?.listGroupBy === 'status'
  })
  await dialog.getByRole('button', { name: /^(Apply|Применить)$/ }).click()
  const response = await saved
  expect(response.status()).toBe(200)
  expect((await response.json()).personal.values['recordViews.Task'].tabs.list).toMatchObject({
    listGroupBy: 'status',
  })
  const group = page.getByRole('region', { name: /^(Open|Открыта)$/ })
  await expect(dialog).toBeHidden()
  await expect(group).toContainText(name)
  await expect(badges).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('tab', { name: /^(List|Список)$/, selected: true })).toBeVisible()
  await expect(task).toBeVisible()
  await expect(group).toContainText(name)
  await expect(badges).toHaveCount(0)
  await group.getByRole('button', { expanded: true, name: /^(Open|Открыта) / }).click()
  await expect(task).toHaveCount(0)
  await group.getByRole('button', { expanded: false, name: /^(Open|Открыта) / }).click()
  await expect(badges).toHaveCount(0)
}

async function checkSavedCardLeave(page: Page, marker: string, created: string) {
  const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
  const title = card.locator('[data-placement=name]').getByRole('textbox')
  const table = page.getByRole('table')
  const path = '**/api/web/records/ContainerSave/' + created
  const original = 'browser-' + marker
  const updated = 'edited-' + marker
  // Hold the real acknowledgement until the list sees its live update.
  // The selected row can move while the write is still pending.
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(path, async route => {
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  }, { times: 1 })
  const accepted = page.waitForResponse(path)
  try {
    await title.fill(updated)
    await table.getByRole('link', { name: marker, exact: true }).click()
    await expect(table.getByRole('link', { name: updated, exact: true })).toBeVisible()
    await expect(title).toHaveValue(updated)
  } finally {
    release()
  }
  expect((await accepted).status()).toBe(200)
  await expect(title).toHaveValue(marker)
  await table.getByRole('link', { name: updated, exact: true }).click()
  await expect(title).toHaveValue(updated)
  await title.fill(original)
  const restored = page.waitForResponse(path)
  await card.getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
  expect((await restored).status()).toBe(200)
  await expect(card).toBeHidden()
  await page.reload()
  await expect(table.getByRole('link', { name: original, exact: true })).toBeVisible()
}

async function checkSidebarSearch(page: Page, marker: string) {
  const search = page.getByRole('combobox', { name: /^(Global search|Глобальный поиск)$/ })
  const response = page.waitForResponse('**/api/web/search')
  await search.fill(marker)
  expect((await response).status()).toBe(200)
  const match = page.getByRole('option').filter({ hasText: marker })
  await expect(match).toHaveCount(1)
  await expect(search).not.toHaveAttribute('aria-activedescendant')
  await search.press('ArrowDown')
  await expect(match).toHaveAttribute('data-highlighted')
  await search.press('Enter')
  const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
  await expect(card.locator('[data-placement=name]').getByRole('textbox')).toHaveValue(marker)
  await card.getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
  await expect(page).toHaveURL('/crm/ContainerSave')
  await expect(card).toHaveCount(0)
  await expect(search).toHaveValue(marker)
  const full = page.waitForResponse(response => response.url().endsWith('/api/web/search') &&
    response.request().postDataJSON().group === 'snapshot' && response.status() === 200)
  await search.press('Enter')
  await expect(page).toHaveURL('/crm/search')
  expect(await (await full).json()).toMatchObject({ totals: { records: 1, tasks: 0 } })
  const table = page.getByRole('table', { name: /^(Records|Записи)$/ })
  await expect(table.getByRole('link', { name: marker, exact: true })).toBeVisible()
  await expect(table.locator('time')).toHaveCount(1)
  await page.goBack()
  await expect(page).toHaveURL('/crm/ContainerSave')
}

async function checkSearchFields(page: Page, peer: Page, token: string, marker: string) {
  const term = 'description-' + marker
  const name = 'minutes-' + marker
  const origin = new URL(baseURL).origin
  const headers = { origin, 'x-csrf-token': token }
  // Create before changing the object so this also checks existing rows.
  const description = { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'Excerpt ' }, { type: 'text', text: term, marks: [{ type: 'bold' }] },
  ] }] } }
  const created = await page.request.post('/api/web/records/Task', { headers, data: { values: { name, description } } })
  expect(created.status()).toBe(201)
  const publish = () => page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/web/admin/metadata'))
  const fields = page.getByRole('combobox', { name: /^(Global search fields|Поля глобального поиска)$/ })
  const remove = page.getByRole('button', { name: /^(Remove option|Удалить вариант) .*description$/i })
  await page.goto('/crm/settings/Task')
  await fields.click()
  const saved = publish()
  await page.getByRole('option', { name: /description$/i }).click()
  expect((await saved).status()).toBe(200)
  await page.reload()
  await expect(remove).toBeVisible()
  const input = page.getByRole('combobox', { name: /^(Global search|Глобальный поиск)$/ })
  await input.fill(term)
  await expect(page.getByRole('option').filter({ hasText: name }).locator('mark')).toHaveText(term)
  await input.press('Enter')
  await page.getByRole('tab', { name: /^(Tasks|Задачи)$/ }).click()
  const table = page.getByRole('table', { name: /^(Tasks|Задачи)$/ })
  await expect(table.getByRole('link', { name, exact: true })).toBeVisible()
  await expect(table.locator('mark')).toHaveText(term)

  const endpoint = '/api/web/admin/acl/roles/taskReader'
  const { definition, revision, roleId } = await (await page.request.get(endpoint)).json()
  const { csrfToken } = await (await peer.request.get('/api/web/iam/auth')).json()
  async function readerResults(search: string) {
    const response = await peer.request.post('/api/web/search', {
      headers: { origin, 'x-csrf-token': csrfToken }, data: { search, group: 'all', limit: 1 },
    })
    expect(response.status()).toBe(200)
    return response.json()
  }
  expect(await readerResults(term)).toMatchObject({ items: [{ snippet: { match: term } }], totals: { tasks: 1 } })
  const changed = await page.request.put(endpoint, { headers, data: {
    definition, revision, policies: { Task: [{ roleId, action: 'read', scope: 'all', fieldAccess: { description: 'none' } }] },
  } })
  expect(changed.status()).toBe(204)
  expect(await readerResults(term)).toMatchObject({ items: [], totals: { tasks: 0 } })
  expect(await readerResults(name)).toMatchObject({ items: [{ row: { values: { name } } }], totals: { tasks: 1 } })

  await page.goto('/crm/settings/Task')
  const cleared = publish()
  await remove.click()
  expect((await cleared).status()).toBe(200)
  await page.reload()
  const result = page.waitForResponse('**/api/web/search')
  await input.fill(term)
  expect(await (await result).json()).toMatchObject({ items: [], totals: { records: 0, tasks: 0 } })
}

async function checkTaskColumns(page: Page) {
  for (const [group, tab] of [['assignee', /^(By assignee|По исполнителю)$/], ['deadline', /^(Week|Неделя)$/]] as const) {
    const reply = page.waitForResponse(r => r.url().endsWith('/api/web/tasks/query') && r.request().postDataJSON().groupBy === group)
    await page.getByRole('tab', { name: tab }).click()
    const response = await reply
    expect(response.status()).toBe(200)
    const { columns } = await response.json() as { columns: { id: string; total: number }[] }
    expect(columns.length).toBeGreaterThan(0)
    for (const { id, total } of columns) {
      const header = page.locator('[data-column="' + id + '"] header')
      await expect(header.getByText(String(total), { exact: true })).toBeVisible()
    }
  }
}

async function checkTaskCompletion(page: Page, marker: string) {
  const name = 'list-' + marker
  const child = 'proof-' + marker
  const row = (title: string) => page.getByRole('listitem').filter({ has: page.getByRole('button', { name: title, exact: true }) })
  const toggle = (title: string) => row(title).getByRole('checkbox')
  const leaf = 'sketch-' + marker
  const closed = page.getByRole('button', { name: /^(Completed|Завершённые)$/ })
  const options = page.getByRole('button', { name: /^(View options|Настройки представления)$/ })
  for (const [parent, title] of [[name, child], [child, leaf]]) {
    await row(parent).getByRole('button', { name: /^(Task actions|Действия с задачей) · / }).click()
    const label = /^(Add subtask|Добавить подзадачу)$/
    await page.getByRole('menuitem', { name: label }).click()
    const entry = page.getByRole('textbox', { name: label })
    await entry.fill(title)
    await entry.press('Enter')
    await expect(toggle(title)).toBeEnabled()
  }
  await expect(row(leaf)).toHaveAttribute('aria-level', '3')
  await toggle(name).click()
  await expect(page.getByRole('alert').getByRole('link', { name: child })).toHaveAttribute('href', /^\/crm\/Task\/record\/[0-9a-f-]+$/)
  await expect(toggle(name)).not.toBeChecked()
  // Wait for the write before testing section membership. The checkbox
  // reflects the proposed change even while preview is still pending.
  async function change(title: string) {
    const saved = page.waitForResponse('**/api/web/tasks/apply')
    await toggle(title).click()
    expect((await saved).status()).toBe(200)
  }
  for (const title of [leaf, child]) {
    await change(title)
    await expect(toggle(title)).toBeEnabled()
    await expect(toggle(title)).toBeChecked()
  }
  await expect(closed).toHaveAttribute('aria-expanded', 'false')
  await options.click()
  await page.getByRole('menuitem', { name: /^(Show flat list|Показать плоский список)$/ }).click()
  await expect(row(child)).toBeHidden()
  await expect(row(leaf)).toBeHidden()
  await options.click()
  await page.getByRole('menuitem', { name: /^(Show hierarchy|Показать иерархию)$/ }).click()
  await expect(toggle(leaf)).toBeChecked()
  await change(name)
  await expect(row(name)).toBeHidden()
  await expect(row(leaf)).toBeHidden()
  await closed.click()
  await expect(row(leaf)).toHaveAttribute('aria-level', '3')
  await change(name)
  await expect(toggle(name)).toBeEnabled()
  await expect(toggle(name)).not.toBeChecked()
  await closed.click()
  await expect(toggle(leaf)).toBeChecked()
  await change(name)
  await expect(row(name)).toBeHidden()
  await page.reload()
  await expect(closed).toHaveAttribute('aria-expanded', 'false')
  await closed.click()
  for (const title of [name, child, leaf]) await expect(toggle(title)).toBeChecked()
  await checkTaskColumns(page)
  await page.getByRole('tab', { name: /^(Boards|Доски)$/ }).click()
  const completed = page.locator('[data-column]').filter({ has: page.getByRole('button', { name, exact: true }) })
  await expect(completed).toHaveAttribute('aria-label', /^(Completed|Выполнена)$/)
  await completed.getByRole('button', { name, exact: true }).click()
  await expect(page.locator('[data-card-timing]').getByRole('checkbox', { name: /^(Reopen task|Вернуть в работу)$/ })).toBeChecked()
}

async function checkSelectionButton(page: Page, process: string, key: string, marker: string, created: string) {
  await page.goto('/crm/ContainerSave')
  const table = page.getByRole('table')
  const original = table.getByRole('link', { name: marker, exact: true })
  const href = await original.getAttribute('href')
  expect(href).toMatch(/^\/crm\/ContainerSave\/record\/[0-9a-f-]+$/)
  const launch = page.getByRole('button', { name: 'Review selected', exact: true })
  await expect(launch).toHaveCount(0)
  await table.getByRole('checkbox', { name: marker, exact: true }).check()
  await table.getByRole('checkbox', { name: 'browser-' + marker, exact: true }).check()
  await checkActionLaunch(page, launch, 'Review selected', process, key, { ids: [href!.split('/').at(-1), created] })
}

async function checkActionLaunch(page: Page, launch: Locator, label: string, process: string, key: string, input: object) {
  const dialog = page.getByRole('dialog', { name: label, exact: true })
  const accepted = page.waitForResponse('**/api/web/actions/' + key + '/run')
  await launch.click()
  const receipt = await accepted
  expect(receipt.status()).toBe(202)
  expect(receipt.request().postDataJSON()).toEqual(input)
  expect(receipt.request().headers()['idempotency-key']).toBeTruthy()
  await expect(dialog).toContainText(/Process started|Процесс запущен/)
  const { id, version } = await receipt.json()
  expect(version).toBeGreaterThan(0)
  const workflow = await page.request.get('/api/web/admin/workflows/' + process)
  expect(workflow.status()).toBe(200)
  const { published, definition } = await workflow.json()
  expect(definition.actionKey).toBe(key)
  const run = await page.request.get('/api/web/workflow-runs/' + id)
  expect(run.status()).toBe(200)
  const state = await run.json()
  expect(state).toMatchObject({ id, process, version: published })
  return state
}

async function checkGlobalButton(page: Page, key: string, created: string) {
  const label = 'Review globally'
  const bolt = page.locator('[data-shell=rail]').getByRole('button', { name: /^(Global actions|Глобальные экшены)$/ })
  await page.goto('/crm/workflow-actions?new=1')
  await createAction(page, key, label, 'global')
  await bolt.click()
  await expect(page.getByRole('button', { name: label, exact: true })).toBeDisabled()

  await page.goto('/crm/workflows?new=1')
  await page.getByRole('textbox', { name: /^(Process name|Название процесса)$/ }).fill('Global review')
  await page.getByRole('combobox', { name: /^(Object|Объект)$/ }).click()
  await page.getByRole('option', { name: 'ContainerSave', exact: true }).click()
  await page.getByRole('combobox', { name: actionField }).click()
  await page.getByRole('option', { name: label + ' · ' + key, exact: true }).click()
  await page.getByRole('region', { name: /^(Add step|Добавить шаг)$/ }).getByRole('button', { name: /^(Finish|Завершение)$/ }).click()
  await page.getByRole('button', { name: /^(Publish|Опубликовать)$/ }).click()
  await expect(page).toHaveURL(/\/crm\/workflows\/wf[a-z0-9]+$/)
  const process = new URL(page.url()).pathname.split('/').at(-1)!

  const path = '/crm/ContainerSave/record/' + created
  await page.goto(path)
  const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
  await expect(card).toBeVisible()
  await bolt.click()
  const launch = page.getByRole('button', { name: label, exact: true })
  const state = await checkActionLaunch(page, launch, label, process, key, {})
  expect(state).not.toHaveProperty('recordId')
  await page.getByRole('dialog', { name: label, exact: true }).getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
  await expect(page).toHaveURL(path)
  await expect(card).toBeVisible()
}

async function checkWorkflowPublication(page: Page, marker: string, created: string) {
  const button = (name: RegExp) => page.getByRole('button', { name })
  const save = button(/^(Save|Сохранить)$/)
  const publish = button(/^(Publish|Опубликовать)$/)
  const seconds = page.getByLabel(/^(Seconds|Секунды)$/)
  const palette = page.getByRole('region', { name: /^(Add step|Добавить шаг)$/ })
  const name = page.getByRole('textbox', { name: /^(Process name|Название процесса)$/ })
  const saveDraft = async () => {
    const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/api/web/admin/workflows/'))
    await save.click()
    const saved = await response
    expect(saved.status()).toBe(200)
    await expect(page).toHaveURL(/\/crm\/workflows\/wf[a-z0-9]+$/)
    return saved.json()
  }
  await page.goto('/crm/workflows?new=1')
  await name.fill('Review order')
  await page.getByRole('combobox', { name: /^(Object|Объект)$/ }).click()
  await page.getByRole('option', { name: 'ContainerSave', exact: true }).click()
  const alias = 'review' + crypto.randomUUID().replaceAll('-', '')
  await button(addAction).click()
  await createAction(page, alias, 'Second review', 'selection')
  await expect(page.getByRole('combobox', { name: actionField })).toContainText(alias)
  await palette.getByRole('button', { name: /^(Wait|Ожидание)$/ }).click()
  await seconds.fill('65')
  expect(await saveDraft()).toMatchObject({ published: 0, definition: { actionKey: alias, nodes: { wait: { seconds: 65 } } } })
  const key = new URL(page.url()).pathname.split('/').at(-1)!
  await page.reload()
  await expect(seconds).toHaveValue('65')
  await publish.press('Enter')
  await expect(publish).toHaveAccessibleDescription(/Validation failed|Проверка не пройдена/)
  await palette.getByRole('button', { name: /^(Finish|Завершение)$/ }).click()
  await publish.click()
  await expect(publish).toHaveAccessibleDescription(/Published version is current|Опубликована текущая версия/)
  await page.reload()
  await expect(publish).toHaveAccessibleDescription(/Published version is current|Опубликована текущая версия/)

  // Check the actual launch catalog before saving the first edit.
  const actions = () => page.evaluate(async () => {
    const response = await fetch('/api/web/actions')
    if (!response.ok) throw new Error('Cannot read the launch catalog')
    return (await response.json()).items
  })
  expect(await actions()).toContainEqual(expect.objectContaining({ key: alias, version: 1, scope: 'selection' }))
  await page.goto('/crm/workflow-actions')
  await expect(page.getByRole('link', { name: 'Second review', exact: true })).toBeVisible()
  await test.step('Run action for selected records', () => checkSelectionButton(page, key, alias, marker, created))
  const globalKey = 'global' + key
  await test.step('Run a global action over a saved card', () => checkGlobalButton(page, globalKey, created))
  await page.goto('/crm/workflows/' + key)
  await expect(seconds).toHaveValue('65')
  await expect(publish).toHaveAccessibleDescription(/Published version is current|Опубликована текущая версия/)
  const beforeEdit = await actions()
  for (const name of [alias, globalKey]) {
    expect(beforeEdit).toContainEqual(expect.objectContaining({ key: name, version: 1 }))
    expect(beforeEdit).not.toContainEqual(expect.objectContaining({ key: name, disabled: true }))
  }
  const withdrawal = page.waitForResponse('**/api/web/admin/workflows/' + key + '/publish')
  await seconds.fill('70')
  expect(await (await withdrawal).json()).toMatchObject({ published: 0 })
  const afterEdit = await actions()
  expect(afterEdit).toContainEqual(expect.objectContaining({ key: alias, disabled: true }))
  expect(afterEdit).not.toContainEqual(expect.objectContaining({ key: globalKey, disabled: true }))
  expect(afterEdit).toContainEqual(expect.objectContaining({ key: globalKey, version: 1 }))

  // A template clears the example HTTP body. Saving that empty binding
  // must work through the same browser API as a partially typed value.
  await palette.getByRole('button', { name: /^(HTTP request|HTTP-запрос)$/ }).click()
  await page.getByRole('combobox', { name: /^(Body format|Формат тела)$/ }).click()
  await page.getByRole('option', { name: /^(Entire JSON value|JSON целиком)$/ }).click()
  await page.getByRole('textbox', { name: /^(JSON value|Значение JSON)$/ }).fill('{"example":true}')
  expect(await saveDraft()).toMatchObject({ published: 0, definition: {
    nodes: { wait: { seconds: 70 }, http: { http: { body: { literal: { example: true } } } } },
  } })
  await page.goto('/crm/workflows')
  await button(/^(Actions|Действия) · Review order$/).click()
  await page.getByRole('menuitem', { name: /^(Create from template|Создать по шаблону)$/ }).click()
  await name.fill('Review copy')
  await saveDraft()
  const copy = new URL(page.url()).pathname.split('/').at(-1)!
  expect(copy).not.toBe(key)
  // Leave the editor before subscribing so its in-flight read cannot
  // satisfy the assertion for the persisted copy on the next page.
  const copyURL = page.url()
  await page.goto('about:blank')
  const read = page.waitForResponse('**/api/web/admin/workflows/' + copy)
  await page.goto(copyURL)
  expect(await (await read).json()).toMatchObject({ published: 0, definition: {
    label: 'Review copy', nodes: { http: { http: { body: { draft: { kind: 'json', source: '' } } } } },
  } })
  await expect(page.getByText(/Complete these settings before publishing|Перед публикацией заполните настройки/)).toBeVisible()
  await expect(publish).toBeDisabled()
}

async function expectWorkspace(page: Page, displayName: string) {
  await expect(page).toHaveURL(url => url.origin === new URL(baseURL).origin && /^\/crm(?:\/(?:dashboard|[A-Z][A-Za-z0-9]*))?$/.test(url.pathname))
  await expect(page.getByTestId('work-area')).toBeVisible()
  const menu = await openUserMenu(page)
  await expect(menu.getByRole('button', { name: /^(Sign out|Выйти)$/ })).toBeVisible()
  // Keep profile values out of the report, including on an assertion failure.
  await expect.poll(async () => (await menu.allTextContents()).some(text => text.includes(displayName))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
}

test('the Go session survives a reload and ends on explicit sign-out', async ({ page }) => {
  if (process.env.MPCRM_E2E_RECORD_MARKER) test.slow()
  const signIn = page.getByRole('button', { name: /^(Sign in|Войти)$/ })
  const remember = page.getByRole('checkbox', { name: /^(Remember me|Запомнить меня)$/ })

  async function sessionExpiries() {
    return (await page.context().cookies(baseURL))
      .filter(({ name }) => name.startsWith('mpcrm-session-'))
      .map(({ expires }) => expires)
  }

  await page.goto(baseURL)
  for (const rememberMe of [false, true]) {
    await expect(page).toHaveURL(new URL('/login', baseURL).href)
    await expect(signIn).toBeVisible()
    await expect(remember).not.toBeChecked()
    await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
    await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
    if (rememberMe) {
      await remember.click()
      await expect(remember).toBeChecked()
    }
    const access = page.waitForResponse('**/api/web/iam/login')
    const profile = page.waitForResponse('**/api/web/profile')
    await signIn.click()
    expect((await access).status()).toBe(200)
    await checkWithCleanup(page, rememberMe ? 'Remembered session' : 'Browser session', async () => {
      const response = await profile
      expect(response.status()).toBe(200)
      const account = await response.json()
      expect([account.login, account.email].includes(login.toLowerCase())).toBe(true)
      const displayName = account.name || account.login
      await expectWorkspace(page, displayName)
      const expiries = await sessionExpiries()
      expect(expiries).toHaveLength(1)
      if (rememberMe) expect(expiries[0]).toBeGreaterThan(Date.now() / 1000)
      else expect(expiries[0]).toBe(-1)
      await page.reload()
      await expectWorkspace(page, displayName)
      const marker = process.env.MPCRM_E2E_RECORD_MARKER
      if (marker && rememberMe) {
        const about = page.getByRole('button', { name: /^(About|О программе)$/ })
        await about.click()
        const dialog = page.getByRole('dialog', { name: /^(About|О программе)$/ })
        await checkWithCleanup(page, 'Installed version', async () => {
          await expect(dialog.getByText(product.version, { exact: true })).toBeVisible()
          await expect(dialog).not.toContainText(/Local build|Локальная сборка/)
        }, () => page.keyboard.press('Escape'))
        await expect(about).toBeFocused()

        // Only the disposable lifecycle fixture has known configuration.
        // Compare booleans to keep actual installation values out of reports.
        await page.goto('/crm/environment')
        const variables = page.getByRole('table', { name: /^(Environment variables|Переменные окружения)$/ })
        await expect(variables).toBeVisible()
        const variable = (name: string) => variables.getByLabel(name, { exact: true })
        const variableRow = (name: string) => variables.getByRole('row').filter({ has: page.getByText(name, { exact: true }) })
        await expect(variables.getByRole('columnheader')).toHaveText([/^(Variable|Переменная)$/, /^(Value|Значение)$/])
        await expect(variables.getByText(/^(COMPOSE_|MP_CRM_IMAGE_|POSTGRES_PORT|REDIS_PUBLISH_PORT)/)).toHaveCount(0)
        expect(await variable('DB_USER').inputValue() === 'mpcrm').toBe(true)
        await expect(variable('DB_PASSWORD')).toHaveAttribute('placeholder', /^(Configured|Задан)$/)
        expect((await variable('DB_PASSWORD').inputValue()).length).toBe(0)
        await expect(variable('WORKFLOW_HTTP_ORIGINS')).toHaveAttribute('placeholder', /^(Disabled|Отключено)$/)
        expect((await variable('WORKFLOW_HTTP_ORIGINS').inputValue()).length).toBe(0)

        const client = 'GOOGLE_OAUTH_CLIENT_ID'
        const secret = 'GOOGLE_OAUTH_CLIENT_SECRET'
        const yandexClient = 'YANDEX_OAUTH_CLIENT_ID'
        const yandexSecret = 'YANDEX_OAUTH_CLIENT_SECRET'
        const sample = crypto.randomUUID()
        const saveSettings = async (status = 200) => {
          const response = page.waitForResponse(r => r.url().endsWith('/api/web/admin/environment') && r.request().method() === 'PUT')
          await page.getByTestId('work-area').getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
          const result = await response
          expect(result.status()).toBe(status)
          expect((await result.text()).includes(sample)).toBe(false)
        }
        for (const name of ['DB_PASSWORD', 'REDIS_PASSWORD']) {
          const field = variable(name)
          await enterCredential(field, sample)
          await saveSettings(400)
          await expect(field).toHaveAttribute('aria-invalid', 'true')
          expect((await field.inputValue()) === sample).toBe(true)
          await field.fill('')
        }
        await variable(client).fill('sample-' + marker)
        await enterCredential(variable(secret), sample)
        await variable(yandexClient).fill('sample-' + marker)
        await enterCredential(variable(yandexSecret), sample)
        await saveSettings()
        for (const name of [client, yandexClient]) {
          await expect(variableRow(name).getByText(/^(OAuth configured|OAuth настроен)$/)).toBeVisible()
        }
        for (const name of [secret, yandexSecret]) {
          await expect(variable(name)).toHaveAttribute('placeholder', /^(Configured|Задан)$/)
          expect((await variable(name).inputValue()).length).toBe(0)
        }
        await checkStorageSignIn(page, true)
        await page.goto('/crm/environment')
        for (const name of [client, secret, yandexClient, yandexSecret]) {
          await variableRow(name).getByRole('button', { name: /^(Use original source|Вернуть исходное значение)$/ }).click()
        }
        await saveSettings()
        for (const name of [client, yandexClient]) {
          await expect(variableRow(name).getByText(/^(OAuth not configured|OAuth не настроен)$/)).toBeVisible()
        }
        for (const name of [secret, yandexSecret]) await expect(variable(name)).toHaveAttribute('placeholder', /^(Not configured|Не задан)$/)
        await checkStorageSignIn(page, false)
        await page.goto('/crm/environment')

        // A service restart must preserve this session and change the real
        // workflow destination list. Never send an HTTP request to the origin.
        const origins = 'WORKFLOW_HTTP_ORIGINS'
        const approved = 'https://approved.example.org'
        const uploadLimit = 'MAX_UPLOAD_SIZE_MIB'
        const sessionTTL = 'SESSION_TTL_MINUTES'
        const resetButton = /^(Use original source|Вернуть исходное значение)$/
        const originField = variable(origins)
        const initialLimit = await variable(uploadLimit).inputValue()
        const initialTTL = await variable(sessionTTL).inputValue()
        await originField.fill('http://invalid.example.org')
        await saveSettings(400)
        await expect(originField).toHaveValue('http://invalid.example.org')
        await expect(originField).toHaveAttribute('aria-invalid', 'true')
        for (const reset of [false, true]) {
          await test.step(reset ? 'Reset workflow origins and limits' : 'Apply workflow origins and limits', async () => {
            if (reset) {
              for (const name of [origins, uploadLimit, sessionTTL]) {
                await variableRow(name).getByRole('button', { name: resetButton }).click()
              }
            } else {
              await originField.fill(approved)
              await variable(uploadLimit).fill('1')
              await variable(sessionTTL).fill('13')
            }
            await Promise.all([page.waitForEvent('load'), saveSettings(202)])
            await expect(variables).toBeVisible()
            await expect(page).toHaveURL('/crm/environment')
            await expect(page.getByText(/^(Changes applied|Изменения применены)$/)).toBeVisible()
            expect(await variable(uploadLimit).inputValue() === (reset ? initialLimit : '1')).toBe(true)
            expect(await variable(sessionTTL).inputValue() === (reset ? initialTTL : '13')).toBe(true)
            expect(await originField.inputValue() === (reset ? '' : approved)).toBe(true)
            const active = await page.request.get('/api/web/admin/workflows/http-origins')
            expect(active.status()).toBe(200)
            expect((await active.json()).origins).toEqual(reset ? [] : [approved])
            if (!reset) {
              await test.step('Save and reopen a disabled outgoing webhook', () => checkDisabledOutgoingRule(page, approved, marker))
              await page.goto('/crm/environment')
              await expect(variables).toBeVisible()
            }
          })
        }
      }
    }, async () => {
      const menu = await openUserMenu(page)
      const [logout] = await Promise.all([
        page.waitForResponse('**/api/web/iam/logout'),
        menu.getByRole('button', { name: /^(Sign out|Выйти)$/ }).click(),
      ])
      expect(logout.status()).toBe(204)
    })
    await expect(page).toHaveURL(new URL('/login', baseURL).href)
    await expect(signIn).toBeVisible()
    expect(await sessionExpiries()).toHaveLength(0)
    await page.reload()
    await expect(page).toHaveURL(new URL('/login', baseURL).href)
    await expect(signIn).toBeVisible()
  }
})

const searchMarker = process.env.MPCRM_E2E_RECORD_MARKER
if (searchMarker) test('the installed workspace preserves records and task settings across navigation', async ({ page }) => {
  test.slow()
  const marker = searchMarker
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  const profile = page.waitForResponse('**/api/web/profile')
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  const account = await (await profile).json()
  const displayName = account.name || account.login
  await expectWorkspace(page, displayName)
  // The isolated installation probe created this record before restart.
  // Leave manually supplied local accounts and their data untouched.
  const catalog = page.waitForResponse('**/api/web/records')
  await page.goto('/crm/ContainerSave')
  await checkWithCleanup(page, 'Installed workspace', async () => {
    expect((await catalog).status()).toBe(200)
    await test.step('Sidebar suggestions and card return', () => checkSidebarSearch(page, marker))
    await page.getByRole('table').getByRole('link', { name: marker, exact: true }).click()
    const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
    const name = card.locator('[data-placement=name]').getByRole('textbox')
    await expect(name).toHaveValue(marker)
    await page.reload()
    await expect(name).toHaveValue(marker)

    // Only the disposable installation supplies a marker. Exercise the
    // browser write path independently of the probe's record and draft.
    await page.goto('/crm/ContainerSave')
    await page.getByRole('button', { name: /^(New record|Новая запись)$/ }).click()
    const value = 'browser-' + marker
    const draft = page.getByRole('dialog', { name: /^(Record|Карточка)$/ })
    const draftName = draft.locator('[data-placement=name]').getByRole('textbox')
    await draftName.fill(value)
    const patch = page.waitForResponse(r => r.request().method() === 'PATCH' &&
      r.url().includes('/api/web/records/ContainerSave/drafts/'))
    const save = page.waitForResponse('**/api/web/records/ContainerSave/drafts/*/save')
    await draft.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
    const edited = await patch
    expect(edited.status()).toBe(200)
    const accepted = await edited.json()
    expect(accepted.values.name).toBe(value)
    const created = await save
    expect(created.url()).toContain('/drafts/' + accepted.id + '/save')
    expect(created.request().postDataJSON().revision).toBe(accepted.revision)
    expect(created.status()).toBe(201)
    const row = await created.json()
    expect(row.values.name).toBe(value)
    const path = '/crm/ContainerSave/record/' + row.id
    await expect(page).toHaveURL(path)
    await expect(name).toHaveValue(value)
    await page.reload()
    await expect(name).toHaveValue(value)
    await page.goto('/crm/ContainerSave')
    const saved = page.getByRole('row').filter({ hasText: value })
    await expect(saved).toHaveCount(1)
    const title = saved.getByRole('link', { name: value, exact: true })
    await expect(title).toHaveAttribute('href', path)
    await title.click()
    await expect(page).toHaveURL(path)
    await expect(name).toHaveValue(value)
    await test.step('Switch and close while saving a field', () => checkSavedCardLeave(page, marker, row.id))
    await test.step('Standalone outgoing webhook', () => checkOutgoingEditor(page))
    await test.step('Task list preferences', () => checkTaskList(page, 'list-' + marker))
    await test.step('Task completion', () => checkTaskCompletion(page, marker))
    await test.step('Task menu in two sessions', () => checkTaskMenu(page, marker))
    await test.step('Workflow publication', () => checkWorkflowPublication(page, marker, row.id))
  }, async () => {
    await page.goto('/')
    await expectWorkspace(page, displayName)
  })
})

if (searchMarker) for (const [title, check] of [
  ['global search finds a national number in the second contact', checkSearchContacts],
  ['list and card tags find the same records and tasks', checkSearchTags],
  ['Kanban totals follow the saved filter and local search after reload', checkRecordBoard],
  ['pipeline cancellation discards changes and one move fills both sets of requirements', checkPipelineBoard],
] as const) test(title, async ({ page }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  await expect(page.getByTestId('work-area')).toBeVisible()
  await check(page, searchMarker)
})

// Only the disposable installation may change defaults shared by all accounts.
if (process.env.MPCRM_E2E_RECORD_MARKER) test('calendar timing stays in sync across two signed-in tabs', async ({ page }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  await expect(page.getByTestId('work-area')).toBeVisible()
  const general = await page.context().newPage()
  const duration = (tab: Page) => tab.getByRole('combobox', { name: /^(Default duration|Длительность по умолчанию)$/ })
  const step = (tab: Page) => tab.getByRole('combobox', { name: /^(Resize step|Шаг растяжки)$/ })
  async function openSettings() {
    await page.getByRole('button', { name: /^(Calendar actions|Действия календаря)$/ }).click()
    await page.getByRole('menuitem', { name: /^(Calendar settings|Настройки календаря)$/ }).click()
  }
  async function save(tab: Page, button: RegExp, expected: number[]) {
    const response = tab.waitForResponse('**/api/web/admin/workspace')
    await tab.getByRole('button', { name: button }).click()
    const result = await response
    expect(result.status()).toBe(200)
    const { workspace, personal } = await result.json()
    expect(workspace.values.calendarTiming).toEqual(expected)
    expect(personal.values.calendarTiming).toBeUndefined()
  }
  await general.goto('/crm/general')
  await expect(step(general)).toHaveText(/^15 (min|мин)$/)
  await page.goto('/crm/calendar')
  await openSettings()
  await duration(page).click()
  await page.getByRole('option', { name: /^45 (min|мин)$/ }).click()
  await save(page, /^(Apply|Применить)$/, [15, 45])
  await expect(duration(general)).toHaveText(/^45 (min|мин)$/)
  await step(general).click()
  await general.getByRole('option', { name: /^10 (min|мин)$/ }).click()
  await expect(duration(general)).toHaveText(/^50 (min|мин)$/)
  await save(general, /^(Save|Сохранить)$/, [10, 50])
  await openSettings()
  await expect(duration(page)).toHaveText(/^50 (min|мин)$/)
  await page.reload()
  await openSettings()
  await expect(step(page)).toHaveText(/^10 (min|мин)$/)
  await expect(duration(page)).toHaveText(/^50 (min|мин)$/)
  await step(page).click()
  await page.getByRole('option', { name: /^15 (min|мин)$/ }).click()
  await duration(page).click()
  await page.getByRole('option', { name: /^30 (min|мин)$/ }).click()
  await save(page, /^(Apply|Применить)$/, [15, 30])
  await expect(duration(general)).toHaveText(/^30 (min|мин)$/)
})

// Keep installation mutations sequential, independent of the long sign-in check.
const cardMarker = process.env.MPCRM_E2E_RECORD_MARKER
if (cardMarker) test('task cards reopen on the selected board and in the global calendar', async ({ page }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  const profile = page.waitForResponse('**/api/web/profile')
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  expect((await profile).status()).toBe(200)
  await checkCardSources(page, cardMarker)
})

if (cardMarker) test('a permitted action runs on the signed-in user without enabling account edits', async ({ page }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  const profile = page.waitForResponse('**/api/web/profile')
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  expect((await profile).status()).toBe(200)
  const { subjectId, csrfToken } = await (await page.request.get('/api/web/iam/auth')).json()
  const headers = { origin: new URL(baseURL).origin, 'x-csrf-token': csrfToken }
  const key = 'checkUser' + crypto.randomUUID().replaceAll('-', '')
  const path = '/api/web/admin/workflows/' + key
  const definition = {
    label: 'Check user', object: 'User', scope: 'record', placements: ['button'],
    button: { position: -100, color: 'rose', icon: 'zoom-in-filled' },
    start: 'ask', nodes: {
      ask: { kind: 'form', delivery: 'inline', form: { note: { kind: 'text', label: 'Test note', required: true } }, next: 'done' },
      done: { kind: 'end' },
    },
  }
  const saved = await page.request.put(path, { headers, data: { revision: 0, definition } })
  expect(saved.status()).toBe(200)
  const published = await page.request.post(path + '/publish', {
    headers, data: { revision: (await saved.json()).revision, active: true },
  })
  expect(published.status()).toBe(200)
  await page.goto('/crm/User/record/' + subjectId)
  const header = page.locator('[data-card-canvas] > header')
  await expect(header.getByRole('button', { name: /^(Roles and groups|Роли и группы)$/ })).toBeVisible()
  await expect(header.getByRole('button', { name: /^(Accounts|Учётные записи)$/ })).toHaveCount(0)
  const run = page.waitForResponse('**/api/web/actions/' + key + '/run')
  const launch = header.getByRole('button', { name: 'Check user' })
  await expect(launch.locator('svg.tabler-icon-zoom-in-filled')).toBeVisible()
  await launch.press('Enter')
  const note = page.getByRole('textbox', { name: /Test note/ })
  await expect(note).toBeVisible()
  await note.fill('Confirmed')
  await page.getByRole('button', { name: /^(Send answer|Отправить ответ)$/ }).click()
  await expect(note).toHaveCount(0)
  const receipt = await run
  expect(receipt.status()).toBe(202)
  expect(receipt.request().postDataJSON()).toEqual({ id: subjectId })
  const state = await page.request.get('/api/web/workflow-runs/' + (await receipt.json()).id)
  expect(await state.json()).toMatchObject({ process: key, object: 'User', recordId: subjectId })
  const schema = await page.request.get('/api/web/records/User/schema')
  expect((await schema.json()).fields.login.update).toBe(false)
})

test('task list settings persist together on a disposable installation', async ({ page }) => {
  const marker = process.env.MPCRM_E2E_RECORD_MARKER
  test.skip(!marker, 'Creating a list requires the disposable installation.')
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  const profile = page.waitForResponse('**/api/web/profile')
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  expect((await profile).status()).toBe(200)
  await checkWithCleanup(page, 'Edit and reopen a personal list', async () => {
    const name = 'settings-' + marker
    await page.goto('/crm/tasks/all')
    const group = page.locator('[data-shell=menu]').getByRole('group', { name: /^(Personal|Личные)$/ })
    await group.getByRole('button', { name: /^(Add|Добавить) · / }).click()
    await page.getByRole('menuitem', { name: /^(List|Список)$/ }).click()
    const input = group.getByRole('textbox', { name: /^(Menu label|Название в меню)$/ })
    await input.fill(name)
    const created = page.waitForResponse('**/records/TaskList')
    await input.press('Enter')
    const list = await (await created).json()
    await expect(page).toHaveURL('/crm/tasks/' + list.id)
    async function open() {
      await group.getByRole('button', { name: new RegExp(' · ' + name + '$') }).click()
      await page.getByRole('menuitem', { name: /^(Settings|Настройки)$/ }).click()
    }
    const dialog = page.getByRole('dialog', { name: new RegExp(' · ' + name + '$') })
    const sharing = dialog.getByRole('switch', { name: /^(Sharing|Общий доступ)$/ })
    const booking = dialog.getByRole('switch', { name: /^(Show list as a booking source|Показывать список при бронировании)$/ })
    const color = dialog.getByRole('button', { name: /^(Choose color|Выбрать цвет)$/ })
    await open()
    await color.click()
    await page.getByRole('button', { name: 'teal', exact: true }).click()
    await sharing.click()
    await expect(dialog.getByRole('combobox', { name: /^(Who has access|Кому открыт доступ)$/ })).toBeVisible()
    await booking.click()
    const write = page.waitForResponse('**/records/TaskList/' + list.id)
    await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
    const saved = await write
    expect(saved.status()).toBe(200)
    expect(saved.request().postDataJSON()).toEqual({
      version: list.version, values: { color: 'teal', sharingEnabled: true, bookingEnabled: true },
    })
    await expect(dialog).toBeHidden()
    await page.reload()
    await open()
    await expect(color).toHaveAccessibleDescription('teal')
    await expect(sharing).toBeChecked()
    await expect(booking).toBeChecked()
    await dialog.getByRole('button', { name: /^(Cancel|Отмена)$/ }).click()
    await expect(page).toHaveURL('/crm/tasks/' + list.id)
  }, async () => {
    const menu = await openUserMenu(page)
    const logout = page.waitForResponse('**/api/web/iam/logout')
    await menu.getByRole('button', { name: /^(Sign out|Выйти)$/ }).click()
    expect((await logout).status()).toBe(204)
  })
})

if (cardMarker) test('list settings keep the selected task type and board across edits', async ({ page }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  await expect(page.getByTestId('work-area')).toBeVisible()
  await checkTaskTypes(page, cardMarker)
})

if (cardMarker) test('calendar creation preserves local time and task placement after reload', async ({ page }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  await expect(page.getByTestId('work-area')).toBeVisible()
  await checkCalendarCreation(page, cardMarker)
})

if (cardMarker) test('Kanban shares a task board with a reader and keeps temporary search personal', async ({ page, browser }) => {
  await page.goto(baseURL)
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click()
  await expect(page.getByTestId('work-area')).toBeVisible()
  const { csrfToken } = await (await page.request.get('/api/web/iam/auth')).json()
  const peer = await browser.newPage({ baseURL })
  try {
    await taskReader(page, peer, csrfToken, 'boardReader')
    await checkKanban(page, peer, cardMarker, csrfToken)
  } finally {
    await peer.close()
  }
})
