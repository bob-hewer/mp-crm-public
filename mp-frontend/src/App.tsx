import { useEffect, useState } from 'react'
import { useLingui } from '@lingui/react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { AuthForm } from './AuthForm'
import { Home } from './Home'
import { AuthPage } from './AuthPage'
import { useEntryPreferences } from './entry-preferences'
import { ButtonControl } from './ui/ActionControls'
import { defaultAppearance } from './ui/control-appearance'
import { initialThemes, themeVariables } from './ui/order-theme'
import { Alert } from './ui/feedback/Feedback'
import { textClasses } from './ui/typography'
import { IAMError, readAuth, readProfile, register, signIn, signOut, type BrowserSession } from './iam'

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

function SessionHome({ session, dark }: { session: BrowserSession; dark: boolean }) {
  const client = useQueryClient()
  const profile = useQuery({
    queryKey: ['web', 'profile', session.subjectId],
    queryFn: ({ signal }) => readProfile(signal),
    retry: false,
    networkMode: 'always',
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  // Another tab can replace the cookie between reading auth and the profile.
  // Never render that response under the previous user's session.
  const changed = profile.data !== undefined && profile.data.subjectId !== session.subjectId
  const expired = profile.error instanceof IAMError && profile.error.status === 401
  useEffect(() => {
    if (changed || expired) void client.invalidateQueries({ queryKey: authKey })
  }, [changed, expired, client])

  const logout = useMutation({
    mutationFn: () => signOut(session.csrfToken),
    networkMode: 'always',
    retry: false,
    onSuccess: () => client.resetQueries({ queryKey: authKey }),
    onError: error => {
      if (error instanceof IAMError && (error.status === 401 || error.status === 403)) {
        return client.invalidateQueries({ queryKey: authKey })
      }
    },
  })

  return <Home dark={dark} profile={changed ? undefined : profile.data} profileFailed={profile.isError || changed}
    retryProfile={() => void profile.refetch()} signOut={() => logout.mutate()}
    signingOut={logout.isPending} signOutFailed={logout.isError} />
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
  const session = invitation === null && auth.isSuccess && auth.data.state === 'authenticated' ? auth.data : undefined
  const appearance = useEntryPreferences(session)
  const { dark } = appearance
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

  if (invitation !== null) return <AuthPage appearance={appearance}>
    <AuthForm key="invite" mode="invitation" dark={dark} submit={createAccount} />
  </AuthPage>
  // Only keep an existing public form mounted. A failed check must never show
  // protected content or offer to resubmit an already accepted password.
  const publicForm = (atLogin && auth.data?.state === 'login_required') ||
    (atRegister && auth.data?.state === 'setup_required')
  const { border, radius } = defaultAppearance
  const retry = auth.isError ? <ButtonControl label={i18n._('auth.retry')} disabled={auth.isFetching}
    appearance={{ dark, border, radius, size: 'md', variant: 'subtle' }} onClick={() => void auth.refetch()} /> : null
  if (auth.isError && (!publicForm || loginCheckFailed)) return <AuthPage appearance={appearance}>
    <div className="grid gap-3 text-center">
      <h1 className={textClasses('h4')}>{i18n._('auth.unavailable')}</h1>
      <p className="text-sm text-muted">{i18n._('auth.retryHint')}</p>
      {retry}
    </div>
  </AuthPage>
  if (!auth.data) return <AuthPage appearance={appearance}>
    <p role="status" className="text-center text-sm text-muted">{i18n._('auth.checking')}</p>
  </AuthPage>

  if (auth.data.state === 'authenticated') {
    if (atLogin || atRegister) return <Navigate to={target} replace />
    return (
      <div style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}
        className={`min-h-dvh bg-page text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        {appearance.failed && <Alert tone="warning" dark={dark} title={i18n._('auth.preferencesUnavailable')} />}
        <Routes>
          <Route path="/" element={<SessionHome key={auth.data.subjectId} session={auth.data} dark={dark} />} />
          <Route path="*" element={<main className="grid min-h-dvh place-content-center gap-3 p-5 text-center">
            <h1 className={textClasses('h3')}>{i18n._('route.notFound')}</h1>
            <Link className={textClasses('link')} to="/">{i18n._('route.home')}</Link>
          </main>} />
        </Routes>
      </div>
    )
  }
  if (auth.data.state === 'setup_required') {
    if (!atRegister) return <Navigate to="/register" state={{ returnTo: target }} replace />
    return <AuthPage appearance={appearance}>
      <AuthForm key="setup" mode="setup" dark={dark} retry={retry} submit={createAccount} />
    </AuthPage>
  }
  if (!atLogin) return <Navigate to="/login" state={{ returnTo: target }} replace />
  return <AuthPage appearance={appearance}>
    <AuthForm key="login" mode="login" dark={dark} retry={retry} submit={async (login, password, { rememberMe }) => {
      await signIn(login, password, rememberMe)
      appearance.signedIn()
      const result = await auth.refetch()
      if (result.isError) {
        setLoginCheckFailed(true)
        return
      }
      if (result.data?.state !== 'authenticated') throw new IAMError(403)
    }} />
  </AuthPage>
}
