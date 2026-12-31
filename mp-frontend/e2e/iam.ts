import { expect, test as base, type Page, type Request, type Route } from '@playwright/test'

type AuthState = 'authenticated' | 'login_required' | 'setup_required' | 'unavailable'
interface BrowserIAM {
  attach: (tab: Page) => Promise<void>
  state: AuthState
  subjectId: string
  profile: { login: string; email?: string; name: string }
  requests: Request[]
  preferences: Record<string, unknown>
  canManageTheme?: boolean
  invitation?: { login: string } | { email: string }
}

export const credentials = { login: 'qa@example.com', password: 'Test-password-123!' }
export const registration = { name: 'Alex Doe', email: credentials.login, login: 'alex.doe', password: credentials.password }

// Mock only the HTTP boundary. The React router, history, forms and cookie jar
// still run in Chromium. An unrecognized API call must fail the test.
export const test = base.extend<{ iam: BrowserIAM }>({
  iam: [async ({ page }, use) => {
    const iam: BrowserIAM = {
      attach: async tab => { await tab.route('**/api/**', handleRequest) },
      state: 'login_required', subjectId: 'fixture-user', requests: [], preferences: {},
      profile: { login: registration.login, email: registration.email, name: registration.name },
    }
    const unexpected: string[] = []
    const challenge = 'fixture-challenge'
    const csrfToken = 'fixture-session-csrf'
    let revision = 1
    const workspace = {
      workspace: { formatVersion: 1, revision: 0, values: {} },
      personal: { revision: 0, values: {} }, canManage: false,
    }
    const theme = () => ({
      theme: { formatVersion: 1, revision: 2, values: {} },
      personal: { revision, values: iam.preferences }, canManage: iam.canManageTheme ?? false,
    })
    async function handleRequest(route: Route) {
      const req = route.request()
      const key = req.method() + ' ' + new URL(req.url()).pathname
      iam.requests.push(req)
      switch (key) {
        case 'GET /api/web/iam/entry-messages':
          expect(await req.headerValue('referer')).toBeNull()
          expect(await req.headerValue('cookie')).toBeNull()
          await route.fulfill({ json: { messageOverrides: { en: { 'auth.resetTitle': 'Choose a new password' } } } })
          break
        case 'GET /api/web/profile/avatar':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: { value: null } })
          break
        case 'GET /api/web/profile':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: {
            subjectId: iam.subjectId, ...iam.profile, version: 1,
          } })
          break
        case 'GET /api/web/notifications':
          expect(iam.state).toBe('authenticated')
          expect(new URL(req.url()).search).toBe('?limit=20')
          await route.fulfill({ json: { items: [], unread: 0 } })
          break
        case 'GET /api/web/workflow-inbox':
          expect(iam.state).toBe('authenticated')
          expect(new URL(req.url()).search).toMatch(/^\?limit=(1|50)$/)
          await route.fulfill({ json: { items: [] } })
          break
        case 'GET /api/web/actions':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: { items: [] } })
          break
        case 'GET /api/web/records/Task/views':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: { items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false } })
          break
        case 'GET /api/web/records':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: { revision: 'fixture', items: [] } })
          break
        case 'GET /api/web/workspace':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: workspace })
          break
        case 'PUT /api/web/workspace/preferences': {
          expect(iam.state).toBe('authenticated')
          expect(req.headers()['x-csrf-token']).toBe(csrfToken)
          const edit = req.postDataJSON()
          expect(edit).toMatchObject({ workspaceRevision: workspace.workspace.revision, revision: workspace.personal.revision })
          workspace.personal = { revision: workspace.personal.revision + 1, values: edit.values }
          await route.fulfill({ json: workspace })
          break
        }
        case 'GET /api/web/theme':
          expect(iam.state).toBe('authenticated')
          await route.fulfill({ json: theme() })
          break
        case 'PUT /api/web/theme/preferences': {
          expect(iam.state).toBe('authenticated')
          expect(req.headers()['x-csrf-token']).toBe(csrfToken)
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
              ? { state: iam.state, subjectId: iam.subjectId, csrfToken } : { state: iam.state }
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
          await route.fulfill({ json: { csrfToken } })
          break
        case 'POST /api/web/iam/logout':
          expect(iam.state).toBe('authenticated')
          expect(req.headers()['x-csrf-token']).toBe(csrfToken)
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
          if (/^GET \/api\/web\/records\/[A-Za-z][A-Za-z0-9_]*\/[a-f0-9-]{36}\/comments$/.test(key)) {
            expect(iam.state).toBe('authenticated')
            await route.fulfill({ json: { canComment: true, canAttach: true, items: [] } })
            break
          }
          if (/^GET \/api\/web\/records\/[A-Za-z][A-Za-z0-9_]*\/[a-f0-9-]{36}\/history$/.test(key) && !new URL(req.url()).search) {
            expect(iam.state).toBe('authenticated')
            await route.fulfill({ json: { items: [] } })
            break
          }
          if (/^POST \/api\/web\/records\/[A-Za-z][A-Za-z0-9_]*\/[a-f0-9-]{36}\/attachment-tree$/.test(key)) {
            expect(iam.state).toBe('authenticated')
            expect(req.headers()['x-csrf-token']).toBe(csrfToken)
            expect(req.postDataJSON()).toEqual({ offset: 0, includeTotal: true })
            await route.fulfill({ json: { maxDepth: 3, items: [], total: 0 } })
            break
          }
          if (key === 'POST /api/web/tasks/query' && ['card', 'subtree'].includes(req.postDataJSON().scope)) {
            expect(iam.state).toBe('authenticated')
            expect(req.headers()['x-csrf-token']).toBe(csrfToken)
            expect(req.postDataJSON()).toMatchObject({ offset: 0, includeTotal: true })
            await route.fulfill({ json: { items: [], total: 0 } })
            break
          }
          unexpected.push(key)
          await route.fulfill({ status: 404, json: { error: 'unexpected_request' } })
      }
    }
    await iam.attach(page)
    await use(iam)
    expect(unexpected, 'unexpected API requests').toEqual([])
  }, { auto: true }],
})

export { expect }
