import { credentials, expect, test } from './iam'

test.use({ locale: 'en-US' })

test('password recovery removes the fragment and requires a separate sign-in', async ({ page, iam }) => {
  await page.goto('/reset-password#resetKey=private%2Bfixture')
  await expect(page).toHaveURL('/reset-password')
  await expect(page.getByLabel('Login', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible()
  expect(iam.requests.map(req => new URL(req.url()).pathname)).toEqual(['/api/web/iam/entry-messages'])
  await page.getByLabel('New password', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: 'Save password' }).click()
  await expect(page).toHaveURL('/login')
  await expect(page.getByText('Password saved. Sign in with your new password.')).toBeVisible()
  expect(iam.requests.map(request => new URL(request.url()).pathname)).toEqual([
    '/api/web/iam/entry-messages', '/api/web/iam/password/reset', '/api/web/iam/auth',
  ])
  expect(iam.requests[1].postDataJSON()).toEqual({ resetKey: 'private+fixture', newPassword: credentials.password })
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('')
})

test('the scrubbed password recovery page cannot replay the link after reload', async ({ page, iam }) => {
  await page.goto('/reset-password#resetKey=one-time')
  await expect(page).toHaveURL('/reset-password')
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('Request a new link')
  expect(iam.requests.every(req => new URL(req.url()).pathname === '/api/web/iam/entry-messages')).toBe(true)
})
