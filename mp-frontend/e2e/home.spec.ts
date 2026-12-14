import { credentials, expect, registration, test } from './iam'

test.use({ locale: 'ru-RU' })

test('opens the localized workspace in place with a valid session', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const navigations: string[] = []
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) navigations.push(new URL(frame.url()).pathname)
  })
  await page.goto('/?view=mine#today')
  await expect(page.getByRole('heading', { name: 'MP CRM' })).toBeVisible()
  await expect(page.getByText(registration.login)).toBeVisible()
  await expect(page.getByText(registration.email)).toBeVisible()
  await expect(page.getByText(registration.name)).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(page).toHaveURL('/?view=mine#today')
  expect(navigations).not.toContain('/login')
  expect(navigations).not.toContain('/register')
  expect(iam.requests.some(request => new URL(request.url()).pathname === '/api/web/iam/auth')).toBe(true)
})

test('a different session profile is never shown under the previous identity', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/profile', route => route.fulfill({ json: {
    subjectId: 'different-user', login: 'other-user', name: 'Other User', version: 2,
  } }))
  await page.goto('/')
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить профиль')
  await expect(page.getByText('Other User')).toHaveCount(0)
  await expect(page.getByText('other-user')).toHaveCount(0)
  await page.unroute('**/api/web/profile')
  await page.getByRole('button', { name: 'Повторить' }).click()
  await expect(page.getByText(credentials.login)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('an expired profile request rechecks the session and leaves the protected page', async ({ page, iam }) => {
  iam.state = 'authenticated'
  // Both protected reads start together after the initial session check.
  await page.route('**/api/web/theme', route => route.fulfill({ status: 401, json: { error: 'unauthorized' } }))
  await page.route('**/api/web/profile', async route => {
    iam.state = 'login_required'
    await route.fulfill({ status: 401, json: { error: 'unauthorized' } })
  })
  await page.goto('/')
  await expect(page).toHaveURL('/login')
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible()
  expect(iam.requests.every(request => request.method() === 'GET')).toBe(true)
})
