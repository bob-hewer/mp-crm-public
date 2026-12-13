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
  const values = page.getByRole('main').locator('dd')

  async function expectHome() {
    await expect(page).toHaveURL(new URL('/', baseURL).href)
    await expect(signOut).toBeVisible()
    await expect.poll(async () => (await values.allTextContents()).some(
      text => text.trim().toLowerCase() === login.toLowerCase(),
    )).toBe(true)
  }

  await page.goto(baseURL)
  await expect(page).toHaveURL(new URL('/login', baseURL).href)
  await expect(signIn).toBeVisible()
  await enterCredential(page.getByLabel(/^(Login|Логин)$/), login)
  await enterCredential(page.getByLabel(/^(Password|Пароль)$/), password)
  const access = page.waitForResponse('**/api/web/iam/login')
  const profile = page.waitForResponse('**/api/web/profile')
  await signIn.click()
  expect((await access).status()).toBe(200)
  await expectHome()
  expect((await profile).status()).toBe(200)
  await page.reload()
  await expectHome()

  const logout = page.waitForResponse('**/api/web/iam/logout')
  await signOut.click()
  expect((await logout).status()).toBe(204)
  await expect(page).toHaveURL(new URL('/login', baseURL).href)
  await expect(signIn).toBeVisible()
  await page.reload()
  await expect(page).toHaveURL(new URL('/login', baseURL).href)
  await expect(signIn).toBeVisible()
})
