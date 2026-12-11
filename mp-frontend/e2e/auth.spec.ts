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
