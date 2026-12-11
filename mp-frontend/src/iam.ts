import { z } from 'zod'

const csrf = z.object({ csrfToken: z.string().min(1) })
const auth = z.discriminatedUnion('state', [
  csrf.extend({ state: z.literal('authenticated'), subjectId: z.string().min(1) }),
  z.object({ state: z.literal('login_required') }),
  z.object({ state: z.literal('setup_required') }),
])

export class IAMError extends Error {
  constructor(readonly status: number) { super('IAM request failed') }
}

async function request(action: string, init?: RequestInit) {
  const response = await fetch('/api/web/iam/' + action, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...init,
  })
  if (!response.ok) throw new IAMError(response.status)
  return response
}

export async function readAuth() {
  const response = await request('auth')
  return auth.parse(await response.json())
}

export async function signIn(login: string, password: string) {
  // Challenges are single-use. Each explicit attempt asks for a fresh one.
  const challenge = await request('login/challenge', { method: 'POST' })
  const { csrfToken } = csrf.parse(await challenge.json())
  await request('login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ login, password }),
  })
}

export async function register(login: string, password: string, invitationKey?: string) {
  await request('register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login, password, invitationKey }),
  })
}
