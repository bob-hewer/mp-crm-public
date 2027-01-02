import type { Page } from '@playwright/test'
import { expect, registration, test } from './iam'
import { expectDanger } from './danger'
import { openUserMenu } from './user-menu'

test.use({ locale: 'ru-RU' })

test('settings use the session profile revision and keep personal pages separate from administration', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const changes: unknown[] = []
  await page.route('**/api/web/profile', async route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fallback()
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    changes.push(body)
    await route.fulfill({ json: { ...iam.profile, subjectId: iam.subjectId, name: body.name, version: 2 } })
  })
  await page.goto('/crm')
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  const sidebar = page.locator('[data-shell=menu]')
  await expect(page).toHaveURL('/crm/profile')
  await expect(sidebar.getByRole('heading')).toHaveText(['Личные настройки'])
  await expect(sidebar.getByRole('button', { name: 'Автоматизация' })).toHaveCount(0)
  await expect(sidebar.getByRole('button', { name: 'Общие' })).toHaveCount(0)
  await expect(sidebar.getByRole('button', { name: 'Учётные записи' })).toHaveCount(0)
  await sidebar.getByRole('button', { name: 'Профиль' }).click()
  const field = page.getByRole('textbox', { name: 'Полное имя' })
  await expect(field).toHaveValue(registration.name)
  await field.fill('Алексей Иванов')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByText('Профиль обновлён')).toBeVisible()
  expect(changes).toEqual([{ name: 'Алексей Иванов', version: 1 }])
  await expect(sidebar.getByRole('button', { name: 'Меню пользователя' })).toContainText('Алексей Иванов')
  const menu = await openUserMenu(page, 'Меню пользователя')
  await expect(menu.getByText('Алексей Иванов')).toBeVisible()
  await page.keyboard.press('Escape')
  await sidebar.getByRole('button', { name: 'Интерфейс и регион' }).click()
  await expect(page).toHaveURL('/crm/preferences')
  await (await openUserMenu(page)).getByRole('link', { name: 'Профиль' }).click()
  await expect(page).toHaveURL('/crm/profile')
  await expect(field).toHaveValue('Алексей Иванов')
  await expect(page.getByText(registration.login, { exact: true })).toBeVisible()
  const security = page.getByRole('region', { name: 'Безопасность' })
  await expect(security.getByRole('button', { name: 'Сменить пароль' })).toBeVisible()
  await expect(security.getByRole('button', { name: 'Завершить все сеансы' })).toBeVisible()
})

for (const operation of ['password/change', 'sessions/revoke']) {
  test('profile returns to login after ' + operation, async ({ page, iam }) => {
    iam.state = 'authenticated'
    const change = operation === 'password/change'
    const passwords = { currentPassword: registration.password, newPassword: registration.password + 'New' }
    let submitted = 0
    await page.route('**/api/web/iam/' + operation, async route => {
      submitted++
      const request = route.request()
      expect(request.method()).toBe('POST')
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      if (change) expect(request.postDataJSON()).toEqual(passwords)
      else expect(request.postData()).toBeNull()
      iam.state = 'login_required'
      await route.fulfill({ status: 204 })
    })
    await page.goto('/crm/profile')
    if (change) {
      await page.getByRole('button', { name: 'Сменить пароль' }).click()
      await page.locator('input[name="currentPassword"]').fill(passwords.currentPassword)
      await page.locator('input[name="newPassword"]').fill(passwords.newPassword)
      await page.getByRole('button', { name: 'Сохранить пароль' }).click()
    } else {
      const button = { name: 'Завершить все сеансы', exact: true }
      await page.getByRole('button', button).click()
      await expect(page.getByRole('alertdialog').getByRole('button', button)).toHaveCSS('height', '36px')
      await page.getByRole('button', { name: 'Отмена', exact: true }).click()
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      expect(submitted).toBe(0)
      await page.getByRole('button', button).click()
      await page.getByRole('alertdialog').getByRole('button', button).click()
    }
    await expect(page).toHaveURL('/login')
    await expect(page.getByTestId('work-area')).toHaveCount(0)
    expect(submitted).toBe(1)
  })
}

test('opens the localized workspace directly for a valid session and signs out from navigation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const navigations: string[] = []
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) navigations.push(new URL(frame.url()).pathname)
  })
  await page.goto('/?view=mine#today')
  await expect(page.getByTestId('work-area')).toContainText('Нет объектов в меню')
  const sidebar = page.locator('[data-shell=menu]')
  const account = sidebar.getByRole('button', { name: 'Меню пользователя' })
  await expect(account.getByText(registration.name, { exact: true })).toBeVisible()
  await expect(account.getByText('AD', { exact: true })).toBeVisible()
  const area = (await sidebar.boundingBox())!
  const trigger = (await account.boundingBox())!
  expect(trigger.height).toBe(32)
  expect(trigger.width).toBeLessThan(area.width - 24)
  await expect(account.locator('svg')).toHaveCount(1)
  expect(area.y + area.height - trigger.y - trigger.height).toBeLessThan(20)
  await page.setViewportSize({ width: 390, height: 720 })
  await expect(account).toHaveText('AD')
  await expect(account).toHaveAccessibleDescription(registration.name)
  const menu = await openUserMenu(page, 'Меню пользователя')
  await expect(menu.getByText(registration.name, { exact: true })).toBeVisible()
  await expect(menu).toBeInViewport({ ratio: 1 })
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(page).toHaveURL('/crm?view=mine#today')
  expect(navigations).not.toContain('/login')
  expect(navigations).not.toContain('/register')
  expect(iam.requests.map(request => new URL(request.url()).pathname)).toEqual(expect.arrayContaining([
    '/api/web/iam/auth', '/api/web/profile', '/api/web/records',
  ]))
  await menu.getByRole('button', { name: 'Выйти' }).click()
  await expect(page).toHaveURL('/login')
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible()
  await expect(page.getByTestId('work-area')).toHaveCount(0)
  await expect(page.getByText(registration.name)).toHaveCount(0)
  expect(iam.requests.filter(request => request.method() === 'POST').map(request => new URL(request.url()).pathname))
    .toEqual(['/api/web/iam/logout'])
})

test('a different session profile is never shown under the previous identity', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/profile', route => route.fulfill({ json: {
    subjectId: 'different-user', login: 'other-user', name: 'Other User', version: 2,
  } }))
  await page.goto('/')
  const menu = await openUserMenu(page)
  // The shell owns the alert layer. Retry stays inside the account popover.
  await expect(page.getByRole('alert')).toContainText('Не удалось загрузить профиль')
  await expect(menu.getByRole('button', { name: 'Повторить' })).toBeEnabled()
  await expect(page.getByText('Other User')).toHaveCount(0)
  await expect(page.getByText('other-user')).toHaveCount(0)
  await page.unroute('**/api/web/profile')
  await menu.getByRole('button', { name: 'Повторить' }).click()
  await expect(menu.getByText(registration.name)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a session change refreshes the menu, profile and preferences without copying prior choices', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru' }
  await page.goto('/login')
  await expect(page).toHaveURL('/crm')
  const initial = await openUserMenu(page)
  await expect(initial.getByText(registration.name)).toBeVisible()
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
  await page.keyboard.press('Escape')
  await expect(initial).toBeHidden()
  iam.subjectId = 'another-user'
  iam.profile = { name: '', login: 'other.user' }
  iam.preferences = { mode: 'light', locale: 'en' }
  const next = page.waitForResponse('**/api/web/records')
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  expect((await next).status()).toBe(200)
  const current = await openUserMenu(page, 'User menu')
  await expect(current.getByText('other.user', { exact: true })).toBeVisible()
  await expect(page.locator('[data-shell=menu]').getByRole('button', { name: 'User menu' })).toContainText('other.user')
  await expect(current.getByText(registration.name)).toHaveCount(0)
  await expect(current.getByRole('button', { name: 'Sign out' })).toBeVisible()
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'light')
  expect(iam.requests.every(request => request.method() === 'GET')).toBe(true)
})

test('sign out stays available after an unsuccessful attempt', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/iam/logout', route => route.fulfill({
    status: 503, json: { error: 'iam_unavailable' },
  }), { times: 1 })
  await page.goto('/crm')
  const menu = await openUserMenu(page)
  const logout = menu.getByRole('button', { name: 'Выйти' })
  await expect(menu.getByText(registration.name)).toBeVisible()
  await logout.click()
  await expect(page.getByRole('alert')).toContainText('Не удалось выйти')
  await expect(logout).toBeEnabled()
  await expect(page).toHaveURL('/crm')
  await logout.click()
  await expect(page).toHaveURL('/login')
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible()
})

test('an expired profile request leaves the protected page and sign-in restores the whole address', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const destination = '/crm/preferences?mode=all#appearance'
  // These independent reads can arrive after the profile's 401.
  const concurrent = /\/api\/web\/(theme|workspace|notifications|actions)(?:\?.*)?$/
  await page.route(concurrent, route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ status: 401, json: { error: 'unauthorized' } })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [] } }))
  await page.route('**/api/web/profile', async route => {
    iam.state = 'login_required'
    await route.fulfill({ status: 401, json: { error: 'unauthorized' } })
  })
  await page.goto(destination)
  await expect(page).toHaveURL('/login')
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible()
  await expect(page.getByTestId('work-area')).toHaveCount(0)
  expect(iam.requests.filter(request => request.url().endsWith('/iam/auth')).length).toBeGreaterThan(1)
  expect(iam.requests.every(request => request.method() === 'GET')).toBe(true)
  await page.unroute(concurrent)
  await page.unroute('**/api/web/profile')
  await page.reload()
  await page.getByLabel('Логин', { exact: true }).fill(registration.login)
  await page.getByLabel('Пароль', { exact: true }).fill(registration.password)
  await page.getByRole('button', { name: 'Войти' }).click()
  await expect(page).toHaveURL(destination)
  await expect(page.getByRole('button', { name: 'Сбросить интерфейс и регион' })).toBeVisible()
})

test('offers a client update without stealing focus and preserves unsaved input when reload is cancelled', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const file = '**/client-revision.json'
  const response = page.waitForResponse(file)
  await page.goto('/crm/profile')
  const initial = await (await response).json()
  await expect(page.locator('meta[name=mp-crm-revision]')).toHaveAttribute('content', initial.revision)
  const name = page.getByRole('textbox', { name: 'Полное имя' })
  await name.fill('Новое имя')
  await page.route(file, route => route.fulfill({ json: { revision: 'new-build', version: initial.version } }))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const title = page.getByText('Доступно обновление · ' + initial.version)
  await expect(title).toBeVisible()
  await expect(name).toBeFocused()
  const reload = { name: 'Перезагрузить страницу', exact: true }
  const offer = page.getByRole('status').getByRole('button', reload)
  await offer.click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('Несохранённые изменения могут пропасть')
  await dialog.getByRole('button', { name: 'Позже' }).click()
  await expect(name).toHaveValue('Новое имя')
  await offer.click()
  let prompt: string | undefined
  page.once('dialog', async native => {
    prompt = native.type()
    await native.dismiss()
  })
  await dialog.getByRole('button', reload).click()
  await expect.poll(() => prompt).toBe('beforeunload')
  await dialog.getByRole('button', { name: 'Позже' }).click()
  await expect(name).toHaveValue('Новое имя')
  await name.fill(registration.name)
  await page.unroute(file)
  await offer.click()
  await Promise.all([page.waitForEvent('load'), dialog.getByRole('button', reload).click()])
  await expect(name).toHaveValue(registration.name)
  await expect(title).toHaveCount(0)
})

test('About opens from the rail for a regular user and returns focus without leaving the page', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 390, height: 740 })
  await page.goto('/crm/profile')
  await page.getByRole('button', { name: 'Развернуть меню' }).click()
  const trigger = page.getByRole('button', { name: 'О программе' })
  const dialog = page.getByRole('dialog', { name: 'О программе' })
  await trigger.click()
  await expect(dialog).toBeFocused()
  await dialog.getByRole('button', { name: 'Закрыть' }).click()
  await expect(trigger).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(dialog.getByRole('button', { name: 'Закрыть' })).toBeFocused()
  for (const link of await dialog.getByRole('link').all()) {
    await page.keyboard.press('Tab')
    await expect(link).toBeFocused()
  }
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(page.getByRole('button', { name: 'Свернуть меню' })).toBeVisible()
  await expect(page).toHaveURL('/crm/profile')
})

test('link palette reaches dialogs and neutral uses the text tone in each scheme', async ({ page, iam }) => {
  iam.state = 'authenticated'
  for (const mode of ['light', 'dark']) {
    for (const linkColor of ['neutral', 'red']) {
      iam.preferences = { mode, linkColor, locale: 'ru', [mode + '.roles.primary']: 'green' }
      await page.goto('/crm')
      await page.getByRole('button', { name: 'О программе' }).click()
      const link = page.getByRole('dialog').getByRole('link').first()
      const expected = linkColor === 'neutral' ? (mode === 'dark' ? 'neutral-50' : 'neutral-950')
        : 'red-500'
      await expect(link).toHaveCSS('color', await link.evaluate((el, key) => {
        const sample = document.createElement('span')
        sample.style.color = 'var(--color-' + key + ')'
        el.append(sample)
        const value = getComputedStyle(sample).color
        sample.remove()
        return value
      }, expected))
    }
  }
})

test('About keeps the project links on one desktop row and reachable on narrow screens', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru' }
  await page.goto('/crm')
  await page.getByRole('button', { name: 'О программе' }).click()
  const dialog = page.getByRole('dialog', { name: 'О программе' })
  await expect(dialog.getByText('Кастомизируемая CRM система с открытым исходным кодом', { exact: true })).toBeVisible()
  const links = dialog.getByRole('link')
  const repository = 'https://github.com/bob-hewer/mp-crm-public'
  await expect(links).toHaveText(['GitHub', 'История изменений', 'Лицензия AGPLv3'])
  await expect(links.nth(0)).toHaveAttribute('href', repository)
  await expect(links.nth(1)).toHaveAttribute('href', repository + '/blob/main/CHANGELOG.md')
  await expect(links.nth(2)).toHaveAttribute('href', repository + '/blob/main/LICENSE')
  for (const link of await links.all()) {
    await expect(link).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  }
  const tops = await links.evaluateAll(items => items.map(item => item.getBoundingClientRect().top))
  expect(new Set(tops).size).toBe(1)
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 700 })
    await expect(dialog).toBeInViewport({ ratio: 1 })
    for (const link of await links.all()) await expect(link).toBeInViewport({ ratio: 1 })
  }
})

test('the inbox opens beside the rail bell, follows the dark shell and closes without blocking the workspace', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru' }
  const item = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', category: 'mention',
    object: 'Order', recordId: '639d64f1-2432-4453-a3ba-911d5c9ca0cd', createdAt: '2026-03-08T12:00:00Z' }
  let read = false
  await page.route(/\/api\/web\/notifications(?:\?limit=20)?$/, route => route.fulfill({
    json: { items: [read ? { ...item, readAt: item.createdAt } : item], unread: read ? 0 : 1 },
  }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({
    json: { object: 'Order', revision: 'fixture', maxHops: 1, fields: {} },
  }))
  await page.route('**/api/web/notifications/' + item.id + '/read', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().headers()['x-csrf-token']).toBe('fixture-session-csrf')
    read = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm')
  const rail = page.locator('[data-shell=rail]')
  const bell = rail.getByRole('button', { name: 'Уведомления' })
  const popup = page.getByRole('dialog', { name: 'Уведомления', exact: true })
  await expect(bell).toHaveAttribute('aria-description', 'Непрочитанные 1')
  await expect(bell.getByText('1')).toBeVisible()
  await bell.click()
  await expect(popup).toBeVisible()
  await expect(popup.getByRole('tablist').locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(popup).toHaveCSS('color-scheme', 'dark')
  await expect(popup).toHaveCSS('background-color', await page.locator('[data-shell=menu]').evaluate(menu => getComputedStyle(menu).backgroundColor))
  const button = (await bell.boundingBox())!
  const panel = (await popup.boundingBox())!
  const strip = (await rail.boundingBox())!
  expect(button.y + button.height / 2).toBeGreaterThan(strip.y + strip.height / 2)
  // Floating UI snaps the positioner's origin to device pixels after applying the offset.
  const ratio = await page.evaluate(() => window.devicePixelRatio)
  const snap = (value: number) => Math.round(value * ratio) / ratio
  expect(panel.x).toBeCloseTo(snap(button.x + button.width + 8))
  expect(panel.y).toBeCloseTo(snap(button.y + button.height - panel.height))
  await expect(popup.getByText('Не прочитано', { exact: true })).toBeVisible()
  await popup.getByRole('button', { name: 'Отметить прочитанным' }).click()
  await expect(popup.getByText('Прочитано', { exact: true })).toBeVisible()
  await expect(bell.getByText('1')).toHaveCount(0)
  await popup.getByRole('button', { name: 'Закрыть' }).click()
  await expect(popup).toBeHidden()
  await bell.click()
  await page.keyboard.press('Escape')
  await expect(popup).toBeHidden()
  await bell.click()
  await expect(popup).toBeVisible()
  const area = page.getByTestId('work-area')
  await area.click({ position: { x: (await area.boundingBox())!.width - 32, y: 180 } })
  await expect(popup).toBeHidden()
})

test('personal language controls regional dates and keeps work settings separate from subscriptions', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { locale: 'ru', mode: 'dark' }
  await page.goto('/crm/preferences')
  await expect(page.getByRole('heading', { name: 'Язык и регион' })).toBeVisible()
  await expect(page.getByText('Формат даты · 31.12.2026')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Параметры работы' })).toBeVisible()
  await expect(page.getByText('Начало дня для задач', { exact: true })).toBeVisible()
  await expect(page.getByRole('switch', { name: 'В CRM · Упоминания' })).toHaveCount(0)
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(page.getByText('Date format · 12/31/2026')).toBeVisible()
  await expect.poll(() => iam.preferences).toEqual({ locale: 'en', mode: 'dark' })
  await page.reload()
  await expect(page.getByText('Date format · 12/31/2026')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toBeVisible()
  await (await openUserMenu(page)).getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL('/login')
  await page.getByLabel('Логин', { exact: true }).fill(registration.login)
  await page.getByLabel('Пароль', { exact: true }).fill(registration.password)
  await page.getByRole('button', { name: 'Войти' }).click()
  await expect(page).toHaveURL('/crm/preferences')
  await expect(page.getByText('Date format · 12/31/2026')).toBeVisible()
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
})

async function refreshDuringThemeEdit(page: Page, remote: { mode: string; locale: string }) {
  let personal = { revision: 1, values: { locale: 'ru' } }
  let theme = { formatVersion: 1, revision: 7, values: { mode: 'system', locale: 'ru' } }
  const writes: number[] = []
  await page.route('**/api/web/{admin/,}theme{,/preferences}', route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      const body = request.postDataJSON()
      const shared = request.url().endsWith('/admin/theme')
      if (shared) writes.push(body.revision)
      if (theme.revision !== (shared ? body.revision : body.themeRevision)) {
        return route.fulfill({ status: 409, json: { error: 'theme_conflict' } })
      }
      if (shared) theme = { ...body, revision: theme.revision + 1 }
      else personal = { revision: personal.revision + 1, values: body.values }
    }
    return route.fulfill({ json: { theme, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  await page.getByRole('combobox', { name: 'Тема', exact: true }).click()
  await page.getByRole('option', { name: /Светлая/ }).click()
  theme = { ...theme, revision: 8, values: remote }
  await (await openUserMenu(page)).getByRole('radio', { name: 'English' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByText('Settings saved')).toBeVisible()
  return { shared: () => theme.values, writes }
}

test('a shared theme draft keeps untouched fields on its original version until the changes are merged', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { shared, writes } = await refreshDuringThemeEdit(page, { mode: 'system', locale: 'en' })
  const language = page.getByRole('combobox', { name: 'Interface language' })
  await expect(language).toContainText('Русский')
  const save = page.getByRole('button', { name: 'Save appearance' })
  await save.click()
  await expect(language).toContainText('English')
  expect(writes).toEqual([7, 8])
  expect(shared()).toEqual({ mode: 'light', locale: 'en' })
  await language.click()
  await page.getByRole('option', { name: /Русский/ }).click()
  await save.click()
  await expect.poll(shared).toEqual({ mode: 'light', locale: 'ru' })
  expect(writes).toEqual([7, 8, 9])
})

test('refreshing the personal language does not replace the base of an unsaved shared theme', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { shared, writes } = await refreshDuringThemeEdit(page, { mode: 'dark', locale: 'ru' })
  await page.getByRole('button', { name: 'Save appearance' }).click()
  const review = page.getByRole('dialog')
  await expect(review).toContainText('Dark theme')
  await expect(review).toContainText('Light theme')
  expect(writes).toEqual([7])
  await review.getByRole('button', { name: 'Keep current' }).click()
  await expect(page.getByRole('combobox', { name: 'Theme', exact: true })).toContainText('Dark theme')
  expect(shared().mode).toBe('dark')
})

test('shared appearance compares a conflicting choice and retries only the reviewed theme revision', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const personal = { revision: 1, values: { locale: 'en' } }
  let theme = { formatVersion: 1, revision: 7, values: { mode: 'system', 'other.key': 1 } }
  const writes: number[] = []
  await page.route('**/api/web/{admin/,}theme', route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      const body = request.postDataJSON()
      writes.push(body.revision)
      if (theme.revision !== body.revision) return route.fulfill({ status: 409, json: { error: 'theme_conflict' } })
      theme = { ...body, revision: theme.revision + 1 }
    }
    return route.fulfill({ json: { theme, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  await page.getByRole('combobox', { name: 'Theme', exact: true }).click()
  await page.getByRole('option', { name: 'Light' }).click()
  theme = { ...theme, revision: 8, values: { mode: 'dark', 'other.key': 2 } }
  await page.getByRole('button', { name: 'Save appearance' }).click()
  const review = page.getByRole('dialog')
  await expect(review).toContainText('Dark')
  await expect(review).toContainText('Light')
  expect(writes).toEqual([7])
  theme = { ...theme, revision: 9, values: { mode: 'dark', 'other.key': 3 } }
  await review.getByRole('button', { name: 'Replace with mine' }).click()
  await expect.poll(() => writes).toEqual([7, 8, 9])
  await expect(review).toHaveCount(0)
  expect(theme.values).toEqual({ mode: 'light', 'other.key': 3 })
})

test('general theme and language defaults never adopt the administrator’s personal settings', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const personal = { revision: 3, values: { mode: 'dark', locale: 'ru' } }
  let theme = { formatVersion: 1, revision: 7, values: { 'other.key': true } as Record<string, unknown> }
  await page.route('**/api/web/{admin/,}theme', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      expect(request.url()).toMatch(/\/admin\/theme$/)
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const data = request.postDataJSON()
      expect(data).toEqual({ ...theme, values: { 'other.key': true, mode: 'light', locale: 'en' } })
      theme = { ...data, revision: theme.revision + 1 }
    }
    await route.fulfill({ json: { theme, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  const mode = page.getByRole('combobox', { name: 'Тема' })
  const language = page.getByRole('combobox', { name: 'Язык интерфейса' })
  await expect(mode).toContainText('По настройкам браузера')
  await expect(language).toContainText('По настройкам браузера')
  await mode.click()
  await page.getByRole('option', { name: 'Светлая' }).click()
  await language.click()
  await page.getByRole('option', { name: /English.*12\/31\/2026/ }).click()
  expect(theme.revision).toBe(7)
  await page.getByRole('button', { name: 'Сохранить оформление' }).click()
  await expect.poll(() => theme.revision).toBe(8)
  await page.reload()
  await expect(language).toContainText('English')
  await expect(mode).toContainText('Светлая')
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Интерфейс и регион' }).click()
  await expect(page.getByRole('radio', { name: 'Русский' })).toBeChecked()
  await expect(page.getByText('Формат даты · 31.12.2026')).toBeVisible()
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(0)
})

test('the CRM time zone is saved separately from the administrator’s own choice', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  let workspace = { formatVersion: 1, revision: 2, values: { timeZone: 'Asia/Tokyo', defaultCountry: 'RU' } }
  const personal = { revision: 1, values: { timeZone: 'Europe/Berlin' } }
  await page.route('**/api/web/{admin/,}workspace', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      expect(request.url()).toMatch(/\/admin\/workspace$/)
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const data = request.postDataJSON()
      expect(data).toEqual({ ...workspace, values: { timeZone: 'Europe/Moscow', defaultCountry: 'RU' } })
      workspace = { ...data, revision: workspace.revision + 1 }
    }
    await route.fulfill({ json: { workspace, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  const shared = page.getByRole('combobox', { name: 'Часовой пояс CRM' })
  await expect(shared).toHaveValue('Asia/Tokyo')
  await shared.fill('Moscow')
  await page.getByRole('option', { name: 'Europe/Moscow', exact: true }).click()
  expect(workspace.revision).toBe(2)
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.revision).toBe(3)
  await page.reload()
  await expect(shared).toHaveValue('Europe/Moscow')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Интерфейс и регион' }).click()
  await expect(page.getByRole('combobox', { name: 'Часовой пояс' })).toHaveValue('Europe/Berlin')
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(0)
})

test('an explicit time zone survives CRM changes and resetting restores inheritance across accounts', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const admin = iam.subjectId
  const member = { revision: 0, values: {} }
  let personal = { revision: 2, values: { taskDayStart: '08:00' } }
  let workspace = { formatVersion: 1, revision: 7, values: { timeZone: 'Europe/Moscow' } }
  await page.route('**/api/web/workspace{,/preferences}', async route => {
    const request = route.request()
    const canManage = iam.subjectId === admin
    if (request.method() === 'PUT') {
      expect(canManage).toBe(true)
      expect(request.url()).toMatch(/\/workspace\/preferences$/)
      const data = request.postDataJSON()
      expect(data).toEqual({ workspaceRevision: workspace.revision, revision: personal.revision, values:
        personal.revision === 2 ? { taskDayStart: '08:00', timeZone: 'Europe/Moscow' } : { taskDayStart: '08:00' } })
      personal = { revision: personal.revision + 1, values: data.values }
    }
    await route.fulfill({ json: { workspace, personal: canManage ? personal : member, canManage } })
  })
  await page.goto('/crm/preferences')
  const zone = page.getByRole('combobox', { name: 'Часовой пояс' })
  const reset = page.getByRole('button', { name: 'Сбросить · Часовой пояс' })
  await expect(zone).toHaveValue('Как в CRM · Europe/Moscow')
  await expect(reset).toBeDisabled()
  // Pin the current default explicitly before a different administrator changes it.
  await zone.fill('Moscow')
  await page.getByRole('option', { name: 'Europe/Moscow', exact: true }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(personal.revision).toBe(3)
  workspace = { ...workspace, revision: 8, values: { timeZone: 'Asia/Tokyo' } }
  await page.reload()
  await expect(zone).toHaveValue('Europe/Moscow')
  iam.subjectId = 'other-account'
  iam.canManageTheme = false
  await page.reload()
  await expect(zone).toHaveValue('Как в CRM · Asia/Tokyo')
  await expect(reset).toBeDisabled()
  await expect(page.locator('[data-shell=menu]').getByRole('button', { name: 'Общие' })).toHaveCount(0)
  iam.subjectId = admin
  iam.canManageTheme = true
  await page.reload()
  await expect(zone).toHaveValue('Europe/Moscow')
  await reset.click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(personal.revision).toBe(4)
  await expect(zone).toHaveValue('Как в CRM · Asia/Tokyo')
  workspace = { ...workspace, revision: 9, values: { timeZone: 'Europe/Berlin' } }
  await page.reload()
  await expect(zone).toHaveValue('Как в CRM · Europe/Berlin')
  await expect(reset).toBeDisabled()
})

test('a conflicting CRM time zone is reviewed before retrying with the current phone settings', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  let workspace = { formatVersion: 1, revision: 1, values: { timeZone: 'UTC', displayFormat: 'national' } }
  const personal = { revision: 3, values: { timeZone: 'Europe/Berlin' } }
  await page.route('**/api/web/{admin/,}workspace', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      const data = request.postDataJSON()
      expect(data).toEqual({ ...workspace, values: { ...workspace.values, timeZone: 'Asia/Tokyo' } })
      if (workspace.revision === 1) {
        workspace = { ...workspace, revision: 2, values: { timeZone: 'Europe/Moscow', displayFormat: 'compact' } }
        return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
      }
      workspace = { ...data, revision: workspace.revision + 1 }
    }
    await route.fulfill({ json: { workspace, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  const shared = page.getByRole('combobox', { name: 'Часовой пояс CRM' })
  await shared.fill('Tokyo')
  await page.getByRole('option', { name: 'Asia/Tokyo' }).click()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  const conflict = page.getByRole('dialog')
  await expect(conflict).toContainText('Europe/Moscow')
  await expect(conflict).toContainText('Asia/Tokyo')
  await conflict.getByRole('button', { name: 'Заменить своим' }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.revision).toBe(3)
  await page.reload()
  await expect(shared).toHaveValue('Asia/Tokyo')
  await expect(page.getByRole('combobox', { name: 'Отображение телефона' })).toContainText('Без разделителей')
})

test('the first day of the week follows the shared locale until a personal override and after reset', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const state = {
    workspace: { formatVersion: 1, revision: 3, values: {} },
    personal: { revision: 1, values: {} }, canManage: true,
  }
  await page.route('**/api/web/{admin/,}workspace{,/preferences}', async route => {
    if (route.request().method() === 'PUT') {
      const { revision, values } = route.request().postDataJSON()
      const layer = route.request().url().endsWith('/preferences') ? state.personal : state.workspace
      expect(revision).toBe(layer.revision)
      layer.values = values
      layer.revision++
    }
    await route.fulfill({ json: state })
  })
  const first = page.getByRole('combobox', { name: 'Первый день недели' })
  await page.goto('/crm/general')
  await expect(first).toHaveText('Понедельник')
  await first.click()
  await page.getByRole('option', { name: 'Воскресенье' }).click()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect.poll(() => state.workspace.values).toEqual({ firstDayOfWeek: 'sunday' })
  await page.goto('/crm/preferences')
  await expect(first).toHaveText('Воскресенье')
  const reset = page.getByRole('button', { name: 'Сбросить · Первый день недели' })
  await expect(reset).toBeDisabled()
  await first.click()
  await page.getByRole('option', { name: 'Понедельник' }).click()
  await expect.poll(() => state.personal.values).toEqual({ firstDayOfWeek: 'monday' })
  await page.reload()
  await expect(first).toHaveText('Понедельник')
  await reset.click()
  await expect.poll(() => state.personal.values).toEqual({})
  await expect(first).toHaveText('Воскресенье')
})

test('the shared currency list limits the default and clearing the tags restores all currencies', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  let workspace = { formatVersion: 1, revision: 3, values: { timeZone: 'UTC' } }
  const personal = { revision: 1, values: { availableCurrencies: ['EUR'], defaultCurrency: 'EUR' } }
  await page.route('**/api/web/{admin/,}workspace', async route => {
    if (route.request().method() === 'PUT') {
      const data = route.request().postDataJSON()
      expect(data.revision).toBe(workspace.revision)
      workspace = { ...data, revision: workspace.revision + 1 }
    }
    await route.fulfill({ json: { workspace, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  const choices = page.getByRole('combobox', { name: 'Доступные валюты' })
  const unit = page.getByRole('combobox', { name: 'Валюта по умолчанию' })
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  await expect(choices).toHaveValue('')
  await unit.fill('KZT')
  await expect(page.getByRole('option', { name: /KZT/ })).toBeVisible()
  await unit.press('Escape')
  for (const code of ['RUB', 'USD']) {
    await choices.fill(code)
    await page.getByRole('option', { name: new RegExp(code) }).click()
  }
  await choices.press('Escape')
  await unit.click()
  await expect(page.getByRole('option', { name: /EUR/ })).toHaveCount(0)
  await page.getByRole('option', { name: /USD/ }).click()
  await save.click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.values).toEqual({ timeZone: 'UTC', availableCurrencies: ['RUB', 'USD'], defaultCurrency: 'USD' })
  await page.reload()
  await expect(unit).toHaveValue(/USD/)
  await page.getByRole('button', { name: /Удалить.*USD/ }).click()
  await expect(unit).not.toHaveValue(/USD/)
  await page.getByRole('button', { name: /Удалить.*RUB/ }).click()
  await unit.fill('KZT')
  await page.getByRole('option', { name: /KZT/ }).click()
  await save.click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.values).toEqual({ timeZone: 'UTC', availableCurrencies: [], defaultCurrency: 'KZT' })
})

test('shared phone regions distinguish countries with one calling code and limit the default', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  let workspace = { formatVersion: 1, revision: 1, values: { defaultCurrency: 'RUB' } }
  const personal = { revision: 1, values: { availableCountries: ['FR'], defaultCountry: 'FR' } }
  await page.route('**/api/web/{admin/,}workspace', async route => {
    if (route.request().method() === 'PUT') {
      const data = route.request().postDataJSON()
      expect(data.revision).toBe(workspace.revision)
      workspace = { ...data, revision: workspace.revision + 1 }
    }
    await route.fulfill({ json: { workspace, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  const choices = page.getByRole('combobox', { name: 'Доступные телефонные регионы' })
  const region = page.getByRole('combobox', { name: 'Регион по умолчанию' })
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  await expect(choices).toHaveValue('')
  await expect(region).toHaveValue('Без региона')
  await region.fill('Германия')
  await expect(page.getByRole('option', { name: 'Германия +49' })).toBeVisible()
  await region.press('Escape')
  for (const name of ['Россия', 'Казахстан']) {
    await choices.fill(name)
    await page.getByRole('option', { name: name + ' +7' }).click()
  }
  await choices.press('Escape')
  await region.click()
  await expect(page.getByRole('option', { name: 'Германия +49' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Казахстан +7' }).click()
  await save.click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.values).toEqual({ availableCountries: ['RU', 'KZ'], defaultCountry: 'KZ', defaultCurrency: 'RUB' })
  await page.reload()
  await expect(region).toHaveValue('Казахстан +7')
  await page.getByRole('button', { name: /Удалить.*Казахстан/ }).click()
  await expect(region).toHaveValue('Без региона')
  await page.getByRole('button', { name: /Удалить.*Россия/ }).click()
  await region.fill('Германия')
  await page.getByRole('option', { name: 'Германия +49' }).click()
  await save.click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.values).toEqual({ availableCountries: [], defaultCountry: 'DE', defaultCurrency: 'RUB' })
})

test('an administrator edits phone defaults in General and finds currency settings in Objects', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const personal = { revision: 2, values: { defaultCountry: 'FR', displayFormat: 'spaced' } }
  let workspace = { formatVersion: 1, revision: 4, values: { defaultCountry: 'RU', displayFormat: 'national', taskDayStart: '08:00' } }
  await page.route('**/api/web/{admin/,}workspace', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      expect(request.url()).toMatch(/\/admin\/workspace$/)
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const data = request.postDataJSON()
      expect(data).toEqual({ ...workspace, values: { ...workspace.values, displayFormat: 'compact' } })
      workspace = { ...data, revision: workspace.revision + 1 }
    }
    await route.fulfill({ json: { workspace, personal, canManage: true } })
  })
  await page.goto('/crm/general')
  const format = page.getByRole('combobox', { name: 'Отображение телефона' })
  await expect(format).toContainText('Национальный')
  await format.click()
  await page.getByRole('option', { name: 'Без разделителей' }).click()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(workspace.revision).toBe(5)
  await page.reload()
  await expect(format).toContainText('Без разделителей')
  await expect(page.getByRole('heading', { name: 'Валюты' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Объекты' })).toHaveAttribute('href', '/crm/settings')
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(0)
})

test('appearance tabs stay readable across both application and preview schemes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const panel = page.locator('[data-slot=collapsible-content]')
  const rows = panel.getByRole('tablist')
  for (const mode of ['light', 'dark']) {
    iam.preferences = { mode }
    await page.goto('/crm/preferences')
    await page.getByRole('button', { name: 'Настроить оформление' }).click()
    for (const [scheme, name] of [['light', 'Светлая тема'], ['dark', 'Тёмная тема']]) {
      await page.getByRole('button', { name, exact: true }).click()
      await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', scheme)
      await expect(rows).toHaveCount(2)
      for (const row of await rows.all()) {
        const idle = row.getByRole('tab', { selected: false }).first()
        await idle.hover()
        const contrast = () => row.evaluate(list => {
          const pixel = document.createElement('canvas').getContext('2d')!
          function luminance(color: string) {
            pixel.fillStyle = color
            pixel.fillRect(0, 0, 1, 1)
            const [r, g, b] = Array.from(pixel.getImageData(0, 0, 1, 1).data, value => {
              const channel = value / 255
              return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
            })
            return 0.2126 * r + 0.7152 * g + 0.0722 * b
          }
          return Math.min(...Array.from(list.querySelectorAll('[role=tab]'), tab => {
            const surface = tab.getAttribute('aria-selected') === 'true' ? list.querySelector('[data-tab-pill]')! : tab.parentElement!
            luminance(getComputedStyle(list).backgroundColor)
            const fill = luminance(getComputedStyle(surface).backgroundColor)
            const ink = luminance(getComputedStyle(tab).color)
            return (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05)
          }))
        })
        await expect.poll(contrast).toBeGreaterThanOrEqual(4.5)
        await idle.focus()
        await expect.poll(contrast).toBeGreaterThanOrEqual(4.5)
      }
    }
  }
})

test('appearance previews the live shell, cancels and saves only personal changes for the selected scheme', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', 'sizes.menu': 340, 'other.theme': true }
  await page.goto('/crm/preferences')
  const shell = page.getByTestId('work-area')
  const menuWidth = () => shell.evaluate(area => getComputedStyle(area).getPropertyValue('--shell-menu').trim())
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const customize = button('Настроить оформление')
  await expect.poll(menuWidth).toBe('340px')
  await customize.click()
  await button('Светлая тема').click()
  await expect(shell).toHaveCSS('color-scheme', 'light')
  await page.getByRole('tab', { name: 'Меню', exact: true }).click()
  await button('Сбросить · Ширина меню').click()
  await expect.poll(menuWidth).toBe('260px')
  await expect(customize).toHaveAttribute('aria-expanded', 'true')
  await customize.click()
  await expect(customize).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(menuWidth).toBe('340px')
  await expect(button('Сохранить оформление')).toBeEnabled()
  await customize.click()
  await expect.poll(menuWidth).toBe('260px')
  await button('Отмена').click()
  await expect(shell).toHaveCSS('color-scheme', 'dark')
  await expect.poll(menuWidth).toBe('340px')
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(0)
  await customize.click()
  await page.getByRole('tab', { name: 'Цвета' }).click()
  const lists = page.getByRole('tab', { name: 'Списки', exact: true })
  const panel = page.locator('[data-slot=collapsible-content]')
  const tabs = panel.getByRole('tablist', { name: 'Цвета' })
  await expect(tabs.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(lists).toBeInViewport({ ratio: 1 })
  await lists.click()
  const source = page.getByRole('combobox', { name: 'Фон строки · Источник цвета' })
  await source.click()
  await page.getByRole('option', { name: 'Primary', exact: true }).click()
  await expect(source.locator('[data-slot=select-value]')).toHaveText('Primary')
  const reset = button('Сбросить · Фон строки')
  await reset.click()
  await expect(source.locator('[data-slot=select-value]')).toHaveText('Neutral')
  const desktop = page.viewportSize()!
  for (const width of [desktop.width, 390, 320]) {
    await page.setViewportSize({ ...desktop, width })
    await expect.poll(() => panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    for (const item of [lists, reset]) {
      // The selected tab is revealed by ResizeObserver after the viewport reflows.
      await expect.poll(async () => {
        const { x, width } = (await item.boundingBox())!
        const frame = (await panel.boundingBox())!
        return x >= frame.x && x + width <= frame.x + frame.width
      }).toBe(true)
    }
  }
  await page.setViewportSize(desktop)
  const primary = page.getByRole('radiogroup', { name: 'Primary' })
  await primary.getByRole('radio', { name: 'emerald' }).click()
  await button('Сохранить оформление').click()
  await expect(customize).toBeVisible()
  expect(iam.preferences).toEqual({ mode: 'dark', 'sizes.menu': 340, 'other.theme': true, 'dark.roles.primary': 'emerald' })
  await page.reload()
  await customize.click()
  await page.getByRole('tab', { name: 'Цвета' }).click()
  await expect(primary.getByRole('radio', { name: 'emerald' })).toBeChecked()
})

test('personal workspace settings preserve unknown values, reset a single field and affect the actual sidebar', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru', 'other.theme': true }
  let revision = 4
  const preserved = { 'other.value': true, interfaceMode: 'auto', accentColor: 'pink' }
  let values: Record<string, unknown> = { ...preserved, kanbanColumnWidth: 360 }
  await page.route('**/api/web/workspace{,/preferences}', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const body = request.postDataJSON()
      expect(body).toMatchObject({ workspaceRevision: 7, revision })
      revision++
      values = body.values
    }
    await route.fulfill({ json: {
      workspace: { revision: 7, formatVersion: 1, values: { kanbanColumnWidth: 280 } },
      personal: { revision, values }, canManage: false,
    } })
  })
  await page.goto('/crm/preferences')
  await page.getByRole('button', { name: /Сбросить.*Тема/ }).click()
  await expect.poll(() => iam.preferences).toEqual({ locale: 'ru', 'other.theme': true })
  await page.getByRole('button', { name: /Сбросить.*Язык интерфейса/ }).click()
  await expect.poll(() => iam.preferences).toEqual({ 'other.theme': true })
  const width = page.getByRole('combobox', { name: 'Ширина колонки канбана' })
  await expect(width).toContainText('360')
  await width.click()
  await page.getByRole('option', { name: '420' }).click()
  await expect.poll(() => values).toEqual({ ...preserved, kanbanColumnWidth: 420 })
  await page.getByRole('button', { name: /Сбросить.*Ширина колонки/ }).click()
  await expect(width).toContainText('280')
  expect(values).toEqual(preserved)
  const mentions = page.getByRole('switch', { name: 'В CRM · Упоминания' })
  await expect(mentions).toHaveCount(0)
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Уведомления' }).click()
  await expect(page).toHaveURL('/crm/notifications')
  await expect(width).toHaveCount(0)
  await expect(mentions).toBeChecked()
  await mentions.click()
  await expect(mentions).not.toBeChecked()
  expect(values).toMatchObject({ ...preserved, notifications: { categories: { mention: { popup: false, push: true } } } })
  await page.getByRole('button', { name: /Сбросить.*Уведомления/ }).click()
  await expect(mentions).toBeChecked()
  expect(values).toEqual(preserved)
  expect(iam.requests.some(request => request.url().includes('/notifications/push/'))).toBe(false)
  await page.goBack()
  await expect(width).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Режим интерфейса' })).toHaveCount(0)
  const accent = page.getByRole('button', { name: 'Акцентный цвет', exact: true })
  await expect(accent).toHaveText('pink')
  await accent.click()
  await page.getByRole('group', { name: 'Цвета' }).getByRole('button', { name: 'emerald' }).click()
  await expect.poll(() => iam.preferences).toEqual({ 'other.theme': true, 'light.roles.primary': 'emerald', 'dark.roles.primary': 'emerald' })
  await page.reload()
  await expect(accent).toHaveText('emerald')
  const links = page.getByRole('button', { name: 'Цвет ссылок', exact: true })
  await expect(links).toHaveText('blue')
  expect((await links.boundingBox())!.y).toBeGreaterThan((await accent.boundingBox())!.y)
  for (const name of ['red', 'neutral']) {
    await links.click()
    await page.getByRole('group', { name: 'Цвета' }).getByRole('button', { name, exact: true }).click()
    await expect.poll(() => iam.preferences).toMatchObject({ linkColor: name, 'light.roles.primary': 'emerald' })
  }
  await page.reload()
  await expect(links).toHaveText('neutral')
  await page.getByRole('button', { name: 'Сбросить · Цвет ссылок' }).click()
  await expect(links).toHaveText('blue')
  expect((await links.boundingBox())!.y).toBeGreaterThan((await accent.boundingBox())!.y)
  const palette = () => page.getByTestId('work-area').evaluate(area => {
    const style = getComputedStyle(area)
    const primary = style.getPropertyValue('--primary').trim()
    return ['emerald', 'pink'].find(name => primary && primary === style.getPropertyValue('--color-' + name + (style.colorScheme === 'dark' ? '-800' : '-700')).trim())
  })
  await expect.poll(palette).toBe('emerald')
  await page.getByRole('button', { name: 'Сбросить · Акцентный цвет' }).click()
  await expect.poll(() => iam.preferences).toEqual({ 'other.theme': true })
  await expect(accent).toHaveText('pink')
  await expect.poll(palette).toBe('pink')
  await page.setViewportSize({ width: 390, height: 720 })
  await expect(page.locator('[data-shell=logo] button')).toHaveAttribute('aria-expanded', 'false')
  const reset = page.getByRole('button', { name: 'Сбросить интерфейс и регион' })
  await reset.scrollIntoViewIfNeeded()
  await expect(reset).toBeInViewport({ ratio: 1 })
  await page.reload()
  await expect(page.locator('[data-shell=logo] button')).toHaveAttribute('aria-expanded', 'false')
  await page.goto('/crm/general')
  await expect(page).toHaveURL('/crm/preferences')
  await expect(page.getByRole('combobox', { name: 'Часовой пояс' })).toBeVisible()
  await expect(page.getByText('Регион по умолчанию')).toHaveCount(0)
  await expect(page.getByText('Доступные телефонные регионы')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Валюты' })).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Язык интерфейса' })).toHaveCount(0)
})

test('preserves personal input across workspace conflicts, discards on request and resets both settings layers', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru', 'sizes.menu': 340, 'other.theme': true }
  let revision = 2
  let shared = 3
  const notifications = { badge: false, categories: { mention: { popup: false, push: true } } }
  let values: Record<string, unknown> = { notifications, kanbanColumnWidth: 360, taskDayStart: '07:00', 'other.value': true }
  let writes = 0
  await page.route('**/api/web/workspace{,/preferences}', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      writes++
      const body = request.postDataJSON()
      expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      expect(body).toMatchObject({ workspaceRevision: shared, revision })
      revision++
      if (writes === 1 || writes === 3) {
        shared++
        values = { ...values, 'other.value': 'changed', kanbanColumnWidth: writes === 1 ? 440 : 460 }
        return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
      }
      values = body.values
    }
    return route.fulfill({ json: {
      workspace: { revision: shared, formatVersion: 1, values: { kanbanColumnWidth: 280 } },
      personal: { revision, values }, canManage: false,
    } })
  })
  await page.goto('/crm/preferences')
  const width = page.getByRole('combobox', { name: 'Ширина колонки канбана' })
  await width.click()
  await page.getByRole('option', { name: '420' }).click()
  const conflict = page.getByRole('alert').filter({ hasText: 'Настройки на сервере изменились' })
  const review = page.getByRole('dialog', { name: 'Ширина колонки канбана' })
  await expect(review).toContainText('440')
  await expect(review).toContainText('420')
  await review.getByRole('button', { name: 'Отмена' }).click()
  await expect(conflict).toBeVisible()
  await expect(conflict).toContainText('На сервере · 440')
  await (await openUserMenu(page)).getByRole('link', { name: 'Профиль' }).click()
  await expect(page).toHaveURL('/crm/preferences')
  await expect(conflict).toContainText('Ваше значение · 420')
  await expect(width).toContainText('420')
  expect(writes).toBe(1)
  await page.getByRole('button', { name: 'Применить к новой версии' }).click()
  await review.getByRole('button', { name: 'Заменить своим' }).click()
  await expect(conflict).toHaveCount(0)
  await expect(width).toContainText('420')
  expect(values).toEqual({ notifications, 'other.value': 'changed', kanbanColumnWidth: 420, taskDayStart: '07:00' })
  await page.getByRole('button', { name: /Сбросить.*Ширина колонки/ }).click()
  await expect(review).toContainText('460')
  await review.getByRole('button', { name: 'Оставить текущее' }).click()
  await expect(width).toContainText('460')
  expect(writes).toBe(3)
  const reset = page.getByRole('button', { name: 'Сбросить интерфейс и регион' })
  await reset.click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByRole('button', { name: 'Сбросить', exact: true })).toHaveCSS('height', '36px')
  await dialog.getByRole('button', { name: 'Отмена' }).click()
  expect(writes).toBe(3)
  expect(iam.preferences['sizes.menu']).toBe(340)
  await reset.click()
  await dialog.getByRole('button', { name: 'Сбросить', exact: true }).click()
  await expect.poll(() => values).toEqual({ notifications, 'other.value': 'changed' })
  await expect.poll(() => iam.preferences).toEqual({ 'other.theme': true })
  await expect(width).toContainText('280')
  await page.reload()
  await expect(width).toContainText('280')
  expect(writes).toBe(4)
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Уведомления' }).click()
  const mentions = page.getByRole('switch', { name: 'В CRM · Упоминания' })
  await expect(mentions).toBeVisible()
  await expect(mentions).not.toBeChecked()
})

test('profile avatar uses the current account and binds only the returned image', async ({ page, iam }) => {
  iam.preferences = { mode: 'dark', locale: 'ru' }
  iam.state = 'authenticated'
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const value = { id, image: { small: { id: '299d64f1-2432-4453-a3ba-911d5c9ca0cc', width: 48, height: 48 }, format: 'png' } }
  let saved = false
  await page.route('**/api/web/profile/avatar', async route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { value: saved ? value : null } })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.method() === 'PUT') expect(req.postDataJSON()).toEqual(value)
    else expect(req.method()).toBe('DELETE')
    saved = req.method() === 'PUT'
    await route.fulfill({ status: 204 })
  })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  await page.route('**/api/web/attachments/**', route => route.fulfill({ body: png, contentType: 'application/octet-stream' }))
  await page.route('**/api/web/attachments?*', route => {
    const request = route.request()
    expect(new URL(request.url()).searchParams.get('field')).toBe('$avatar')
    expect(request.headers()['content-type']).toBe('application/octet-stream')
    return route.fulfill({ status: 201, json: { id, value } })
  })
  await page.goto('/crm/profile')
  const avatar = page.locator('[data-shell=menu]').getByRole('button', { name: 'Меню пользователя' })
  await expect(avatar.getByText('AD', { exact: true })).toBeVisible()
  await page.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png })
  const remove = page.getByRole('button', { name: 'Удалить аватар' })
  await expect(remove).toBeVisible()
  expect(saved).toBeTruthy()
  await expect(avatar.locator('img')).toBeVisible()
  await page.locator('[data-image-frame]').hover()
  await expect(remove).toBeInViewport({ ratio: 1 })
  await page.mouse.move(0, 0)
  await remove.focus()
  await expect(remove).toBeInViewport({ ratio: 1 })
  await expectDanger(remove)
  await page.keyboard.press('Enter')
  await expect(remove).toHaveCount(0)
  await expect(avatar.getByText('AD', { exact: true })).toBeVisible()
  expect(saved).toBeFalsy()
})

test('administrators see the three settings groups in order without technical screens', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.goto('/crm/profile')
  const menu = page.locator('[data-shell=menu]')
  await expect(menu.getByRole('heading')).toHaveText(['Личные настройки', 'Настройки CRM', 'Администрирование'])
  const entries = (name: string) => menu.getByRole('group', { name, exact: true }).getByRole('button')
  await expect(entries('Личные настройки')).toHaveText(['Профиль', 'Интерфейс и регион', 'Уведомления'])
  await expect(entries('Настройки CRM')).toHaveText(['Общие', 'Объекты', 'Справочники', 'Автоматизация', 'Переводы'])
  await expect(entries('Администрирование')).toHaveText(['Пользователи и доступ', 'Интеграции', 'Перенос данных', 'Система'])
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(release => { resolve = release })
  return { promise, resolve }
}

test('rapid subscription edits stay visible and confirm only the last choice for each channel', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const first = gate()
  const last = gate()
  const writes: unknown[] = []
  await page.route('**/api/web/workspace/preferences', async route => {
    writes.push(route.request().postDataJSON())
    await (writes.length === 1 ? first : last).promise
    await route.fallback()
  })
  await page.goto('/crm/notifications')
  const popup = page.getByRole('switch', { name: 'В CRM · Упоминания' })
  const push = page.getByRole('switch', { name: 'Системные · Упоминания' })
  const replies = page.getByRole('switch', { name: 'В CRM · Ответы' })
  const saved = page.getByRole('status').filter({ hasText: 'Настройки сохранены' })
  await popup.click()
  await expect.poll(() => writes.length, { timeout: 900 }).toBe(1)
  await expect(popup).not.toBeChecked()
  await push.click({ timeout: 2000 })
  await replies.click()
  await popup.click()
  await expect(popup).toBeChecked()
  await expect(push).not.toBeChecked()
  await expect(replies).not.toBeChecked()
  expect(writes).toHaveLength(1)
  first.resolve()
  await expect.poll(() => writes.length).toBe(2)
  await expect(saved).toHaveCount(0)
  await expect(popup).toBeChecked()
  await expect(push).not.toBeChecked()
  await expect(replies).not.toBeChecked()
  expect(writes[1]).toMatchObject({ revision: 1, values: { notifications: { categories: {
    mention: { popup: true, push: false }, reply: { popup: false, push: true },
  } } } })
  last.resolve()
  await expect(saved).toHaveCount(1)
  await expect(saved.locator('svg')).toBeVisible()
  await page.reload()
  await expect(popup).toBeChecked()
  await expect(push).not.toBeChecked()
  await expect(replies).not.toBeChecked()
  expect(writes).toHaveLength(2)
})

test('two tabs merge independent subscriptions even when neither had overrides', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const tab = await page.context().newPage()
  await iam.attach(tab)
  const personal = { revision: 0, values: {} }
  let conflicts = 0
  for (const client of [page, tab]) {
    await client.route('**/api/web/workspace{,/preferences}', async route => {
      const request = route.request()
      if (request.method() === 'PUT') {
        const body = request.postDataJSON()
        if (body.revision !== personal.revision) {
          conflicts++
          return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
        }
        personal.revision++
        personal.values = body.values
      }
      return route.fulfill({ json: { workspace: { formatVersion: 1, revision: 1, values: {} }, personal, canManage: false } })
    })
    await client.goto('/crm/notifications')
    await expect(client.getByRole('switch', { name: 'В CRM · Ответы' })).toBeChecked()
  }
  await page.getByRole('switch', { name: 'В CRM · Упоминания' }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  await tab.getByRole('switch', { name: 'Системные · Упоминания' }).click()
  await expect(tab.getByText('Настройки сохранены')).toBeVisible()
  expect(conflicts).toBe(1)
  expect(personal.revision).toBe(2)
  await expect(tab.getByRole('switch', { name: 'В CRM · Упоминания' })).not.toBeChecked()
  await tab.close()
  await page.reload()
  await expect(page.getByRole('switch', { name: 'В CRM · Упоминания' })).not.toBeChecked()
  await expect(page.getByRole('switch', { name: 'Системные · Упоминания' })).not.toBeChecked()
})

test('a slow theme save keeps subsequent language and workspace choices live until the series is confirmed', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { locale: 'ru', mode: 'light', 'other.theme': true }
  const theme = gate()
  const workspace = gate()
  const writes: unknown[] = []
  await page.route('**/api/web/theme/preferences', async route => {
    writes.push(route.request().postDataJSON())
    await theme.promise
    await route.fallback()
  })
  await page.route('**/api/web/workspace/preferences', async route => {
    await workspace.promise
    await route.fallback()
  })
  await page.goto('/crm/preferences')
  await page.getByRole('radio', { name: 'Тёмная' }).click()
  await expect.poll(() => writes.length).toBe(1)
  await page.getByRole('radio', { name: 'English' }).click({ timeout: 2000 })
  await expect(page.getByText('Date format · 12/31/2026')).toBeVisible()
  await page.getByRole('radio', { name: 'Light theme' }).click()
  const area = page.getByTestId('work-area')
  await expect(area).toHaveCSS('color-scheme', 'light')
  const width = page.getByRole('combobox', { name: 'Kanban column width' })
  await width.click()
  await page.getByRole('option', { name: '360' }).click()
  await expect(width).toContainText('360')
  expect(writes).toHaveLength(1)
  theme.resolve()
  await expect.poll(() => writes).toEqual([
    { revision: 1, themeRevision: 2, values: { mode: 'dark', locale: 'ru', 'other.theme': true } },
    { revision: 2, themeRevision: 2, values: { mode: 'light', locale: 'en', 'other.theme': true } },
  ])
  const success = page.getByRole('status').filter({ hasText: 'Settings saved' })
  await expect(success).toHaveCount(0)
  workspace.resolve()
  await expect(success).toHaveCount(1)
  await page.reload()
  await expect(width).toContainText('360')
  await expect(page.getByRole('radio', { name: 'English' })).toBeChecked()
  await expect(area).toHaveCSS('color-scheme', 'light')
})

test('an incompatible theme in another tab requires review before replacing its value', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const tab = await page.context().newPage()
  await iam.attach(tab)
  const personal = { revision: 1, values: { mode: 'light', locale: 'ru' } }
  let writes = 0
  for (const client of [page, tab]) {
    await client.route('**/api/web/theme{,/preferences}', async route => {
      const request = route.request()
      if (request.method() === 'PUT') {
        const body = request.postDataJSON()
        writes++
        if (body.revision !== personal.revision) {
          return route.fulfill({ status: 409, json: { error: 'theme_conflict' } })
        }
        personal.values = body.values
        personal.revision++
      }
      return route.fulfill({ json: { theme: { formatVersion: 1, revision: 1, values: {} }, personal, canManage: false } })
    })
    await client.goto('/crm/preferences')
    await expect(client.getByRole('radio', { name: 'Светлая тема' })).toBeChecked()
  }
  await page.getByRole('radio', { name: 'Тёмная тема' }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  await tab.getByRole('radio', { name: 'Как в системе' }).click()
  const conflict = tab.getByRole('dialog')
  await expect(conflict).toContainText('Тёмная тема')
  await expect(conflict).toContainText('Как в системе')
  expect(personal.values.mode).toBe('dark')
  expect(writes).toBe(2)
  await conflict.getByRole('button', { name: 'Заменить своим' }).click()
  await expect(tab.getByRole('radio', { name: 'Как в системе' })).toBeChecked()
  await expect(tab.getByText('Настройки сохранены')).toBeVisible()
  expect(personal.values.mode).toBe('system')
  expect(writes).toBe(3)
  await tab.close()
})

test('retry preserves a newer toggle when the server accepted the write but its response was lost', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const first = gate()
  let writes = 0
  const personal = { revision: 0, values: {} }
  await page.route('**/api/web/workspace{,/preferences}', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      const body = request.postDataJSON()
      expect(body.revision).toBe(personal.revision)
      if (++writes === 2) return route.fulfill({ status: 503, json: { error: 'workspace_unavailable' } })
      personal.values = body.values
      personal.revision++
      if (writes === 1) {
        await first.promise
        return route.abort('failed')
      }
    }
    return route.fulfill({ json: { workspace: { formatVersion: 1, revision: 1, values: {} }, personal, canManage: false } })
  })
  await page.goto('/crm/notifications')
  const popup = page.getByRole('switch', { name: 'В CRM · Упоминания' })
  const push = page.getByRole('switch', { name: 'Системные · Ответы' })
  await popup.click()
  await expect.poll(() => writes).toBe(1)
  await popup.click()
  await push.click()
  first.resolve()
  const error = page.getByRole('alert')
  const retry = error.getByRole('button', { name: 'Повторить' })
  await expect(error).toContainText('Не удалось сохранить')
  await expect(popup).toBeChecked()
  await expect(push).not.toBeChecked()
  await retry.click()
  await expect.poll(() => writes).toBe(2)
  await expect(error).toContainText('Не удалось сохранить')
  await expect(popup).toBeChecked()
  await expect(push).not.toBeChecked()
  await retry.click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(writes).toBe(3)
  await page.reload()
  await expect(popup).toBeChecked()
  await expect(push).not.toBeChecked()
})

test('a failed initial theme read offers retry or discard for account menu edits on an ordinary page', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { locale: 'ru', mode: 'light', 'other.theme': true }
  let failures = 2
  await page.route('**/api/web/theme', route => failures-- > 0 ?
    route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.fallback())
  await page.goto('/crm/profile')
  const choose = async () => {
    const menu = await openUserMenu(page)
    await menu.getByRole('radio', { name: 'English' }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  }
  const error = page.getByRole('alert').filter({ hasText: 'Could not load or save the theme' })
  await choose()
  await expect(error).toBeVisible()
  await error.getByRole('button', { name: 'Discard changes' }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Интерфейс и регион' }).click()
  await expect(page).toHaveURL('/crm/preferences')
  await page.goBack()
  await expect(page).toHaveURL('/crm/profile')
  await choose()
  const retry = error.getByRole('button', { name: 'Retry' })
  await retry.click()
  await expect.poll(() => failures).toBe(0)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await retry.click()
  await expect(page.getByText('Settings saved')).toBeVisible()
  expect(iam.preferences).toEqual({ locale: 'en', mode: 'light', 'other.theme': true })
  await (await openUserMenu(page)).getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL('/login')
})

test('a late initial theme read keeps choices made while it was loading', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'light', locale: 'ru', 'other.theme': true }
  const reading = gate()
  await page.route('**/api/web/theme', async route => {
    await reading.promise
    await route.fallback()
  })
  await page.goto('/crm/preferences')
  await page.getByRole('radio', { name: 'Тёмная тема' }).click()
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
  await expect(page.getByText('Date format · 12/31/2026')).toBeVisible()
  reading.resolve()
  await expect(page.getByText('Settings saved')).toBeVisible()
  expect(iam.preferences).toEqual({ mode: 'dark', locale: 'en', 'other.theme': true })
  expect(iam.requests.filter(request => request.method() === 'PUT')).toHaveLength(1)
})

test('browser Back waits for theme and workspace saves, with a reload warning only while pending', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { locale: 'ru', mode: 'light' }
  const theme = gate()
  const workspace = gate()
  await page.route('**/api/web/theme/preferences', async route => {
    await theme.promise
    await route.fallback()
  })
  await page.route('**/api/web/workspace/preferences', async route => {
    await workspace.promise
    await route.fallback()
  })
  await page.goto('/crm/profile')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Интерфейс и регион' }).click()
  const width = page.getByRole('combobox', { name: 'Ширина колонки канбана' })
  await width.click()
  await page.getByRole('option', { name: '420' }).click()
  await page.getByRole('radio', { name: 'Тёмная тема' }).click()
  const prompts: string[] = []
  page.on('dialog', async native => {
    prompts.push(native.type())
    await native.dismiss()
  })
  await page.evaluate(() => window.location.reload())
  await expect.poll(() => prompts).toEqual(['beforeunload'])
  await page.goBack()
  await expect(page).toHaveURL('/crm/preferences')
  const written = page.waitForResponse('**/api/web/workspace/preferences')
  workspace.resolve()
  await written
  await expect(width).toContainText('420')
  await expect(page).toHaveURL('/crm/preferences')
  theme.resolve()
  await expect(page).toHaveURL('/crm/profile')
  await page.goForward()
  await expect(page).toHaveURL('/crm/preferences')
  await page.reload()
  await expect(width).toContainText('420')
  await expect(page.getByRole('radio', { name: 'Тёмная тема' })).toBeChecked()
  expect(prompts).toEqual(['beforeunload'])
})

test('sign out waits for theme autosave and stays in the session when the write fails', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'light', locale: 'ru' }
  const failed = gate()
  await page.route('**/api/web/theme/preferences', async route => {
    await failed.promise
    await route.abort('failed')
  }, { times: 1 })
  await page.goto('/crm/profile')
  const menu = await openUserMenu(page)
  await menu.getByRole('radio', { name: 'Тёмная тема' }).click()
  await menu.getByRole('button', { name: 'Выйти' }).click()
  failed.resolve()
  const error = page.getByRole('alert')
  await expect(error).toContainText('Не удалось загрузить или сохранить тему')
  expect(iam.state).toBe('authenticated')
  await expect(page).toHaveURL('/crm/profile')
  await error.getByRole('button', { name: 'Повторить' }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  expect(iam.preferences.mode).toBe('dark')
  expect(iam.state).toBe('authenticated')
  await (await openUserMenu(page)).getByRole('button', { name: 'Выйти' }).click()
  await expect(page).toHaveURL('/login')
})

test('an incomplete task time stays editable on departure and can be discarded without resetting the preference', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.goto('/crm/preferences')
  const time = page.getByRole('textbox', { name: 'Начало дня для задач' })
  await expect(time).toHaveValue('09:00')
  await time.fill('12')
  const profile = page.locator('[data-shell=menu]').getByRole('button', { name: 'Профиль' })
  await profile.click()
  await expect(page).toHaveURL('/crm/preferences')
  await expect(time).toHaveValue(/^12/)
  await page.getByRole('button', { name: /Отменить правки.*Начало дня/ }).click()
  await expect(time).toHaveValue('09:00')
  expect(iam.requests.some(request => request.method() === 'PUT')).toBe(false)
  await profile.click()
  await expect(page).toHaveURL('/crm/profile')
})

test('a retired focus preference cannot override field styling', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', enhancedFocus: true }
  await page.goto('/crm/preferences')
  await expect(page.getByRole('button', { name: 'Настроить оформление' })).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Усиленный контур фокуса' })).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-enhanced-focus')
  await expect(page.getByRole('paragraph').filter({ hasText: 'Эти настройки действуют только для вас' })).toHaveCount(0)
})

test('keeping a concurrent time zone saves only the independent change and cancellation writes nothing', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  let workspace = { formatVersion: 1, revision: 1, values: { timeZone: 'UTC' } }
  const writes: unknown[] = []
  await page.route('**/api/web/{admin/,}workspace', route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      if (workspace.revision !== body.revision) return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
      writes.push(body)
      workspace = { ...body, revision: body.revision + 1 }
    }
    return route.fulfill({ json: { workspace, personal: { revision: 0, values: {} }, canManage: true } })
  })
  await page.goto('/crm/general')
  const zone = page.getByRole('combobox', { name: 'Часовой пояс CRM' })
  await zone.fill('Tokyo')
  await page.getByRole('option', { name: 'Asia/Tokyo' }).click()
  await page.getByRole('combobox', { name: 'Отображение телефона' }).click()
  await page.getByRole('option', { name: 'Без разделителей' }).click()
  workspace = { ...workspace, revision: 2, values: { timeZone: 'Europe/Moscow' } }
  const save = page.getByRole('button', { name: 'Сохранить', exact: true })
  await save.click()
  const review = page.getByRole('dialog')
  await expect(review).toContainText('Europe/Moscow')
  await expect(review).toContainText('Asia/Tokyo')
  await review.getByRole('button', { name: 'Отмена' }).click()
  expect(writes).toHaveLength(0)
  await expect(zone).toHaveValue('Asia/Tokyo')
  await expect(zone).toBeEditable()
  await save.click()
  await review.getByRole('button', { name: 'Оставить текущее' }).click()
  await expect.poll(() => writes).toEqual([{ formatVersion: 1, revision: 2, values: { timeZone: 'Europe/Moscow', displayFormat: 'compact' } }])
  await expect(zone).toHaveValue('Europe/Moscow')
})

test('an identical preference in another session needs no duplicate write or question', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let writes = 0
  const personal = { revision: 1, values: { kanbanColumnWidth: 360 } }
  await page.route('**/api/web/workspace{,/preferences}', route => {
    if (route.request().method() === 'PUT') {
      writes++
      if (writes === 1) {
        personal.revision++
        personal.values.kanbanColumnWidth = 420
        return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
      }
    }
    return route.fulfill({ json: { workspace: { revision: 1, formatVersion: 1, values: {} }, personal, canManage: false } })
  })
  await page.goto('/crm/preferences')
  const width = page.getByRole('combobox', { name: 'Ширина колонки канбана' })
  await width.click()
  await page.getByRole('option', { name: '420' }).click()
  await expect(page.getByText('Настройки сохранены')).toBeVisible()
  await expect(width).toContainText('420')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(writes).toBe(1)
})
