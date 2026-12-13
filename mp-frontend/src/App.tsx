import { useEffect, useState } from 'react'
import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { AuthForm } from './AuthForm'
import { Home } from './Home'
import { IAMError, readAuth, register, signIn } from './iam'

const authKey = ['web', 'iam', 'auth'] as const
function returnPath(target: unknown) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return '/'
  try {
    const url = new URL(target, window.location.origin)
    if (url.origin !== window.location.origin || url.pathname.startsWith('//') || /^\/(login|register)\/?$/i.test(url.pathname)) return '/'
    return url.pathname + url.search + url.hash
  } catch {
    return '/'
  }
}

export function App() {
  const { i18n } = useLingui()
  const location = useLocation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const atLogin = location.pathname === '/login'
  const atRegister = location.pathname === '/register'
  const target = returnPath(atLogin || atRegister ? location.state?.returnTo : location.pathname + location.search + location.hash)

  // Strip the invitation from history. Only this mounted registration flow holds it.
  const linkKey = atRegister ? new URLSearchParams(location.hash.slice(1)).get('invitationKey') : null
  const [heldKey, setHeldKey] = useState<string | null>(null)
  const invitation = atRegister ? linkKey ?? heldKey : null
  useEffect(() => {
    if (linkKey !== null) {
      setHeldKey(linkKey)
      void navigate('/register', { replace: true })
    } else if (!atRegister) {
      setHeldKey(null)
    }
  }, [atRegister, linkKey, navigate])

  const auth = useQuery({
    queryKey: authKey,
    queryFn: readAuth,
    retry: false,
    networkMode: 'always',
    enabled: invitation === null,
  })
  const [loginCheckFailed, setLoginCheckFailed] = useState(false)
  useEffect(() => {
    if (auth.isSuccess) setLoginCheckFailed(false)
  }, [auth.isSuccess])

  async function createAccount(login: string, password: string) {
    await register(login, password, invitation ?? undefined)
    // Registration creates an account without issuing a session. Re-read the
    // authoritative state before displaying the next form.
    void client.resetQueries({ queryKey: authKey })
    void navigate('/login', { replace: true, state: { returnTo: target } })
  }

  if (invitation !== null) return <AuthForm key="invite" mode="invitation" submit={createAccount} />
  // Only keep an existing public form mounted. A failed check must never show
  // protected content or offer to resubmit an already accepted password.
  const publicForm = (atLogin && auth.data?.state === 'login_required') ||
    (atRegister && auth.data?.state === 'setup_required')
  const retry = auth.isError ? <button type="button" disabled={auth.isFetching}
    onClick={() => void auth.refetch()}>{i18n._('auth.retry')}</button> : null
  if (auth.isError && (!publicForm || loginCheckFailed)) return <main className="auth-page"><section className="auth-panel">
    <h1>{i18n._('auth.unavailable')}</h1>
    <p>{i18n._('auth.retryHint')}</p>
    {retry}
  </section></main>
  if (!auth.data) return <main className="auth-page"><p role="status">{i18n._('auth.checking')}</p></main>

  if (auth.data.state === 'authenticated') {
    if (atLogin || atRegister) return <Navigate to={target} replace />
    return <Routes>
      <Route path="/" element={<Home />} />
      <Route path="*" element={<main className="auth-page"><section className="auth-panel">
        <h1>{i18n._('route.notFound')}</h1><Link to="/">{i18n._('route.home')}</Link>
      </section></main>} />
    </Routes>
  }
  if (auth.data.state === 'setup_required') {
    if (!atRegister) return <Navigate to="/register" state={{ returnTo: target }} replace />
    return <AuthForm key="setup" mode="setup" retry={retry} submit={createAccount} />
  }
  if (!atLogin) return <Navigate to="/login" state={{ returnTo: target }} replace />
  return <AuthForm key="login" mode="login" retry={retry} submit={async (login, password) => {
    await signIn(login, password)
    const result = await auth.refetch()
    if (result.isError) {
      setLoginCheckFailed(true)
      return
    }
    if (result.data?.state !== 'authenticated') throw new IAMError(403)
  }} />
}
