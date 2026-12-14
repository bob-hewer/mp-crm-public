import { expect, test, type Locator } from '@playwright/test'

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
  const signOut = page.getByRole('button', { name: /^(Sign out|Выйти)$/ })
  const remember = page.getByRole('checkbox', { name: /^(Remember me|Запомнить меня)$/ })
  const values = page.getByRole('main').locator('dd')

  async function sessionExpiries() {
    return (await page.context().cookies(baseURL))
      .filter(({ name }) => name.startsWith('mpcrm-session-'))
      .map(({ expires }) => expires)
  }

  async function expectHome() {
    await expect(page).toHaveURL(new URL('/', baseURL).href)
    await expect(signOut).toBeVisible()
    await expect.poll(async () => (await values.allTextContents()).some(
      text => text.trim().toLowerCase() === login.toLowerCase(),
    )).toBe(true)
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
      await expectHome()
      expect((await profile).status()).toBe(200)
      const expiries = await sessionExpiries()
      expect(expiries).toHaveLength(1)
      if (rememberMe) expect(expiries[0]).toBeGreaterThan(Date.now() / 1000)
      else expect(expiries[0]).toBe(-1)
      await page.reload()
      await expectHome()
      const marker = process.env.MPCRM_E2E_RECORD_MARKER
      if (marker && rememberMe) {
        // The isolated installation probe created this record before restart.
        // Leave manually supplied local accounts and their data untouched.
        const catalog = page.waitForResponse('**/api/web/records')
        await page.goto('/crm/ContainerSave')
        try {
          expect((await catalog).status()).toBe(200)
          await page.getByRole('row').filter({ hasText: marker }).click()
          const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
          const name = card.locator('[data-placement=name] input')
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
          await saved.click()
          await expect(page).toHaveURL(path)
          await expect(name).toHaveValue(value)
        } finally {
          await page.goto('/')
          await expectHome()
        }
      }
    } finally {
      const logout = page.waitForResponse('**/api/web/iam/logout')
      await signOut.click()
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
