import { useState, type FormEvent } from 'react'
import { useLingui } from '@lingui/react'
import { IAMError } from './iam'

type Props = {
  mode: 'login' | 'setup' | 'invitation'
  submit(login: string, password: string): Promise<void>
}

export function AuthForm({ mode, submit }: Props) {
  const { i18n } = useLingui()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const login = mode === 'login'
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const values = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      await submit(String(values.get('login')), String(values.get('password')))
    } catch (e) {
      if (!(e instanceof IAMError) || e.status >= 500) setError('auth.unavailable')
      else if (login && e.status === 401) setError('auth.invalidCredentials')
      else if (mode === 'invitation' && e.status === 403) setError('auth.invalidInvitation')
      // TODO Handle login HTTP 429 with a localized attempt-limit message. The API does not send Retry-After.
      else setError(login ? 'auth.signInFailed' : 'auth.registrationFailed')
    } finally {
      setBusy(false)
    }
  }

  return <main className="auth-page"><section className="auth-panel" aria-labelledby="form-title">
    <p className="brand">{i18n._('app.name')}</p>
    <h1 id="form-title">{i18n._(login ? 'auth.signIn' : 'auth.create')}</h1>
    <p>{i18n._(login ? 'auth.loginHint' : mode === 'setup' ? 'auth.setupHint' : 'auth.invitationHint')}</p>
    <form method="post" onSubmit={onSubmit} aria-busy={busy}>
      <label>{i18n._('auth.login')}<input name="login" autoComplete="username" required /></label>
      <label>{i18n._('auth.password')}<input name="password" type="password"
        autoComplete={login ? 'current-password' : 'new-password'} required /></label>
      {error && <p role="alert">{i18n._(error)}</p>}
      <button type="submit" disabled={busy}>{i18n._(login ? 'auth.signIn' : 'auth.create')}</button>
    </form>
  </section></main>
}
