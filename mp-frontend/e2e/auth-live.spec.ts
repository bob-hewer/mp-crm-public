import { expect, test, type Locator } from '@playwright/test'
import product from '../../package.json' with { type: 'json' }
import { openUserMenu } from './user-menu'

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

test('the Go session survives a reload and ends on explicit sign-out', async ({ page }) => {
  const signIn = page.getByRole('button', { name: /^(Sign in|Войти)$/ })
  const remember = page.getByRole('checkbox', { name: /^(Remember me|Запомнить меня)$/ })

  async function sessionExpiries() {
    return (await page.context().cookies(baseURL))
      .filter(({ name }) => name.startsWith('mpcrm-session-'))
      .map(({ expires }) => expires)
  }

  async function expectWorkspace(displayName: string) {
    await expect(page).toHaveURL(url => url.origin === new URL(baseURL).origin && /^\/crm(?:\/(?:dashboard|[A-Z][A-Za-z0-9]*))?$/.test(url.pathname))
    await expect(page.getByTestId('work-area')).toBeVisible()
    const menu = await openUserMenu(page)
    await expect(menu.getByRole('button', { name: /^(Sign out|Выйти)$/ })).toBeVisible()
    // Keep profile values out of the report, including on an assertion failure.
    await expect.poll(async () => (await menu.allTextContents()).some(text => text.includes(displayName))).toBe(true)
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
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
    try {
      const response = await profile
      expect(response.status()).toBe(200)
      const account = await response.json()
      expect([account.login, account.email].includes(login.toLowerCase())).toBe(true)
      const displayName = account.name || account.login
      await expectWorkspace(displayName)
      const expiries = await sessionExpiries()
      expect(expiries).toHaveLength(1)
      if (rememberMe) expect(expiries[0]).toBeGreaterThan(Date.now() / 1000)
      else expect(expiries[0]).toBe(-1)
      await page.reload()
      await expectWorkspace(displayName)
      const marker = process.env.MPCRM_E2E_RECORD_MARKER
      if (marker && rememberMe) {
        const about = page.getByRole('button', { name: /^(About|О программе)$/ })
        await about.click()
        const dialog = page.getByRole('dialog', { name: /^(About|О программе)$/ })
        try {
          await expect(dialog.getByText(product.version, { exact: true })).toBeVisible()
          await expect(dialog).not.toContainText(/Local build|Локальная сборка/)
        } finally {
          await page.keyboard.press('Escape')
        }
        await expect(about).toBeFocused()

        // Only the disposable lifecycle fixture has known configuration.
        // Compare booleans to keep actual installation values out of reports.
        await page.goto('/crm/environment')
        const variables = page.getByRole('table', { name: /^(Environment variables|Переменные окружения)$/ })
        await expect(variables).toBeVisible()
        async function hasCell(name: string, value: RegExp) {
          const row = variables.getByRole('row').filter({ has: page.getByText(name, { exact: true }) })
          return row.getByRole('cell', { name: value }).isVisible()
        }
        expect(await hasCell('DB_USER', /^mpcrm$/)).toBe(true)
        expect(await hasCell('DB_PASSWORD', /^(Configured|Задан)$/)).toBe(true)
        expect(await hasCell('WORKFLOW_HTTP_ORIGINS', /^(Default|По умолчанию)$/)).toBe(true)

        const client = 'GOOGLE_OAUTH_CLIENT_ID'
        const secret = 'GOOGLE_OAUTH_CLIENT_SECRET'
        const sample = crypto.randomUUID()
        const saveSettings = async () => {
          const response = page.waitForResponse(r => r.url().endsWith('/api/web/admin/environment') && r.request().method() === 'PUT')
          await page.getByTestId('work-area').getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
          const result = await response
          expect(result.status()).toBe(200)
          expect((await result.text()).includes(sample)).toBe(false)
        }
        const ready = variables.getByText(/^(OAuth configured|OAuth настроен)$/)
        await variables.getByLabel(client, { exact: true }).fill('sample-' + marker)
        await enterCredential(variables.getByLabel(secret, { exact: true }), sample)
        await saveSettings()
        await expect(ready).toHaveCount(1)
        expect(await hasCell(secret, /^(Configured|Задан)$/)).toBe(true)
        expect((await variables.getByLabel(secret, { exact: true }).inputValue()).length).toBe(0)
        for (const name of [client, secret]) {
          const row = variables.getByRole('row').filter({ has: page.getByText(name, { exact: true }) })
          await row.getByRole('button', { name: /^(Use original source|Вернуть исходное значение)$/ }).click()
        }
        await saveSettings()
        await expect(ready).toHaveCount(0)
        expect(await hasCell(secret, /^(Not configured|Не задан)$/)).toBe(true)

        // The isolated installation probe created this record before restart.
        // Leave manually supplied local accounts and their data untouched.
        const catalog = page.waitForResponse('**/api/web/records')
        await page.goto('/crm/ContainerSave')
        try {
          expect((await catalog).status()).toBe(200)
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
          await name.fill(value)
          await card.getByRole('button', { name: /^(Save draft|Сохранить черновик)$/ }).click()
          await expect(card.getByText(/^(Draft saved|Черновик сохранён)$/)).toBeVisible()
          await page.reload()
          await expect(name).toHaveValue(value)
          const save = page.waitForResponse('**/api/web/records/ContainerSave/drafts/*/save')
          await card.getByRole('button', { name: /^(Create record|Создать запись)$/ }).click()
          const created = await save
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
        } finally {
          await page.goto('/')
          await expectWorkspace(displayName)
        }
      }
    } finally {
      const menu = await openUserMenu(page)
      const logout = page.waitForResponse('**/api/web/iam/logout')
      await menu.getByRole('button', { name: /^(Sign out|Выйти)$/ }).click()
      expect((await logout).status()).toBe(204)
    }
    await expect(page).toHaveURL(new URL('/login', baseURL).href)
    await expect(signIn).toBeVisible()
    expect(await sessionExpiries()).toHaveLength(0)
    await page.reload()
    await expect(page).toHaveURL(new URL('/login', baseURL).href)
    await expect(signIn).toBeVisible()
  }
})
