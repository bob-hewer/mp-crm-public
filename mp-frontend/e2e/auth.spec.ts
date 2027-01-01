import { type Page, type Request } from '@playwright/test'
import { credentials, expect, registration, test } from './iam'
import { openUserMenu } from './user-menu'

test.use({ locale: 'en-US' })

const deepLink = '/customers/17?filter=needs%20review&view=table#history'

function submissions(requests: Request[], endpoint: string) {
  return requests.filter(req =>
    req.method() === 'POST' && new URL(req.url()).pathname === '/api/web/iam/' + endpoint)
}

function expectRegistrationLogin(requests: Request[], rememberMe = false, password = registration.password) {
  const paths = requests.map(request => request.method() + ' ' + new URL(request.url()).pathname)
  const start = paths.indexOf('POST /api/web/iam/register')
  expect(paths.slice(start, start + 4)).toEqual([
    'POST /api/web/iam/register', 'POST /api/web/iam/login/challenge', 'POST /api/web/iam/login', 'GET /api/web/iam/auth',
  ])
  expect(submissions(requests, 'register')).toHaveLength(1)
  expect(submissions(requests, 'login/challenge')).toHaveLength(1)
  expect(submissions(requests, 'login').map(request => request.postDataJSON())).toEqual([
    { login: registration.login, password, ...(rememberMe && { rememberMe: true }) },
  ])
}

async function submit(page: Page, action: 'Sign in' | 'Register', locked?: 'email' | 'login') {
  if (action === 'Register') {
    await page.getByLabel('Full Name', { exact: true }).fill(registration.name)
    if (locked !== 'email') await page.getByLabel('Email', { exact: true }).fill(registration.email)
    if (locked !== 'login') await page.getByLabel('Login', { exact: true }).fill(registration.login)
  } else {
    await page.getByLabel('Login', { exact: true }).fill(credentials.login)
  }
  await page.getByLabel('Password', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: action, exact: true }).click()
}

async function expectFixedLabels(page: Page, count: number) {
  const fields = page.getByRole('form').locator('.crm-entry[data-field-layout=tile]')
  await expect(fields).toHaveCount(count)
  for (const field of await fields.all()) {
    await expect(field.locator('[data-field-caption] > label')).toHaveCSS('translate', 'none')
    await expect(field.locator('[data-field-entry]')).toHaveCSS('box-shadow', /-1px/)
  }
}

test('sign-in restores the full protected URL across a login page reload', async ({ page, iam }) => {
  await page.goto(deepLink)
  await expect(page).toHaveURL('/login')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  const brand = page.getByText('MP CRM', { exact: true })
  await expect(brand).toHaveCSS('cursor', 'default')
  await expect(brand).toHaveCSS('user-select', 'none')
  await expect(page.getByRole('form')).toHaveCSS('width', '320px')
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCSS('width', '320px')
  const remember = page.getByRole('checkbox', { name: 'Remember me', exact: true })
  await expect(remember).toBeVisible()
  await expect(remember).not.toBeChecked()
  expect(submissions(iam.requests, 'login/challenge')).toHaveLength(0)
  await submit(page, 'Sign in')
  await expect(page).toHaveURL(deepLink)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(page.getByRole('main').getByText('404', { exact: true })).toBeVisible()
  expect(submissions(iam.requests, 'login/challenge')).toHaveLength(1)
  expect(submissions(iam.requests, 'login').map(req => req.postDataJSON())).toEqual([credentials])
  await expect.poll(() => iam.requests.map(req => new URL(req.url()).pathname).slice(-2))
    .toEqual(['/api/web/iam/auth', '/api/web/theme'])
})

test('one setup submission registers, signs in and restores the protected destination', async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.goto(deepLink)
  await expect(page).toHaveURL('/register')
  await expect(page.getByRole('heading', { name: 'Registration', exact: true })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Remember me' })).not.toBeChecked()
  await expect(page.getByRole('form').locator('[data-field-usage=admin][data-field-layout=tile]')).toHaveCount(4)
  await expectFixedLabels(page, 4)
  await expect(page.getByRole('button', { name: 'Register' })).toHaveCSS('width', '320px')
  await expect(page.getByRole('button', { name: 'Register' })).toHaveCSS('height', '32px')
  await submit(page, 'Register')
  await expect(page).toHaveURL(deepLink)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  expect(submissions(iam.requests, 'register').map(req => req.postDataJSON())).toEqual([registration])
  expectRegistrationLogin(iam.requests)
})

for (const locked of ['email', 'login'] as const) test(`invitation binds the ${locked} before submitting the form`, async ({ page, iam }) => {
  iam.state = 'unavailable' // Registration must work independently of the auth probe.
  iam.invitation = locked === 'login' ? { login: registration.login } : { email: registration.email }
  const invitationKey = 'test/a+b=c'
  await page.goto('/register#invitationKey=' + encodeURIComponent(invitationKey))
  await expect(page.getByRole('heading', { name: 'Join by invitation', exact: true })).toBeVisible()
  const remember = page.getByRole('checkbox', { name: 'Remember me', exact: true })
  await expect(remember).not.toBeChecked()
  if (locked === 'email') await remember.click()
  await expect(page).toHaveURL('/register')
  const fixed = page.getByRole('form').locator('dl[data-field-usage=admin]')
  await expect(fixed.getByText(registration[locked], { exact: true })).toBeVisible()
  await expect(fixed.locator('input,button,[tabindex]')).toHaveCount(0)
  await expect(fixed.locator('svg')).toHaveCount(1)
  expect(iam.requests.map(req => new URL(req.url()).pathname).sort()).toEqual([
    '/api/web/iam/entry-messages', '/api/web/iam/invitations/preview',
  ])
  expect(submissions(iam.requests, 'invitations/preview').map(req => req.postDataJSON())).toEqual([{ invitationKey }])
  await submit(page, 'Register', locked)
  await expect(page).toHaveURL('/crm')
  await expect(page.getByTestId('work-area')).toBeVisible()
  expect(submissions(iam.requests, 'register').map(req => req.postDataJSON())).toEqual([
    { ...registration, invitationKey },
  ])
  expectRegistrationLogin(iam.requests, locked === 'email')
})

for (const step of ['login/challenge', 'login']) test(`an unavailable ${step} after registration offers manual sign-in`, async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.route('**/api/web/iam/' + step, route => {
    iam.requests.push(route.request())
    return route.fulfill({ status: 503, json: { error: 'iam_unavailable' } })
  }, { times: 1 })
  await page.goto('/register')
  await submit(page, 'Register')
  await expect(page).toHaveURL('/login')
  await expect(page.getByText('Your account was created. Sign in to continue.')).toBeVisible()
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Register' })).toHaveCount(0)
  expect(submissions(iam.requests, step)).toHaveLength(1)
  await page.getByRole('checkbox', { name: 'Remember me' }).click()
  await submit(page, 'Sign in')
  await expect(page).toHaveURL('/crm')
  await expect(page.getByTestId('work-area')).toBeVisible()
  expect(submissions(iam.requests, 'register')).toHaveLength(1)
  expect(submissions(iam.requests, 'login/challenge')).toHaveLength(2)
  expect(submissions(iam.requests, 'login').at(-1)?.postDataJSON()).toEqual({ ...credentials, rememberMe: true })
})

test('retrying the session check after registration does not replay login or registration', async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.goto('/register')
  await expect(page.getByRole('heading', { name: 'Registration', exact: true })).toBeVisible()
  await page.route('**/api/web/iam/auth', route => {
    iam.requests.push(route.request())
    return route.fulfill({ status: 503, json: { error: 'iam_unavailable' } })
  }, { times: 1 })
  await submit(page, 'Register')
  await expect(page.getByRole('heading', { name: 'Sign-in service unavailable' })).toBeVisible()
  await expect(page.getByRole('form')).toHaveCount(0)
  const before = iam.requests.length
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page).toHaveURL('/crm')
  await expect(page.getByTestId('work-area')).toBeVisible()
  expect(new URL(iam.requests[before].url()).pathname).toBe('/api/web/iam/auth')
  expectRegistrationLogin(iam.requests)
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
  const email = page.getByLabel('Email', { exact: true })
  await page.getByLabel('Full Name', { exact: true }).fill(registration.name)
  await email.fill('qa@example.test')
  await login.fill(registration.email)
  await password.fill('😀'.repeat(13))
  await create.click()
  await expect(email).toBeFocused()
  await expect(email).toHaveAccessibleDescription(/domain/)
  await expect(login).toHaveAttribute('aria-invalid', 'true')
  await expect(password).toHaveAttribute('aria-invalid', 'true')
  expect(submissions(iam.requests, 'register')).toHaveLength(0)
  await email.fill(registration.email)
  await login.fill(registration.login)
  await password.fill('😀'.repeat(14))
  await create.click()
  await expect(page).toHaveURL('/crm')
  await expect(page.getByTestId('work-area')).toBeVisible()
  expectRegistrationLogin(iam.requests, false, '😀'.repeat(14))
})

test('keeps preferences across reload and saves them after automatic sign-in from setup', async ({ page, iam }) => {
  iam.state = 'setup_required'
  iam.preferences = { 'extra.key': [1, null] }
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/register')
  const shell = page.locator('main')
  const switches = shell.getByRole('radiogroup')
  async function checkSurface() {
    const background = await shell.locator('section').evaluate(el => getComputedStyle(el).backgroundColor)
    await expect(switches).toHaveCount(2)
    for (const control of await switches.all()) await expect(control).toHaveCSS('background-color', background)
  }
  await expect(page.getByRole('radio', { name: 'System theme' })).toBeChecked()
  await expect(shell).toHaveCSS('color-scheme', 'dark')
  await checkSurface()
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(shell).toHaveCSS('color-scheme', 'light')
  for (const control of await switches.all()) {
    const active = await control.locator(':scope > span').evaluate(el => getComputedStyle(el).backgroundColor)
    await expect(control).not.toHaveCSS('background-color', active)
  }
  await page.getByRole('radio', { name: 'Dark theme' }).click()
  await page.getByRole('radio', { name: 'Русский' }).click()
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(shell).toHaveCSS('color-scheme', 'dark')
  await expect(page.getByRole('radio', { name: 'Тёмная тема' })).toBeChecked()

  await page.getByLabel('Полное имя', { exact: true }).fill(registration.name)
  await page.getByLabel('Почта', { exact: true }).fill(registration.email)
  await page.getByLabel('Логин', { exact: true }).fill(registration.login)
  await page.getByLabel('Пароль', { exact: true }).fill(credentials.password)
  expect(iam.requests.some(req => req.url().includes('/theme'))).toBe(false)
  const remember = page.getByRole('checkbox', { name: 'Запомнить меня', exact: true })
  await expect(remember).toBeVisible()
  await expect(remember).not.toBeChecked()
  await remember.click()
  await expect(remember).toBeChecked()
  const saved = page.waitForResponse('**/api/web/theme/preferences')
  await page.getByRole('button', { name: 'Зарегистрироваться' }).click()
  expect(await (await saved).finished()).toBeNull()
  await expect(page).toHaveURL('/crm')
  expectRegistrationLogin(iam.requests, true)
  expect(submissions(iam.requests, 'register')[0].postDataJSON()).toEqual(registration)
  const menu = await openUserMenu(page, 'Меню пользователя')
  await expect(menu.getByText(registration.name, { exact: true })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'Выйти' })).toBeVisible()
  await expect.poll(() => iam.preferences).toEqual({ 'extra.key': [1, null], mode: 'dark', locale: 'ru' })
  await page.reload()
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
  await expect((await openUserMenu(page, 'Меню пользователя')).getByRole('button', { name: 'Выйти' })).toBeVisible()
  expect(iam.requests.filter(req => req.method() === 'PUT')).toHaveLength(1)
})

test('applies account language and theme without writing browser defaults on a returning session', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark', locale: 'ru' }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await expect(page).toHaveURL('/crm')
  await expect(page.getByTestId('work-area')).toHaveCSS('color-scheme', 'dark')
  await expect((await openUserMenu(page, 'Меню пользователя')).getByRole('button', { name: 'Выйти' })).toBeVisible()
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
  const caption = form.getByText('Login', { exact: true })
  await expectFixedLabels(page, 2)
  const normal = await caption.evaluate(node => getComputedStyle(node).color)
  const button = form.getByRole('button', { name: 'Sign in' })
  const before = await button.boundingBox()
  expect(before?.width).toBe(254)
  expect(before?.height).toBe(32)
  const help = page.locator('[role=tooltip][data-tone=neutral]')
  await login.press('Shift+F1')
  await expect(help).toHaveText('Enter your login or email address.')
  await page.keyboard.press('Escape')
  await expect(help).toHaveCount(0)
  await expect(login).toBeFocused()
  await button.click()
  await expect(login).toBeFocused()
  await expect(form.locator('[data-field-help=issue]')).toHaveCount(2)
  await expect(login).toHaveAccessibleDescription('Required')
  const failure = await form.locator('[data-field-help=issue]').first().evaluate(node => getComputedStyle(node).color)
  expect(failure).not.toBe(normal)
  await expect(caption).toHaveCSS('color', failure)
  const panels = page.locator('[role="tooltip"][data-tone="danger"]')
  await expect(panels).toHaveCount(1)
  await form.locator('[data-field-help=issue]').last().hover()
  await expect(panels).toHaveCount(2)
  await panels.last().hover()
  await expect(panels).toHaveCount(2)
  await expect(login).toBeFocused()
  expect(await button.boundingBox()).toEqual(before)
  await login.fill(credentials.login)
  await expect(panels).toHaveCount(1)
  await expect(caption).toHaveCSS('color', normal)
  await expect(login).toHaveAccessibleDescription('Enter your login or email address.')
  const info = form.locator('[data-field-help=info]')
  await password.focus()
  await info.hover()
  await expect(help).toBeVisible()
  await help.hover()
  await expect(panels).toHaveCount(1)
  await expect(password).toBeFocused()
  await button.hover()
  await expect(help).toHaveCount(0)
  await expect(panels).toHaveCount(1)
  await expect(password).toBeFocused()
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

test('login limits use the last response, retain the form and expire without submitting', async ({ page, iam }) => {
  await page.clock.install()
  let attempts = 0
  await page.route('**/api/web/iam/login', async route => {
    attempts++
    if (attempts <= 2) {
      await route.fulfill({ status: 401, json: { error: 'unauthorized', remainingAttempts: attempts === 1 ? 5 : 1 } })
      return
    }
    await route.fulfill({ status: 429, json: { error: 'too_many_login_attempts', retryAfterSeconds: 3690 } })
  })
  await page.goto('/login')
  await submit(page, 'Sign in')
  const alert = page.getByRole('alert')
  const button = page.getByRole('button', { name: 'Sign in', exact: true })
  await expect(alert).toContainText('Failed attempts remaining before lockout: 5')
  const passwordBox = (await page.getByLabel('Password', { exact: true }).boundingBox())!
  const rememberBox = (await page.getByRole('checkbox', { name: 'Remember me', exact: true }).boundingBox())!
  const alertBox = (await alert.boundingBox())!
  expect(passwordBox.y + passwordBox.height).toBeLessThanOrEqual(rememberBox.y)
  expect(rememberBox.y + rememberBox.height).toBeLessThanOrEqual(alertBox.y)
  expect(alertBox.y + alertBox.height).toBeLessThanOrEqual((await button.boundingBox())!.y)
  await button.click()
  await expect(alert).toContainText('Failed attempts remaining before lockout: 1')
  await button.click()
  const timer = page.getByRole('timer')
  await expect(alert).toContainText('Sign-in blocked')
  await expect(alert).toContainText('Too many failed sign-in attempts.')
  await expect(timer).toHaveText('Sign-in unlocks in 1 hr, 2 min')
  await expect(button).toBeDisabled()
  await page.getByRole('radio', { name: 'Русский' }).click()
  await expect(alert).toContainText('Вход заблокирован')
  await expect(alert).toContainText('Превышено число неудачных попыток.')
  await expect(timer).toHaveText('Разблокировка через 1 ч, 2 м')
  await page.evaluate(() => document.fonts.ready)
  const lines = await alert.locator('[data-slot=alert-title], [data-slot=alert-description]').evaluateAll(nodes => nodes.map(node =>
    Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight))))
  expect(lines).toEqual([1, 3])
  await page.setViewportSize({ width: 300, height: 640 })
  const duration = timer.locator('time')
  await expect(duration).toHaveText('1 ч, 2 м')
  await expect(duration).toHaveCSS('white-space', 'nowrap')
  const wraps = await timer.evaluate(line => {
    const time = line.querySelector('time')!
    const height = parseFloat(getComputedStyle(line).lineHeight)
    return {
      line: Math.round(line.getBoundingClientRect().height / height),
      duration: Math.round(time.getBoundingClientRect().height / height),
      fits: time.getBoundingClientRect().right <= line.getBoundingClientRect().right,
    }
  })
  expect(wraps).toEqual({ line: 2, duration: 1, fits: true })
  await page.clock.fastForward(180000)
  await expect(timer).toHaveText('Разблокировка через 59 м')
  await page.clock.fastForward(3480000)
  await expect(timer).toHaveText('Разблокировка через 1 м')
  const password = page.getByLabel('Пароль', { exact: true })
  await password.press('Enter')
  await page.clock.fastForward(30000)
  await expect(alert).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Войти' })).toBeEnabled()
  await expect(password).toHaveValue(credentials.password)
  expect(attempts).toBe(3)
  expect(submissions(iam.requests, 'login/challenge')).toHaveLength(3)
})

test('manual lockout on the challenge has no timer and sends no credentials', async ({ page, iam }) => {
  await page.route('**/api/web/iam/login/challenge', route => route.fulfill({
    status: 429, json: { error: 'too_many_login_attempts', requiresManualReset: true },
  }))
  await page.goto('/login')
  await submit(page, 'Sign in')
  const alert = page.getByRole('alert')
  await expect(alert.locator('[data-slot=alert-title], [data-slot=alert-description]')).toHaveText(['Sign-in blocked', 'Too many failed sign-in attempts.'])
  await page.getByRole('radio', { name: 'Русский' }).click()
  await expect(alert.locator('[data-slot=alert-title], [data-slot=alert-description]')).toHaveText(['Вход заблокирован', 'Превышено число неудачных попыток.'])
  await expect(page.getByRole('timer')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Войти' })).toBeDisabled()
  expect(submissions(iam.requests, 'login')).toHaveLength(0)
})
