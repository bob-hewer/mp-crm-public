import { type Page, type Request } from '@playwright/test'
import { credentials, expect, test } from './iam'

test.use({ locale: 'en-US' })

const deepLink = '/customers/17?filter=needs%20review&view=table#history'

function submissions(requests: Request[], endpoint: string) {
  return requests.filter(req =>
    req.method() === 'POST' && new URL(req.url()).pathname === '/api/web/iam/' + endpoint)
}

async function submit(page: Page, action: 'Sign in' | 'Create account') {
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
  expect(iam.requests.at(-1)?.url()).toMatch(/\/api\/web\/iam\/auth$/)
})

test('initial setup preserves the destination through registration and separate sign-in', async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.goto(deepLink)
  await expect(page).toHaveURL('/register')
  await expect(page.getByRole('heading', { name: 'Create account' })).toBeVisible()
  await submit(page, 'Create account')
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
  await expect(page.getByRole('heading', { name: 'Create account' })).toBeVisible()
  await expect(page).toHaveURL('/register')
  expect(iam.requests).toHaveLength(0)
  await submit(page, 'Create account')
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
  const create = page.getByRole('button', { name: 'Create account' })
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
