import { type Page, type Request } from '@playwright/test'
import { credentials, expect, test } from './iam'

test.use({ locale: 'en-US' })

const deepLink = '/customers/17?filter=needs%20review&view=table#history'

function submissions(requests: Request[], endpoint: string) {
  return requests.filter(req =>
    req.method() === 'POST' && new URL(req.url()).pathname === '/api/web/iam/' + endpoint)
}

async function submit(page: Page, action: 'Sign in' | 'Register') {
  await page.getByLabel('Login', { exact: true }).fill(credentials.login)
  await page.getByLabel('Password', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: action, exact: true }).click()
}

test('sign-in restores the full protected URL across a login page reload', async ({ page, iam }) => {
  await page.goto(deepLink)
  await expect(page).toHaveURL('/login')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(submissions(iam.requests, 'login/challenge')).toHaveLength(0)
  await submit(page, 'Sign in')
  await expect(page).toHaveURL(deepLink)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  expect(submissions(iam.requests, 'login/challenge')).toHaveLength(1)
  expect(submissions(iam.requests, 'login').map(req => req.postDataJSON())).toEqual([credentials])
  await expect.poll(() => iam.requests.map(req => new URL(req.url()).pathname).slice(-2))
    .toEqual(['/api/web/iam/auth', '/api/web/theme'])
})

test('initial setup preserves the destination through registration and separate sign-in', async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.goto(deepLink)
  await expect(page).toHaveURL('/register')
  await expect(page.getByRole('heading', { name: 'Registration', exact: true })).toBeVisible()
  await submit(page, 'Register')
  await expect(page).toHaveURL('/login')
  expect(submissions(iam.requests, 'register').map(req => req.postDataJSON())).toEqual([credentials])
  expect(submissions(iam.requests, 'login')).toHaveLength(0)
  await submit(page, 'Sign in')
  await expect(page).toHaveURL(deepLink)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
})

test('anonymous visitors can register directly with the key from their invitation link', async ({ page, iam }) => {
  iam.state = 'unavailable' // Free registration must work independently of the auth probe.
  const invitationKey = 'test/a+b=c'
  await page.goto('/register#invitationKey=' + encodeURIComponent(invitationKey))
  await expect(page.getByRole('heading', { name: 'Join by invitation', exact: true })).toBeVisible()
  await expect(page).toHaveURL('/register')
  expect(iam.requests).toHaveLength(0)
  await submit(page, 'Register')
  await expect(page).toHaveURL('/login')
  expect(submissions(iam.requests, 'register').map(req => req.postDataJSON())).toEqual([
    { ...credentials, invitationKey },
  ])
  expect(submissions(iam.requests, 'login')).toHaveLength(0)
})

test('retry after an IAM outage leaves the destination intact', async ({ page, iam }) => {
  iam.state = 'unavailable'
  await page.goto(deepLink)
  await expect(page.getByRole('heading', { name: 'Sign-in service unavailable' })).toBeVisible()
  await expect(page).toHaveURL(deepLink)
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0)
  const before = iam.requests.length
  iam.state = 'authenticated'
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(page).toHaveURL(deepLink)
  expect(iam.requests.slice(before).some(req => new URL(req.url()).pathname === '/api/web/iam/auth')).toBe(true)
})

test('a failed background session check preserves the draft and retries only the check', async ({ page, iam }) => {
  await page.goto(deepLink)
  const login = page.getByLabel('Login', { exact: true })
  const password = page.getByLabel('Password', { exact: true })
  await login.fill(credentials.login)
  await password.fill(credentials.password)
  iam.state = 'unavailable'
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect(page.getByRole('alert')).toHaveText('Sign-in service unavailable')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled()
  iam.state = 'login_required'
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await expect(login).toHaveValue(credentials.login)
  await expect(password).toHaveValue(credentials.password)
  expect(iam.requests.every(req => req.method() === 'GET')).toBe(true)
})

test('setup explains invalid input locally and accepts a corrected Unicode password', async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.goto('/register')
  const login = page.getByLabel('Login', { exact: true })
  const password = page.getByLabel('Password', { exact: true })
  const create = page.getByRole('button', { name: 'Register' })
  await login.fill('qa@example.test')
  await password.fill('😀'.repeat(13))
  await create.click()
  await expect(login).toBeFocused()
  await expect(login).toHaveAccessibleDescription(/domain/)
  await expect(password).toHaveAttribute('aria-invalid', 'true')
  expect(submissions(iam.requests, 'register')).toHaveLength(0)
  await login.fill(credentials.login)
  await password.fill('😀'.repeat(14))
  await create.click()
  await expect(page).toHaveURL('/login')
  expect(submissions(iam.requests, 'register')).toHaveLength(1)
})

test('remembers the explicit choices across registration and reload, then saves them after separate sign-in', async ({ page, iam }) => {
  iam.state = 'setup_required'
  iam.preferences = { 'extra.key': [1, null] }
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/register')
  const shell = page.locator('main')
  await expect(page.getByRole('radio', { name: 'System theme' })).toBeChecked()
  await expect(shell).toHaveCSS('color-scheme', 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(shell).toHaveCSS('color-scheme', 'light')
  await page.getByRole('radio', { name: 'Dark theme' }).click()
  await page.getByRole('radio', { name: 'Русский' }).click()
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(shell).toHaveCSS('color-scheme', 'dark')
  await expect(page.getByRole('radio', { name: 'Тёмная тема' })).toBeChecked()

  await page.getByLabel('Логин', { exact: true }).fill(credentials.login)
  await page.getByLabel('Пароль', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: 'Зарегистрироваться' }).click()
  await expect(page).toHaveURL('/login')
  expect(iam.requests.some(req => req.url().includes('/theme'))).toBe(false)
  await expect(page.getByLabel('Пароль', { exact: true })).toHaveValue('')
  await page.getByLabel('Логин', { exact: true }).fill(credentials.login)
  await page.getByLabel('Пароль', { exact: true }).fill(credentials.password)
  const saved = page.waitForResponse('**/api/web/theme/preferences')
  await page.getByRole('button', { name: 'Войти' }).click()
  expect(await (await saved).finished()).toBeNull()
  await expect(page.getByText('Среда разработки')).toBeVisible()
  await expect.poll(() => iam.preferences).toEqual({ 'extra.key': [1, null], mode: 'dark', locale: 'ru' })
  await page.reload()
  await expect(page.getByText('Среда разработки')).toBeVisible()
  expect(iam.requests.filter(req => req.method() === 'PUT')).toHaveLength(1)
})

test('applies account language and theme without writing browser defaults on a returning session', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru' }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await expect(page.getByText('Среда разработки')).toBeVisible()
  await expect(page.getByRole('main')).toHaveCSS('color-scheme', 'dark')
  expect(iam.requests.every(req => req.method() === 'GET')).toBe(true)
})

test('keeps the tile positions stable and checks both empty inputs in the active language', async ({ page, iam }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto('/login')
  const form = page.getByRole('form')
  await expect(form).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const login = page.getByLabel('Login', { exact: true })
  const password = page.getByLabel('Password', { exact: true })
  const button = form.getByRole('button', { name: 'Sign in' })
  const before = await button.boundingBox()
  expect(before?.width).toBe(254)
  expect(before?.height).toBe(32)
  await button.click()
  await expect(login).toBeFocused()
  await expect(page.locator('[role="tooltip"][data-tone="danger"]')).toHaveCount(2)
  expect(await button.boundingBox()).toEqual(before)
  await login.fill(credentials.login)
  await expect(page.locator('[role="tooltip"][data-tone="danger"]')).toHaveCount(1)
  await page.getByRole('radio', { name: 'Русский' }).click()
  await expect(page.locator('[role="tooltip"][data-tone="danger"]')).toHaveText('Заполните поле')
  await expect(page.getByLabel('Логин', { exact: true })).toHaveValue(credentials.login)
  await page.getByRole('radio', { name: 'English' }).click()
  await password.fill('short')
  await page.getByRole('button', { name: 'Show password' }).click()
  await expect(password).toHaveAttribute('type', 'text')
  await page.getByRole('button', { name: 'Hide password' }).click()
  await expect(password).toHaveAttribute('type', 'password')
  await expect(page.locator('[role="tooltip"][data-tone="danger"]')).toHaveCount(0)
  expect(iam.requests.every(req => req.method() === 'GET')).toBe(true)
})
