import { expect, test as base, type Request } from '@playwright/test'

type AuthState = 'authenticated' | 'login_required' | 'setup_required' | 'unavailable'
interface BrowserIAM {
  state: AuthState
  requests: Request[]
  preferences: Record<string, unknown>
  invitation?: { login: string } | { email: string }
}

export const credentials = { login: 'qa@example.com', password: 'Test-password-123!' }
export const registration = { name: 'Alex Doe', email: credentials.login, login: 'alex.doe', password: credentials.password }

// Mock only the HTTP boundary. The React router, history, forms and cookie jar
// still run in Chromium. An unrecognized API call must fail the test.
export const test = base.extend<{ iam: BrowserIAM }>({
  iam: [async ({ page }, use) => {
    const iam: BrowserIAM = { state: 'login_required', requests: [], preferences: {} }
    const unexpected: string[] = []
    const challenge = 'fixture-challenge'
    const session = { subjectId: 'fixture-user', csrfToken: 'fixture-session-csrf' }
    let revision = 1
    const theme = () => ({
      theme: { formatVersion: 1, revision: 2, values: {} },
      personal: { revision, values: iam.preferences }, canManage: false,
    })
    await page.route('**/api/**', async route => {
      const req = route.request()
      const key = req.method() + ' ' + new URL(req.url()).pathname
      iam.requests.push(req)
      switch (key) {
        case 'GET /api/web/profile':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: {
            subjectId: session.subjectId, login: registration.login, email: registration.email, name: registration.name, version: 1,
          } })
          break
        case 'GET /api/web/theme':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: theme() })
          break
        case 'PUT /api/web/theme/preferences': {
          expect(iam.state).toBe('authenticated')
          expect(req.headers()['x-csrf-token']).toBe(session.csrfToken)
          const edit = req.postDataJSON()
          expect(edit).toMatchObject({ themeRevision: 2, revision })
          iam.preferences = edit.values
          revision++
          await route.fulfill({ json: theme() })
          break
        }
        case 'GET /api/web/iam/auth':
          if (iam.state === 'unavailable') {
            await route.fulfill({ status: 503, json: { error: 'iam_unavailable' } })
          } else {
            const json = iam.state === 'authenticated'
              ? { state: iam.state, ...session } : { state: iam.state }
            await route.fulfill({ json })
          }
          break
        case 'POST /api/web/iam/login/challenge':
          await route.fulfill({
            json: { csrfToken: challenge },
            headers: { 'Set-Cookie': 'challenge=fixture; Path=/; HttpOnly; SameSite=Lax' },
          })
          break
        case 'POST /api/web/iam/login':
          if (req.headers()['x-csrf-token'] !== challenge ||
              !(await req.headerValue('cookie'))?.includes('challenge=fixture')) {
            await route.fulfill({ status: 403, json: { error: 'invalid_csrf' } })
            break
          }
          iam.state = 'authenticated'
          await route.fulfill({ json: { csrfToken: session.csrfToken } })
          break
        case 'POST /api/web/iam/logout':
          expect(iam.state).toBe('authenticated')
          expect(req.headers()['x-csrf-token']).toBe(session.csrfToken)
          iam.state = 'login_required'
          await route.fulfill({ status: 204 })
          break
        case 'POST /api/web/iam/password/reset':
          iam.state = 'login_required'
          await route.fulfill({ status: 204 })
          break
        case 'POST /api/web/iam/invitations/preview':
          await route.fulfill({ json: iam.invitation ?? { email: registration.email } })
          break
        case 'POST /api/web/iam/register':
          iam.state = 'login_required'
          await route.fulfill({ status: 201, body: '' })
          break
        default:
          unexpected.push(key)
          await route.fulfill({ status: 404, json: { error: 'unexpected_request' } })
      }
    })
    await use(iam)
    expect(unexpected, 'unexpected API requests').toEqual([])
  }, { auto: true }],
})

export { expect }
