import { z } from 'zod'
import type { RegistrationProfile } from './iam-registration'

const csrf = z.object({ csrfToken: z.string().min(1) })
const entryMessages = z.object({
  messageOverrides: z.record(z.string(), z.record(z.string(), z.string())).optional().catch(undefined),
})
const auth = z.discriminatedUnion('state', [
  csrf.extend({ state: z.literal('authenticated'), subjectId: z.string().min(1) }),
  entryMessages.extend({ state: z.literal('login_required') }),
  entryMessages.extend({ state: z.literal('setup_required') }),
])

const profile = z.object({
  subjectId: z.string().min(1), login: z.string().min(1), name: z.string(), email: z.string().optional(),
  version: z.int().positive(),
})
const invitation = z.union([
  z.strictObject({ email: z.string().min(1) }),
  z.strictObject({ login: z.string().min(1) }),
])

export type BrowserSession = Extract<z.infer<typeof auth>, { state: 'authenticated' }>
export type Invitation = z.infer<typeof invitation>

// An absent or malformed hint must not hide a recognized IAM error.
const loginLimits = z.object({
  remainingAttempts: z.int().min(1).max(5).optional().catch(undefined),
  retryAfterSeconds: z.int().positive().optional().catch(undefined),
  requiresManualReset: z.literal(true).optional().catch(undefined),
})
const problem = loginLimits.extend({
  field: z.enum(['name', 'email', 'login', 'password']).optional().catch(undefined),
  error: z.enum([
    'unauthorized', 'invalid_csrf', 'untrusted_origin', 'too_many_login_attempts',
    'invalid_password', 'invalid_reset_request',
    'invalid_registration', 'registration_conflict', 'invitation_required', 'invalid_invitation', 'iam_unavailable',
  ]),
})

export class IAMError extends Error {
  readonly unlockAt?: number

  constructor(
    readonly status: number, readonly code?: z.infer<typeof problem>['error'],
    readonly limits: z.infer<typeof loginLimits> = {},
    readonly field?: z.infer<typeof problem>['field'],
  ) {
    super('IAM request failed')
    if (status === 429 && code === 'too_many_login_attempts' && limits.retryAfterSeconds && !limits.requiresManualReset) {
      this.unlockAt = Date.now() + limits.retryAfterSeconds * 1000
    }
  }
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch('/api/web/' + path, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...init,
  })
  if (!response.ok) {
    // An upstream proxy may send HTML or an empty response instead of an IAM problem.
    const parsed = problem.safeParse(await response.json().catch(() => null))
    if (!parsed.success) throw new IAMError(response.status)
    const { error, field, ...hints } = parsed.data
    throw new IAMError(response.status, error, hints, field)
  }
  return response
}

export async function readEntryMessages() {
  const response = await request('iam/entry-messages', { credentials: 'omit', referrerPolicy: 'no-referrer' })
  return entryMessages.parse(await response.json())
}

export async function readAuth() {
  const response = await request('iam/auth')
  return auth.parse(await response.json())
}

export async function readProfile(signal: AbortSignal) {
  const response = await request('profile', { signal })
  return profile.parse(await response.json())
}

export async function renameProfile(csrfToken: string, subjectId: string, version: number, name: string) {
  const response = await request('profile', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ version, name }),
  })
  return profile.extend({ subjectId: z.literal(subjectId) }).parse(await response.json())
}

export async function revokeSessions(csrfToken: string, change?: { currentPassword: string; newPassword: string }) {
  const response = await request(change ? 'iam/password/change' : 'iam/sessions/revoke', {
    method: 'POST', headers: { 'X-CSRF-Token': csrfToken, ...(change && { 'Content-Type': 'application/json' }) },
    body: change && JSON.stringify(change),
  })
  if (response.status !== 204) throw new IAMError(response.status)
}

export async function signOut(csrfToken: string) {
  const response = await request('iam/logout', {
    method: 'POST', headers: { 'X-CSRF-Token': csrfToken },
  })
  if (response.status !== 204) throw new IAMError(response.status)
}

export async function signIn(login: string, password: string, rememberMe = false) {
  // Challenges are single-use. Each explicit attempt asks for a fresh one.
  const challenge = await request('iam/login/challenge', { method: 'POST' })
  const { csrfToken } = csrf.parse(await challenge.json())
  await request('iam/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ login, password, rememberMe: rememberMe || undefined }),
  })
}

export async function previewInvitation(invitationKey: string) {
  const response = await request('iam/invitations/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invitationKey }),
  })
  return invitation.parse(await response.json())
}

export async function register(login: string, password: string, { name, email }: RegistrationProfile, invitationKey?: string) {
  await request('iam/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login, password, name, email, invitationKey }),
  })
}

export async function resetPassword(resetKey: string, newPassword: string) {
  const response = await request('iam/password/reset', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resetKey, newPassword }),
  })
  if (response.status !== 204) throw new IAMError(response.status)
}
