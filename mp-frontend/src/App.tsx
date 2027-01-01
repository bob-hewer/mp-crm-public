import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { AuthForm } from './AuthForm'
import { AuthPage } from './AuthPage'
import { ClientUpdate } from './ClientUpdate'
import { useEntryPreferences } from './entry-preferences'
import { ButtonControl } from './ui/ActionControls'
import { defaultAppearance } from './ui/control-appearance'
import { initialThemes, themeVariables } from './ui/order-theme'
import { Alert } from './ui/feedback/Feedback'
import { ErrorState } from './ui/feedback/ErrorState'
import { FeedbackLayer } from './ui/feedback/FeedbackLayer'
import { textClasses } from './ui/typography'
import { ShellLoading } from './ui/shell/ShellLoading'
import { IAMError, previewInvitation, readAuth, readEntryMessages, register, resetPassword, signIn } from './iam'
import { InstallationRestart, SystemRestored } from './installation-restart'
import type { RegistrationProfile } from './iam-registration'

const Workspace = lazy(() => import('./workspace/Workspace'))
const authKey = ['web', 'iam', 'auth'] as const
function returnPath(target: unknown) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return '/crm'
  try {
    const url = new URL(target, window.location.origin)
    if (url.origin !== window.location.origin || url.pathname.startsWith('//') || /^\/(login|register|reset-password)\/?$/i.test(url.pathname)) return '/crm'
    return (url.pathname === '/' ? '/crm' : url.pathname) + url.search + url.hash
  } catch {
    return '/crm'
  }
}

type SubmitRegistration = (login: string, password: string, options: { profile: RegistrationProfile; rememberMe: boolean }) => Promise<void>

function InvitedRegistration({ invitationKey, dark, submit, target }: {
  invitationKey: string; dark: boolean; submit: SubmitRegistration; target: string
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
    <Link to="/login" replace state={{ returnTo: target }} className={textClasses('link')}>{i18n._('auth.backToLogin')}</Link>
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
      void navigate(location.pathname, { replace: true, state: { returnTo: target } })
    } else {
      setHeldKey(current => current?.name === linkName ? current : null)
    }
  }, [atReset, linkName, linkKey, location.hash, location.search, location.pathname, navigate, target])

  const restarting = useRef(false)
  const [restored, setRestored] = useState(false)
  const directLink = atReset || invitation !== null
  const entry = useQuery({
    queryKey: ['web', 'iam', 'entry-messages'],
    queryFn: readEntryMessages,
    enabled: directLink,
    retry: false,
  })
  const auth = useQuery({
    queryKey: authKey,
    queryFn: readAuth,
    // Draining closes the personal socket, prompting a session check even
    // before the initiating tab receives its save response.
    retry: (_, error) => restarting.current && (error instanceof TypeError ||
      error instanceof IAMError && !error.code && [502, 503, 504].includes(error.status)),
    networkMode: 'always',
    enabled: !directLink,
  })
  const session = !directLink && auth.isSuccess && auth.data.state === 'authenticated' ? auth.data : undefined
  const publicMessages = directLink ? entry.data : auth.data?.state !== 'authenticated' ? auth.data : undefined
  const appearance = useEntryPreferences(session, false, publicMessages?.messageOverrides)
  const { dark } = appearance
  const [loginCheckFailed, setLoginCheckFailed] = useState(false)
  useEffect(() => {
    if (auth.isSuccess) setLoginCheckFailed(false)
  }, [auth.isSuccess])

  const [registered, setRegistered] = useState(false)
  useEffect(() => {
    if (!atRegister) setRegistered(false)
  }, [atRegister])

  const createAccount: SubmitRegistration = async (login, password, { profile, rememberMe }) => {
    await register(login, password, profile, invitation ?? undefined)
    try {
      await signIn(login, password, rememberMe)
      appearance.signedIn()
    } catch {
      // The account exists even if the second request failed. The session
      // probe below distinguishes a lost response from an unsigned account.
    }
    setRegistered(true)
    void client.resetQueries({ queryKey: authKey })
    setHeldKey(null)
  }

  return <FeedbackLayer locale={i18n.locale}><ClientUpdate dark={dark} />{currentPage()}</FeedbackLayer>

  function currentPage() {
    if (atReset) return <AuthPage appearance={appearance}>
      <div className="grid gap-4">
        {key ? <AuthForm key="reset" mode="reset" dark={dark} submit={async (_, password) => {
          await resetPassword(key, password)
          setHeldKey(null)
          void client.resetQueries({ queryKey: authKey })
          void navigate('/login', { replace: true, state: { passwordReset: true, returnTo: target } })
        }} /> : <Alert tone="error" dark={dark} title={i18n._('auth.invalidReset')} />}
        <Link to="/login" replace state={{ returnTo: target }} className={textClasses('link')}>{i18n._('auth.backToLogin')}</Link>
      </div>
    </AuthPage>
    if (invitation !== null) return <AuthPage appearance={appearance}>
      {linkKey !== null ? <p role="status">{i18n._('auth.checkingInvitation')}</p> :
        <InvitedRegistration invitationKey={invitation} dark={dark} submit={createAccount} target={target} />}
    </AuthPage>
    // Only keep an existing public form mounted. A failed check must never show
    // protected content or offer to resubmit an already accepted password.
    const publicForm = (atLogin && auth.data?.state === 'login_required') ||
      (atRegister && auth.data?.state === 'setup_required')
    const { border, radius } = defaultAppearance
    const retry = auth.isError ? <ButtonControl label={i18n._('auth.retry')} disabled={auth.isFetching}
      appearance={{ dark, border, radius, size: 'md', variant: 'subtle' }} onClick={() => void auth.refetch()} /> : null
    if (auth.isError && (!publicForm || loginCheckFailed || registered)) return <AuthPage appearance={appearance}>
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
      if (atLogin || atRegister || location.pathname === '/') return <Navigate to={target} replace />
      return (
        <div style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}
          className={`min-h-dvh bg-page text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
          {appearance.failed && <Alert tone="warning" dark={dark} title={i18n._('auth.preferencesUnavailable')} />}
          <Routes>
            <Route path="/crm/:object?/:section?/:key?" element={
              <Suspense fallback={<ShellLoading>{i18n._('crm.loading')}</ShellLoading>}>
                <InstallationRestart value={restarting}>
                  <SystemRestored value={() => setRestored(true)}>
                    <Workspace key={auth.data.subjectId} session={auth.data} appearance={appearance} />
                  </SystemRestored>
                </InstallationRestart>
              </Suspense>
            } />
            <Route path="*" element={<main className="flex min-h-dvh flex-col">
              <ErrorState kind="missing" level={1} title={i18n._('route.notFound')}>
                <Link className={textClasses('link')} to="/crm">{i18n._('route.home')}</Link>
              </ErrorState>
            </main>} />
          </Routes>
        </div>
      )
    }
    if (registered && atRegister) return <Navigate to="/login" state={{ returnTo: target, registered: true }} replace />
    if (auth.data.state === 'setup_required') {
      if (!atRegister) return <Navigate to="/register" state={{ returnTo: target }} replace />
      return <AuthPage appearance={appearance}>
        <AuthForm key="setup" mode="setup" dark={dark} retry={retry} submit={createAccount} />
      </AuthPage>
    }
    if (!atLogin) return <Navigate to="/login" state={{ returnTo: target }} replace />
    return <AuthPage appearance={appearance}>
      {location.state?.registered === true && <div className="mb-4">
        <Alert tone="error" dark={dark} title={i18n._('auth.registeredSignIn')} />
      </div>}
      {location.state?.passwordReset === true && <div className="mb-4">
        <Alert tone="success" dark={dark} title={i18n._('auth.resetDone')} />
      </div>}
      {restored && <div className="mb-4">
        <Alert inline tone="success" dark={dark} title={i18n._('builder.systemDone')} description={i18n._('builder.systemLogin')} />
      </div>}
      <AuthForm key="login" mode="login" dark={dark} retry={retry} submit={async (login, password, { rememberMe }) => {
        await signIn(login, password, rememberMe)
        setRestored(false)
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
}
