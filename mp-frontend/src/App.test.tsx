import { I18nProvider } from '@lingui/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from './App'
import { createI18n } from './i18n'

const base = '/api/web/iam/'
const signedIn = { state: 'authenticated', subjectId: 'user-id', csrfToken: 'session' }
function json(value: unknown, status = 200) { return Response.json(value, { status }) }
function Path() {
  const { pathname, search, hash } = useLocation()
  return <output aria-label="Location">{pathname + search + hash}</output>
}
function mount(path: string, handler: (url: string, init?: RequestInit) => Response, state?: unknown) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => handler(url, init))
  vi.stubGlobal('fetch', fetcher)
  const client = new QueryClient()
  const { pathname, search, hash } = new URL(path, 'http://localhost')
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[{ pathname, search, hash, state }]}>
      <App /><Path />
    </MemoryRouter></QueryClientProvider></I18nProvider>)
  return fetcher
}
afterEach(() => vi.unstubAllGlobals())

it('keeps the authenticated target and performs only a read', async () => {
  const fetcher = mount('/crm/contact?id=7#tasks', () => json(signedIn))
  await screen.findByRole('heading', { name: 'Page not found' })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/crm/contact?id=7#tasks')
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0][0]).toBe(base + 'auth')
  expect(fetcher.mock.calls[0][1]?.method ?? 'GET').toBe('GET')
})

it('recovers the initial target after an outage without showing either auth form', async () => {
  let available = false
  const fetcher = mount('/?tab=one#two', () => available ? json(signedIn) : json({}, 503))
  await screen.findByRole('heading', { name: 'Sign-in service unavailable' })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/?tab=one#two')
  expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
  available = true
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('heading', { name: 'MP CRM' })
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('creates the challenge only on submit, sends CSRF, then returns to the complete internal URL', async () => {
  let authenticated = false
  const fetcher = mount('/crm/a?view=mine#item', (url, init) => {
    if (url === base + 'auth') return json(authenticated ? signedIn : { state: 'login_required' })
    if (url === base + 'login/challenge') return json({ csrfToken:'pre' })
    if (url === base + 'login') {
      expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('pre')
      expect(JSON.parse(String(init?.body))).toEqual({login:'user',password:'private'})
      authenticated = true
      return json({csrfToken:'session'})
    }
    throw new Error('unexpected request')
  })
  await screen.findByRole('heading', {name:'Sign in'})
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/login$/)
  expect(fetcher).toHaveBeenCalledTimes(1)
  await userEvent.type(screen.getByLabelText('Login'), 'user')
  await userEvent.type(screen.getByLabelText('Password'), 'private')
  await userEvent.click(screen.getByRole('button', {name:'Sign in'}))
  await screen.findByRole('heading', {name:'Page not found'})
  expect(screen.getByLabelText('Location')).toHaveTextContent('/crm/a?view=mine#item')
  expect(fetcher.mock.calls.map(([url, o]) => [url, o?.method ?? 'GET'])).toEqual([
    [base+'auth','GET'], [base+'login/challenge','POST'], [base+'login','POST'], [base+'auth','GET'],
  ])
})

it('accepts a direct invitation without fetching auth and removes the secret from the address', async () => {
  const fetcher = mount('/register#invitationKey=private%2Bkey', (url, init) => {
    if (url===base+'auth') return json({state:'login_required'})
    expect(url).toBe(base+'register')
    expect(JSON.parse(String(init?.body))).toEqual({login:'new',password:'pw',invitationKey:'private+key'})
    return new Response(null,{status:201})
  })
  await screen.findByRole('heading', {name:'Create account'})
  await waitFor(()=>expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/register$/))
  expect(fetcher).not.toHaveBeenCalled()
  await userEvent.type(screen.getByLabelText('Login'), 'new')
  await userEvent.type(screen.getByLabelText('Password'), 'pw')
  await userEvent.click(screen.getByRole('button',{name:'Create account'}))
  await screen.findByRole('heading',{name:'Sign in'})
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/login$/)
})

it.each(['https://outside.test','//outside.test/path','/\\outside.test','/login', '/\n/['])('rejects unsafe return targets: %s', async target => {
  mount('/login',()=>json(signedIn),{returnTo:target})
  await screen.findByRole('heading',{name:'MP CRM'})
  expect(screen.getByLabelText('Location')).toHaveTextContent(/^\/$/)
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
  await userEvent.type(screen.getByLabelText('Login'), 'user')
  await userEvent.type(screen.getByLabelText('Password'), 'pw')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByRole('heading', { name: 'Sign-in service unavailable' })
  expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
  offline = false
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('heading', { name: 'MP CRM' })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/?view=mine')
  expect(fetcher.mock.calls.filter(([url]) => url === base + 'login')).toHaveLength(1)
})

it('takes first setup through registration and sign-in back to the requested page', async () => {
  let state = 'setup_required'
  const fetcher = mount('/?tab=settings#profile', (url, init) => {
    if (url === base + 'auth') return json(state === 'authenticated' ? signedIn : { state })
    if (url === base + 'register') {
      expect(JSON.parse(String(init?.body))).toEqual({ login: 'owner', password: 'pw' })
      state = 'login_required'
      return new Response(null, { status: 201 })
    }
    if (url === base + 'login/challenge') return json({ csrfToken: 'pre' })
    if (url !== base + 'login') throw new Error('unexpected request')
    state = 'authenticated'
    return json({ csrfToken: 'rotated' })
  })
  for (const action of ['Create account', 'Sign in']) {
    await screen.findByRole('heading', { name: action })
    await userEvent.type(screen.getByLabelText('Login'), 'owner')
    await userEvent.type(screen.getByLabelText('Password'), 'pw')
    await userEvent.click(screen.getByRole('button', { name: action }))
  }
  await screen.findByRole('heading', { name: 'MP CRM' })
  expect(screen.getByLabelText('Location')).toHaveTextContent('/?tab=settings#profile')
  for (const [, init] of fetcher.mock.calls) {
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
  }
})

it('asks for a fresh challenge on a second sign-in attempt', async () => {
  let attempts = 0
  let challenge = 0
  mount('/login', (url, init) => {
    if (url === base + 'auth') return json(attempts === 2 ? signedIn : { state: 'login_required' })
    if (url === base + 'login/challenge') return json({ csrfToken: 'csrf-' + ++challenge })
    if (url !== base + 'login') throw new Error('unexpected request')
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('csrf-' + ++attempts)
    return attempts === 1 ? json({}, 401) : json({ csrfToken: 'rotated' })
  })
  await screen.findByRole('heading', { name: 'Sign in' })
  await userEvent.type(screen.getByLabelText('Login'), 'user')
  await userEvent.type(screen.getByLabelText('Password'), 'pw')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The login or password is incorrect.')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByRole('heading', { name: 'MP CRM' })
  expect(challenge).toBe(2)
})
