import { I18nProvider } from '@lingui/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from './App'
import { createI18n } from './i18n'

const base = '/api/web/iam/'
const messagesUrl = base + 'entry-messages'
const themeUrl = '/api/web/theme'
const recordsUrl = '/api/web/records'
const actionsUrl = '/api/web/actions'
const assignmentPreviewUrl = '/api/web/workflow-inbox?limit=1'
const notificationsUrl = '/api/web/notifications?limit=20'
const profileUrl = '/api/web/profile'
const profile = { subjectId: 'user-id', login: 'first.user', name: 'First User', email: 'account@example.org', version: 1 }
const theme = {
  theme: { formatVersion: 1, revision: 3, values: { mode: 'system' } },
  personal: { revision: 1, values: { 'future.key': 42 } }, canManage: false,
}
const signedIn = { state: 'authenticated', subjectId: 'user-id', csrfToken: 'session' }
function json(value: unknown, status = 200) { return Response.json(value, { status }) }
function Path() {
  const { pathname, search, hash } = useLocation()
  return <output aria-label="Location">{pathname + search + hash}</output>
}
function mount(path: string, handler: (url: string, init?: RequestInit) => Response, state?: unknown, language = 'en', messageOverrides?: Record<string, Record<string, string>>) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === notificationsUrl && init?.method === 'GET') return json({ items: [], unread: 0 })
    if ((url === actionsUrl || url === assignmentPreviewUrl) && init?.method === 'GET') return json({ items: [] })
    if (url === recordsUrl) return json({ revision: '1', items: [] })
    if (url === themeUrl) return json({ ...theme, messageOverrides })
    if (url === '/api/web/workspace') return json({ ...theme, workspace: theme.theme })
    if (url === profileUrl) return json(profile)
    if (url === profileUrl + '/avatar') return json({ value: null })
    return handler(url, init)
  })
  vi.stubGlobal('fetch', fetcher)
  const client = new QueryClient()
  const { pathname, search, hash } = new URL(path, 'http://localhost')
  const router = createMemoryRouter([{ path: '*', element: <><App /><Path /></> }], {
    initialEntries: [{ pathname, search, hash, state }],
  })
  render(<I18nProvider i18n={createI18n([language])}><QueryClientProvider client={client}>
    <RouterProvider router={router} /></QueryClientProvider></I18nProvider>)
  return fetcher
}
afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

it.each(['login_required', 'setup_required'])('keeps unsent %s inputs on a failed background check and retries only the check', async state => {
  let offline = false
  const fetcher = mount('/crm/contact', () => offline ? json({}, 503) : json({ state }))
  const login = await screen.findByLabelText('Login')
  const password = screen.getByLabelText('Password')
  await userEvent.type(login, 'First.User')
  await userEvent.type(password, 'draft password')
  offline = true
  window.dispatchEvent(new Event('visibilitychange'))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.getByLabelText('Password')).toBe(password)
  expect(screen.getByRole('button', { name: state === 'setup_required' ? 'Register' : 'Sign in' })).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('Sign-in service unavailable')
  offline = false
  await userEvent.click(retry)
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(screen.getByLabelText('Login')).toHaveValue('First.User')
  expect(screen.getByLabelText('Password')).toHaveValue('draft password')
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(base + 'auth'))
})

it('hides protected content when a background check fails', async () => {
  let offline = false
  mount('/', () => offline ? json({}, 503) : json(signedIn))
  await screen.findByTestId('work-area', {}, { timeout: 5000 })
  offline = true
  window.dispatchEvent(new Event('visibilitychange'))
  await screen.findByRole('heading', { name: 'Sign-in service unavailable' })
  expect(screen.queryByTestId('work-area')).not.toBeInTheDocument()
})

it('keeps the authenticated target and only reads the session and preferences', async () => {
  const fetcher = mount('/unknown/contact?id=7#tasks', () => json(signedIn))
  await screen.findByRole('heading', { name: 'Page not found' })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/unknown/contact?id=7#tasks')
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
    [base + 'auth', 'GET'], [themeUrl, 'GET'],
  ])
})

it('recovers the initial target after an outage without showing either auth form', async () => {
  let available = false
  const fetcher = mount('/?tab=one#two', () => available ? json(signedIn) : json({}, 503))
  await screen.findByRole('heading', { name: 'Sign-in service unavailable' })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/?tab=one#two')
  expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
  available = true
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByTestId('work-area', {}, { timeout: 5000 })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/crm?tab=one#two')
  await waitFor(() => expect(fetcher.mock.calls.map(([url]) => url).sort())
    .toEqual([actionsUrl, base + 'auth', base + 'auth', notificationsUrl, profileUrl, profileUrl + '/avatar', recordsUrl, themeUrl, assignmentPreviewUrl, '/api/web/workspace']))
})

it('creates the challenge only on submit, sends CSRF, then returns to the complete internal URL', async () => {
  let authenticated = false
  const fetcher = mount('/unknown/a?view=mine#item', (url, init) => {
    if (url === base + 'auth') return json(authenticated ? signedIn : { state: 'login_required' })
    if (url === base + 'login/challenge') return json({ csrfToken:'pre' })
    if (url === base + 'login') {
      expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('pre')
      expect(JSON.parse(String(init?.body))).toEqual({login:'First.User',password:'Test-password-123!'})
      authenticated = true
      return json({csrfToken:'session'})
    }
    throw new Error('unexpected request')
  })
  await screen.findByRole('heading', {name:'Sign in'})
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/login$/)
  expect(fetcher).toHaveBeenCalledTimes(1)
  await userEvent.type(screen.getByLabelText('Login'), 'First.User')
  await userEvent.type(screen.getByLabelText('Password'), 'Test-password-123!')
  await userEvent.click(screen.getByRole('button', {name:'Sign in'}))
  await screen.findByRole('heading', {name:'Page not found'})
  expect(screen.getByLabelText('Location')).toHaveTextContent('/unknown/a?view=mine#item')
  expect(fetcher.mock.calls.map(([url, o]) => [url, o?.method ?? 'GET'])).toEqual([
    [base+'auth','GET'], [base+'login/challenge','POST'], [base+'login','POST'], [base+'auth','GET'], [themeUrl,'GET'],
  ])
})

const password = 'Test-password-123!'
const registration = { name: profile.name, email: profile.email, login: 'First.User', password }
function fillRegistration() {
  for (const [label, value] of [['Full Name', registration.name], ['Email', registration.email],
    ['Login', registration.login], ['Password', password]]) {
    const input = screen.queryByLabelText(label)
    if (input) fireEvent.change(input, { target: { value } })
  }
}

it.each(['login', 'email'] as const)('previews the invited %s without an auth probe and submits all four fields', async key => {
  const identity = registration[key]
  const fetcher = mount('/register#invitationKey=private%2Bkey', url => {
    if (url === base + 'auth') return json(signedIn)
    if (url === base + 'login/challenge') return json({ csrfToken: 'pre' })
    if (url === base + 'login') return json({ csrfToken: 'session' })
    if (url === base + 'invitations/preview') return json({ [key]: identity })
    return new Response(null, { status: 201 })
  })
  await screen.findByRole('heading', { name: 'Join by invitation' })
  await waitFor(() => expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/register$/))
  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([messagesUrl, base + 'invitations/preview'])
  const requests = () => fetcher.mock.calls.filter(([url]) => url !== messagesUrl)
  expect(requests()[0]).toMatchObject([base + 'invitations/preview', {
    method: 'POST', body: JSON.stringify({ invitationKey: 'private+key' }),
  }])
  const fixed = screen.getByText(identity).closest('dl')
  expect(fixed).toHaveAttribute('data-field-usage', 'admin')
  expect(fixed?.querySelector('input,button,[tabindex]')).toBeNull()
  expect(screen.queryByLabelText(key === 'login' ? 'Login' : 'Email')).toBeNull()
  fillRegistration()
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  await screen.findByTestId('work-area')
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/crm$/)
  expect(requests().map(([url]) => url).slice(1, 5))
    .toEqual(['register', 'login/challenge', 'login', 'auth'].map(name => base + name))
  expect(JSON.parse(String(requests()[3][1]?.body))).toEqual({ login: registration.login, password })
  expect(JSON.parse(String(requests()[1][1]?.body))).toEqual({ ...registration, invitationKey: 'private+key' })
})

it('retries only the failed invitation preview after removing the fragment', async () => {
  let failed = false
  const fetcher = mount('/register#invitationKey=key', url => {
    if (url === messagesUrl) return json({})
    if (!failed) { failed = true; throw new TypeError('offline') }
    return json({ email: registration.email })
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  expect(await screen.findByText(registration.email)).toBeVisible()
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/register$/)
  expect(fetcher.mock.calls.filter(([url]) => url === messagesUrl)).toHaveLength(1)
  expect(fetcher.mock.calls.filter(([url]) => url !== messagesUrl).map(([url, init]) => [url, init?.body]))
    .toEqual(Array(2).fill([base + 'invitations/preview', JSON.stringify({ invitationKey: 'key' })]))
})

it('does not open a registration form for an invalid invitation', async () => {
  const fetcher = mount('/register#invitationKey=expired', () => json({ error: 'invalid_invitation' }, 403))
  expect(await screen.findByRole('alert')).toHaveTextContent('This invitation is no longer valid.')
  expect(screen.queryByRole('form')).toBeNull()
  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([messagesUrl, base + 'invitations/preview'])
})

it.each([
  ['login', 'Login', 409, /in use/], ['email', 'Email', 409, /in use/],
  ['name', 'Full Name', 400, /name/], ['email', 'Email', 400, /domain/],
  ['password', 'Password', 400, /14.*1024/], ['login', 'Login', 400, /8.*254/],
] as const)('marks the rejected %s for a %s response with HTTP %s', async (field, label, status, message) => {
  mount('/register', url => url === base + 'auth' ? json({ state: 'setup_required' })
    : json({ error: status === 409 ? 'registration_conflict' : 'invalid_registration', field }, status))
  await screen.findByLabelText('Full Name')
  fillRegistration()
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  const input = screen.getByLabelText(label)
  await waitFor(() => expect(input).toBeInvalid())
  expect(input).toHaveFocus()
  expect(input).toHaveAccessibleDescription(message)
  expect(screen.getByLabelText('Password')).toHaveValue(password)
  fireEvent.change(input, { target: { value: field === 'email' ? 'new@example.com' : 'alternative.name' } })
  expect(input).toBeValid()
})

it.each(['https://outside.test','//outside.test/path','/\\outside.test','/login', '/\n/['])('rejects unsafe return targets: %s', async target => {
  mount('/login',()=>json(signedIn),{returnTo:target})
  await screen.findByTestId('work-area')
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/crm$/)
})

it('lets offline users explicitly retry reading auth', async () => {
  onlineManager.setOnline(false)
  try {
    mount('/', () => { throw new TypeError('network unavailable') })
    await screen.findByRole('heading', { name: 'Sign-in service unavailable' })
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  } finally {
    onlineManager.setOnline(true)
  }
})

it('retries only GET auth when the session check fails after a successful login', async () => {
  let loggedIn = false
  let offline = true
  const fetcher = mount('/?view=mine', (url) => {
    if (url === base + 'auth') {
      if (!loggedIn) return json({ state: 'login_required' })
      return offline ? json({}, 503) : json(signedIn)
    }
    if (url === base + 'login/challenge') return json({ csrfToken: 'pre' })
    if (url !== base + 'login') throw new Error('unexpected request')
    loggedIn = true
    return json({ csrfToken: 'rotated' })
  })
  await screen.findByRole('heading', { name: 'Sign in' })
  await userEvent.type(screen.getByLabelText('Login'), 'First.User')
  await userEvent.type(screen.getByLabelText('Password'), 'Test-password-123!')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByRole('heading', { name: 'Sign-in service unavailable' })
  expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
  offline = false
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByTestId('work-area', {}, { timeout: 5000 })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/crm?view=mine')
  expect(fetcher.mock.calls.filter(([url]) => url === base + 'login')).toHaveLength(1)
})

it('takes first setup through registration and sign-in back to the requested page', async () => {
  let state = 'setup_required'
  const fetcher = mount('/?tab=settings#profile', (url, init) => {
    if (url === base + 'auth') return json(state === 'authenticated' ? signedIn : { state })
    if (url === base + 'register') {
      expect(JSON.parse(String(init?.body))).toEqual(registration)
      state = 'login_required'
      return new Response(null, { status: 201 })
    }
    if (url === base + 'login/challenge') return json({ csrfToken: 'pre' })
    if (url !== base + 'login') throw new Error('unexpected request')
    state = 'authenticated'
    return json({ csrfToken: 'rotated' })
  })
  await screen.findByRole('heading', { name: 'Registration' })
  fillRegistration()
  await userEvent.click(screen.getByRole('checkbox', { name: 'Remember me' }))
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  await screen.findByTestId('work-area')
  expect(screen.getByLabelText('Location')).toHaveTextContent('/crm?tab=settings#profile')
  expect(fetcher.mock.calls.map(([url]) => url).slice(0, 5))
    .toEqual(['auth', 'register', 'login/challenge', 'login', 'auth'].map(name => base + name))
  expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body))).toEqual({ login: registration.login, password, rememberMe: true })
  expect(new Headers(fetcher.mock.calls[3][1]?.headers).get('X-CSRF-Token')).toBe('pre')
  for (const [, init] of fetcher.mock.calls) {
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
  }
})

it.each(['login/challenge', 'login'])('never repeats registration when automatic %s fails', async failed => {
  let registered = false
  const fetcher = mount('/crm/Order?mine=1#detail', url => {
    if (url === base + 'auth') return json({ state: registered ? 'login_required' : 'setup_required' })
    if (url === base + 'register') {
      registered = true
      return new Response(null, { status: 201 })
    }
    if (url === base + failed) return json({ error: 'iam_unavailable' }, 503)
    return json({ csrfToken: 'pre' })
  })
  await screen.findByLabelText('Full Name')
  fillRegistration()
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(screen.getByRole('alert')).toHaveTextContent(/account was created/i)
  expect(screen.getByLabelText('Password')).toHaveValue('')
  expect(fetcher.mock.calls.filter(([url]) => url === base + 'register')).toHaveLength(1)
  expect(fetcher.mock.calls.filter(([url]) => url === base + failed)).toHaveLength(1)
})

it('asks for a fresh challenge on a second sign-in attempt', async () => {
  let attempts = 0
  let challenge = 0
  mount('/login', (url, init) => {
    if (url === base + 'auth') return json(attempts === 2 ? signedIn : { state: 'login_required' })
    if (url === base + 'login/challenge') return json({ csrfToken: 'csrf-' + ++challenge })
    if (url !== base + 'login') throw new Error('unexpected request')
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('csrf-' + ++attempts)
    return attempts === 1 ? json({ error: 'unauthorized' }, 401) : json({ csrfToken: 'rotated' })
  })
  await screen.findByRole('heading', { name: 'Sign in' })
  await userEvent.type(screen.getByLabelText('Login'), 'First.User')
  await userEvent.type(screen.getByLabelText('Password'), 'Test-password-123!')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The login or password is incorrect.')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByTestId('work-area', {}, { timeout: 5000 })
  expect(challenge).toBe(2)
})

it('describes registration limits and flags both invalid entries before a request', async () => {
  const fetcher = mount('/register', () => json({ state: 'setup_required' }))
  const login = await screen.findByLabelText('Login')
  const password = screen.getByLabelText('Password')
  expect(screen.getByLabelText('Email')).toHaveAccessibleDescription(/public domain/)
  await userEvent.type(screen.getByLabelText('Full Name'), profile.name)
  await userEvent.type(screen.getByLabelText('Email'), profile.email)
  expect(login).toHaveAccessibleDescription(/8.*254/)
  expect(password).toHaveAccessibleDescription(/14.*1024/)
  await userEvent.type(login, 'admin')
  await userEvent.type(password, '😀'.repeat(13))
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(login).toBeInvalid()
  expect(password).toBeInvalid()
  expect(password).toHaveAccessibleDescription('Enter at least 14 characters.')
  expect(login).toHaveFocus()
})

it('rejects a reserved email domain on a legacy username invitation', async () => {
  const fetcher = mount('/register#invitationKey=key', () => json({ login: profile.login }))
  const email = await screen.findByLabelText('Email')
  fillRegistration()
  fireEvent.change(email, { target: { value: 'qa@example.test' } })
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([messagesUrl, base + 'invitations/preview'])
  expect(email).toBeInvalid()
  expect(email).toHaveAccessibleDescription(/domain/)
})

it.each(['login/challenge', 'login'])('explains throttling on %s without a countdown', async action => {
  mount('/login', url => {
    if (url === base + 'auth') return json({ state: 'login_required' })
    if (url === base + action) return json({ error: 'too_many_login_attempts' }, 429)
    return json({ csrfToken: 'pre' })
  })
  await userEvent.type(await screen.findByLabelText('Login'), 'First.User')
  await userEvent.type(screen.getByLabelText('Password'), 'Test-password-123!')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Too many sign-in attempts.')
})

it.each([
  [401, { error: 'unauthorized', remainingAttempts: 6 }, 'The login or password is incorrect.'],
  [429, { error: 'too_many_login_attempts', retryAfterSeconds: -1 }, 'Too many sign-in attempts.'],
  [429, { error: 'too_many_login_attempts', retryAfterSeconds: '60' }, 'Too many sign-in attempts.'],
] as const)('keeps the normal %s message for malformed login hints %j', async (status, body, expected) => {
  mount('/login', url => {
    if (url === base + 'auth') return json({ state: 'login_required' })
    if (url === base + 'login/challenge') return json({ csrfToken: 'pre' })
    return json(body, status)
  })
  await userEvent.type(await screen.findByLabelText('Login'), 'First.User')
  await userEvent.type(screen.getByLabelText('Password'), 'short')
  const button = screen.getByRole('button', { name: 'Sign in' })
  await userEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  expect(screen.queryByText(/attempts remaining/i)).toBeNull()
  expect(screen.queryByRole('timer')).toBeNull()
  expect(button).toBeEnabled()
})

it.each([
  ['untrusted_origin', 'Check the CRM address'],
  ['invalid_invitation', 'This invitation is no longer valid.'],
  ['unknown', 'Could not create the account.'],
  [null, 'Could not create the account.'],
])('only blames the invitation for a matching IAM error, received %s', async (code, message) => {
  mount('/register#invitationKey=key', url => url === base + 'invitations/preview' ? json({ email: profile.email }) : code ? json({ error: code }, 403) : new Response('Error', { status: 403 }))
  await screen.findByLabelText('Login')
  fillRegistration()
  await userEvent.click(screen.getByRole('button', { name: 'Register' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
})

it('localizes a limit in Russian without applying the new password rule at sign-in', async () => {
  mount('/login', url => url === base + 'auth'
    ? json({ state: 'login_required' })
    : json({ error: 'too_many_login_attempts' }, 429), undefined, 'ru-RU')
  await userEvent.type(await screen.findByLabelText('Логин'), 'First.User')
  await userEvent.type(screen.getByLabelText('Пароль'), 'short')
  await userEvent.click(screen.getByRole('button', { name: 'Войти' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Слишком много попыток входа.')
})

it('names every entry preference and shows the caption only on the current option', async () => {
  mount('/login', () => json({ state: 'login_required' }))
  await screen.findByLabelText('Login')
  const dark = screen.getByRole('radio', { name: 'Dark theme' })
  expect(dark).toHaveTextContent(/^$/)
  expect(screen.getByRole('radio', { name: 'English' })).toHaveTextContent('English')
  await userEvent.click(dark)
  expect(dark).toHaveTextContent('Dark theme')
  await userEvent.keyboard('{ArrowLeft}')
  expect(dark).toHaveTextContent(/^$/)
  expect(screen.getByRole('radio', { name: 'Light theme' })).toHaveTextContent('Light theme')
})

it('does not resubmit, roll back the selection or fail sign-in on a preferences conflict', async () => {
  let authenticated = false
  const fetcher = mount('/login', url => {
    if (url === base + 'auth') return json(authenticated ? signedIn : { state: 'login_required' })
    if (url === base + 'login/challenge') return json({ csrfToken: 'pre' })
    if (url === base + 'login') {
      authenticated = true
      return json({ csrfToken: 'session' })
    }
    if (url === themeUrl + '/preferences') return json({ error: 'theme_conflict' }, 409)
    throw new Error('unexpected request')
  })
  await screen.findByLabelText('Login')
  await userEvent.click(screen.getByRole('radio', { name: 'Dark theme' }))
  await userEvent.type(screen.getByLabelText('Login'), 'First.User')
  await userEvent.type(screen.getByLabelText('Password'), 'password')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByText(/Account preferences are unavailable/)
  expect(await screen.findByTestId('work-area')).toBeVisible()
  expect(screen.getByRole('main').closest('.scheme-dark')).not.toBeNull()
  const writes = fetcher.mock.calls.filter(([url]) => url === themeUrl + '/preferences')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
    themeRevision: 3, revision: 1, values: { 'future.key': 42, mode: 'dark' },
  })
})

it('keeps the active profile on rejected logout and leaves only after Go confirms revocation', async () => {
  let signOuts = 0
  const fetcher = mount('/', (url, init) => {
    if (url === base + 'auth') return json(signOuts === 2 ? { state: 'login_required' } : signedIn)
    if (url !== base + 'logout') throw new Error('unexpected request')
    signOuts++
    return new Response(null, { status: signOuts === 1 ? 503 : 204 })
  })
  const account = await screen.findByRole('button', { name: 'User menu' })
  await userEvent.click(account)
  const menu = within(await screen.findByRole('dialog', { name: 'User menu' }))
  await menu.findByText(profile.name)
  const button = menu.getByRole('button', { name: 'Sign out' })
  await userEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not sign out.')
  expect(menu.getByText(profile.name)).toBeVisible()
  expect(account).toHaveTextContent(profile.name)
  expect(button).toBeEnabled()
  await userEvent.click(button)
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(screen.queryByText(profile.name)).not.toBeInTheDocument()
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/login$/)
  const requests = fetcher.mock.calls.filter(([url]) => url === base + 'logout')
  expect(requests).toHaveLength(2)
  for (const [, init] of requests) {
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe(signedIn.csrfToken)
  }
  expect(fetcher.mock.calls.filter(([url]) => url === base + 'auth')).toHaveLength(2)
})

it('redeems a password link once, with a new password only, and returns to a separate sign-in', async () => {
  const fetcher = mount('/reset-password#resetKey=one%2Buse', url =>
    url === base + 'auth' ? json({ state: 'login_required' }) : new Response(null, { status: 204 }))
  const password = await screen.findByLabelText('New password')
  await waitFor(() => expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/reset-password$/))
  expect(screen.queryByLabelText('Login')).not.toBeInTheDocument()
  expect(password).toHaveAttribute('autocomplete', 'new-password')
  const submit = screen.getByRole('button', { name: 'Save password' })
  await userEvent.type(password, '😀'.repeat(13))
  await userEvent.click(submit)
  expect(password).toBeInvalid()
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([messagesUrl])
  await userEvent.clear(password)
  await userEvent.type(password, 'New-password-123!')
  await userEvent.click(submit)
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(screen.getByLabelText('Password')).toHaveValue('')
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([messagesUrl, base + 'password/reset', base + 'auth'])
  const request = fetcher.mock.calls[1][1]
  expect(request?.method).toBe('POST')
  expect(JSON.parse(String(request?.body))).toEqual({ resetKey: 'one+use', newPassword: 'New-password-123!' })
})

it.each(['/reset-password', '/reset-password#resetKey=', '/reset-password?resetKey=wrong'])(
  'does not try to redeem a missing fragment on %s', async path => {
    const fetcher = mount(path, () => json({ state: 'login_required' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Request a new link')
    expect(screen.queryByLabelText('New password')).not.toBeInTheDocument()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([messagesUrl])
  },
)

it('explains an expired password link without starting a session', async () => {
  const fetcher = mount('/reset-password#resetKey=stale', () => json({ error: 'unauthorized' }, 401))
  await userEvent.type(await screen.findByLabelText('New password'), 'New-password-123!')
  await userEvent.click(screen.getByRole('button', { name: 'Save password' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Request a new link')
  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([messagesUrl, base + 'password/reset'])
})

it('keeps the original destination when leaving the password form for sign-in', async () => {
  const destination = '/crm/preferences?mode=all#appearance'
  mount('/reset-password#resetKey=one-use', () => json(signedIn), { returnTo: destination })
  await userEvent.click(await screen.findByRole('link', { name: 'Back to sign-in' }))
  await waitFor(() => expect(screen.getByLabelText('Location')).toHaveTextContent(destination))
})

it.each([
  ['/login', 'login_required', 'auth.loginTitle'],
  ['/register', 'setup_required', 'auth.setupTitle'],
  ['/reset-password#resetKey=secret', undefined, 'auth.resetTitle'],
] as const)('applies public messages on %s without repeating requests', async (path, state, key) => {
  const fetcher = mount(path, () => json({ state, messageOverrides: { en: { [key]: 'Public heading' } } }))
  await screen.findByRole('heading', { name: 'Public heading' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  if (!state) expect(fetcher.mock.calls[0]).toMatchObject([base + 'entry-messages', {
    credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
  }])
})

it('replaces signed-in translations with the public catalog after logout', async () => {
  let active = true
  mount('/', url => {
    if (url === base + 'logout') {
      active = false
      return new Response(null, { status: 204 })
    }
    return json(active ? signedIn : { state: 'login_required', messageOverrides: { en: { 'auth.loginTitle': 'Welcome back' } } })
  }, undefined, 'en', { en: { 'app.name': 'Workspace branding', 'auth.login': 'Private label' } })
  await userEvent.click(await screen.findByRole('button', { name: 'User menu' }))
  expect(document.title).toBe('Workspace branding')
  await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
  await screen.findByRole('heading', { name: 'Welcome back' })
  expect(screen.getByLabelText('Login')).toBeVisible()
  expect(document.title).toBe('MP CRM')
})
