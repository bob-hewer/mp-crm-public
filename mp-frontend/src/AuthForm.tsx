import { useState, type FormEvent, type ReactElement } from 'react'
import { useLingui } from '@lingui/react'
import { IAMError } from './iam'
import { registrationProblems } from './iam-registration'

type Props = {
  mode: 'login' | 'setup' | 'invitation'
  submit(login: string, password: string): Promise<void>
  retry?: ReactElement | null
}

function failureMessage(mode: Props['mode'], error: unknown) {
  if (!(error instanceof IAMError) || error.status >= 500) return 'auth.unavailable'
  if (error.status === 403 && error.code === 'untrusted_origin') return 'auth.untrustedOrigin'
  if (mode === 'login') {
    if (error.status === 401 && error.code === 'unauthorized') return 'auth.invalidCredentials'
    if (error.status === 429 && error.code === 'too_many_login_attempts') return 'auth.tooManyAttempts'
    if (error.status === 403 && error.code === 'invalid_csrf') return 'auth.expiredAttempt'
    return 'auth.signInFailed'
  }
  if (error.status === 403 && error.code === 'invitation_required') return 'auth.invitationRequired'
  if (error.status === 403 && error.code === 'invalid_invitation') return 'auth.invalidInvitation'
  return 'auth.registrationFailed'
}

export function AuthForm({ mode, submit, retry }: Props) {
  const { i18n } = useLingui()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [problems, setProblems] = useState<Partial<ReturnType<typeof registrationProblems>>>({})
  const login = mode === 'login'
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || retry) return
    const form = event.currentTarget
    const values = new FormData(form)
    const name = String(values.get('login'))
    const password = String(values.get('password'))
    setError('')
    if (!login) {
      const issues = registrationProblems(name, password)
      setProblems(issues)
      if (issues.login || issues.password) {
        form.querySelector<HTMLInputElement>(issues.login ? '[name="login"]' : '[name="password"]')?.focus()
        return
      }
    }
    setBusy(true)
    try {
      await submit(name, password)
    } catch (e) {
      setError(failureMessage(mode, e))
    } finally {
      setBusy(false)
    }
  }

  return <main className="auth-page"><section className="auth-panel" aria-labelledby="form-title">
    <p className="brand">{i18n._('app.name')}</p>
    <h1 id="form-title">{i18n._(login ? 'auth.signIn' : 'auth.create')}</h1>
    <p>{i18n._(login ? 'auth.loginHint' : mode === 'setup' ? 'auth.setupHint' : 'auth.invitationHint')}</p>
    <form method="post" onSubmit={onSubmit} aria-busy={busy}>
      <div>
        <label>{i18n._('auth.login')}<input name="login" autoComplete="username" required
          aria-describedby={login ? undefined : 'login-rules'} aria-invalid={!!problems.login}
          onChange={() => problems.login && setProblems({ ...problems, login: undefined })} /></label>
        {!login && <p id="login-rules" role={problems.login ? 'alert' : undefined}>
          {i18n._(problems.login ?? 'auth.loginRules')}
        </p>}
      </div>
      <div>
        <label>{i18n._('auth.password')}<input name="password" type="password"
          autoComplete={login ? 'current-password' : 'new-password'} required
          aria-describedby={login ? undefined : 'password-rules'} aria-invalid={!!problems.password}
          onChange={() => problems.password && setProblems({ ...problems, password: undefined })} /></label>
        {!login && <p id="password-rules" role={problems.password ? 'alert' : undefined}>
          {i18n._(problems.password ?? 'auth.passwordRules')}
        </p>}
      </div>
      {retry ? <><p role="alert">{i18n._('auth.unavailable')}</p>{retry}</> : error && <p role="alert">{i18n._(error)}</p>}
      <button type="submit" disabled={busy || !!retry}>{i18n._(login ? 'auth.signIn' : 'auth.create')}</button>
    </form>
  </section></main>
}
