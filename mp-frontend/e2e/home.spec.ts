import { expect, test } from './iam'

test.use({ locale: 'ru-RU' })

test('opens the localized workspace in place with a valid session', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const navigations: string[] = []
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) navigations.push(new URL(frame.url()).pathname)
  })
  await page.goto('/?view=mine#today')
  await expect(page.getByRole('heading', { name: 'MP CRM' })).toBeVisible()
  await expect(page.getByText('Среда разработки')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(page).toHaveURL('/?view=mine#today')
  expect(navigations).not.toContain('/login')
  expect(navigations).not.toContain('/register')
  expect(iam.requests.some(request => new URL(request.url()).pathname === '/api/web/iam/auth')).toBe(true)
})
