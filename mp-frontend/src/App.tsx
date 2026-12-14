import { lazy, Suspense, useEffect, useId, useState } from 'react'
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
import { IAMError, previewInvitation, readAuth, readProfile, register, resetPassword, signIn, signOut, type BrowserSession } from './iam'
import type { RegistrationProfile } from './iam-registration'

const Workspace = lazy(() => import('./workspace/Workspace'))
const authKey = ['web', 'iam', 'auth'] as const
function returnPath(target: unknown) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return '/'
  try {
    const url = new URL(target, window.location.origin)
    if (url.origin !== window.location.origin || url.pathname.startsWith('//') || /^\/(login|register|reset-password)\/?$/i.test(url.pathname)) return '/'
    return url.pathname + url.search + url.hash
  } catch {
    return '/'
  }
}

function SessionHome({ session, dark }: { session: BrowserSession; dark: boolean }) {
  const client = useQueryClient()
  const navigate = useNavigate()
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

  return <Home dark={dark} openWorkspace={() => void navigate('/crm')} profile={changed ? undefined : profile.data} profileFailed={profile.isError || changed}
    retryProfile={() => void profile.refetch()} signOut={() => logout.mutate()}
    signingOut={logout.isPending} signOutFailed={logout.isError} />
}

type SubmitRegistration = (login: string, password: string, options: { profile: RegistrationProfile }) => Promise<void>

function InvitedRegistration({ invitationKey, dark, submit }: {
  invitationKey: string; dark: boolean; submit: SubmitRegistration
}) {
  const { i18n } = useLingui()
  // Keep the private key out of the query key, and the preview local to this form.
  const instance = useId()
  const preview = useQuery({
    queryKey: ['web', 'iam', 'invitation', instance],
    queryFn: () => previewInvitation(invitationKey),
    retry: false, gcTime: 0, staleTime: Infinity, networkMode: 'always',
  })
  if (preview.data) return <AuthForm mode="invitation" invitation={preview.data} dark={dark} submit={submit} />
  if (preview.isPending) return <p role="status">{i18n._('auth.checkingInvitation')}</p>
  const error = preview.error
  const invalid = error instanceof IAMError && error.status === 403 && error.code === 'invalid_invitation'
  const reason = error instanceof IAMError && error.code === 'untrusted_origin' ? 'auth.untrustedOrigin' : 'auth.unavailable'
  return <div className="grid gap-4">
    <Alert tone="error" dark={dark} title={i18n._(invalid ? 'auth.invalidInvitation' : reason)} />
    {!invalid && <ButtonControl label={i18n._('auth.retry')} disabled={preview.isFetching}
      appearance={{ ...defaultAppearance, dark, size: 'md', variant: 'subtle' }} onClick={() => void preview.refetch()} />}
    <Link to="/login" replace className={textClasses('link')}>{i18n._('auth.backToLogin')}</Link>
  </div>
}

export function App() {
  const { i18n } = useLingui()
  const location = useLocation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const atLogin = location.pathname === '/login'
  const atRegister = location.pathname === '/register'
  const atReset = location.pathname === '/reset-password'
  const target = returnPath(atLogin || atRegister || atReset ? location.state?.returnTo : location.pathname + location.search + location.hash)

  // Keep the key only in the matching mounted flow. Neither browser history
  // nor a later sign-in redirect should carry the private fragment.
  const linkName = atReset ? 'resetKey' : atRegister ? 'invitationKey' : null
  const linkKey = linkName ? new URLSearchParams(location.hash.slice(1)).get(linkName) : null
  const [heldKey, setHeldKey] = useState<{ name: string; value: string } | null>(null)
  const key = linkKey ?? (heldKey?.name === linkName ? heldKey.value : null)
  const invitation = atRegister ? key : null
  useEffect(() => {
    if (linkName && (linkKey !== null || (atReset && (location.hash || location.search)))) {
      setHeldKey(linkKey === null ? null : { name: linkName, value: linkKey })
      void navigate(location.pathname, { replace: true })
    } else {
      setHeldKey(current => current?.name === linkName ? current : null)
    }
  }, [atReset, linkName, linkKey, location.hash, location.search, location.pathname, navigate])

  const auth = useQuery({
    queryKey: authKey,
    queryFn: readAuth,
    retry: false,
    networkMode: 'always',
    enabled: !atReset && invitation === null,
  })
  const session = !atReset && invitation === null && auth.isSuccess && auth.data.state === 'authenticated' ? auth.data : undefined
  const appearance = useEntryPreferences(session)
  const { dark } = appearance
  const [loginCheckFailed, setLoginCheckFailed] = useState(false)
  useEffect(() => {
    if (auth.isSuccess) setLoginCheckFailed(false)
  }, [auth.isSuccess])

  const createAccount: SubmitRegistration = async (login, password, { profile }) => {
    await register(login, password, profile, invitation ?? undefined)
    // Registration creates an account without issuing a session. Re-read the
    // authoritative state before displaying the next form.
    void client.resetQueries({ queryKey: authKey })
    void navigate('/login', { replace: true, state: { returnTo: target } })
  }

  if (atReset) return <AuthPage appearance={appearance}>
    <div className="grid gap-4">
      {key ? <AuthForm key="reset" mode="reset" dark={dark} submit={async (_, password) => {
        await resetPassword(key, password)
        setHeldKey(null)
        void client.resetQueries({ queryKey: authKey })
        void navigate('/login', { replace: true, state: { passwordReset: true } })
      }} /> : <Alert tone="error" dark={dark} title={i18n._('auth.invalidReset')} />}
      <Link to="/login" replace className={textClasses('link')}>{i18n._('auth.backToLogin')}</Link>
    </div>
  </AuthPage>
  if (invitation !== null) return <AuthPage appearance={appearance}>
    {linkKey !== null ? <p role="status">{i18n._('auth.checkingInvitation')}</p> :
      <InvitedRegistration invitationKey={invitation} dark={dark} submit={createAccount} />}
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
          <Route path="/crm/:object?/:section?/:key?" element={
            <Suspense fallback={<p role="status">{i18n._('crm.loading')}</p>}>
              <Workspace key={auth.data.subjectId} session={auth.data} dark={dark} admin={appearance.admin} />
            </Suspense>
          } />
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
    {location.state?.passwordReset === true && <div className="mb-4">
      <Alert tone="success" dark={dark} title={i18n._('auth.resetDone')} />
    </div>}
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
