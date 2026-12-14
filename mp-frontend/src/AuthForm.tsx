import { useEffect, useEffectEvent, useId, useState, type FormEvent, type ReactElement } from 'react'
import { Trans, useLingui } from '@lingui/react'
import { IconEye, IconEyeOff, IconLock } from '@tabler/icons-react'
import { IAMError } from './iam'
import { passwordProblem, registrationProblems, type RegistrationProfile } from './iam-registration'
import { ButtonControl, InputControl } from './ui/ActionControls'
import { CrmField, CrmValue } from './ui/CrmField'
import { defaultAppearance } from './ui/control-appearance'
import { CheckboxControl } from './ui/ValueControls'
import { Alert } from './ui/feedback/Feedback'
import { textClasses } from './ui/typography'

const buttonPositions = {
  full: 'w-full',
  left: 'justify-self-start',
  center: 'justify-self-center',
  right: 'justify-self-end',
}
const { border, radius } = defaultAppearance

type Props = {
  mode: 'login' | 'setup' | 'invitation' | 'reset'
  // The current IAM endpoint only accepts login and password. A host that
  // supports profile registration opts in and supplies the invited address.
  profile?: 'editable' | { invitedEmail: string }
  submit(login: string, password: string, options: { rememberMe?: boolean; profile?: RegistrationProfile }): Promise<void>
  retry?: ReactElement | null
  initialError?: IAMError
  dark: boolean
  buttonPosition?: keyof typeof buttonPositions
}

function failureMessage(mode: Props['mode'], error: unknown) {
  if (!(error instanceof IAMError) || error.status >= 500) return 'auth.unavailable'
  if (error.status === 403 && error.code === 'untrusted_origin') return 'auth.untrustedOrigin'
  if (mode === 'reset') {
    if (error.status === 401 || error.code === 'invalid_reset_request') return 'auth.invalidReset'
    if (error.code === 'invalid_password') return 'auth.passwordRules'
    return 'auth.resetFailed'
  }
  if (mode === 'login') {
    if (error.status === 401 && error.code === 'unauthorized') return 'auth.invalidCredentials'
    if (error.status === 429 && error.code === 'too_many_login_attempts') {
      return error.limits.requiresManualReset || error.unlockAt ? 'auth.loginBlocked' : 'auth.tooManyAttempts'
    }
    if (error.status === 403 && error.code === 'invalid_csrf') return 'auth.expiredAttempt'
    return 'auth.signInFailed'
  }
  if (error.status === 403 && error.code === 'invitation_required') return 'auth.invitationRequired'
  if (error.status === 403 && error.code === 'invalid_invitation') return 'auth.invalidInvitation'
  return 'auth.registrationFailed'
}

function readForm(form: HTMLFormElement, mode: Props['mode'], profile: Props['profile']) {
  const values = new FormData(form)
  const login = String(values.get('login') ?? '')
  const password = String(values.get('password') ?? '')
  const details = profile && mode !== 'login' && mode !== 'reset' ? {
    name: String(values.get('name') ?? ''),
    email: profile === 'editable' ? String(values.get('email') ?? '') : profile.invitedEmail,
  } : undefined
  const registration = mode === 'login' || mode === 'reset' ? undefined : registrationProblems(login, password, details)
  const issues = {
    name: registration?.name,
    email: profile === 'editable' ? registration?.email : undefined,
    login: mode === 'reset' ? undefined : /^\p{White_Space}*$/u.test(login) ? 'auth.required' : registration?.login,
    password: !password ? 'auth.required' : mode === 'reset' ? passwordProblem(password) : registration?.password,
  }
  return { login, password, details, issues }
}

type Problems = Partial<ReturnType<typeof readForm>['issues']>

function LoginCountdown({ until, onExpire }: { until: number; onExpire: () => void }) {
  const { i18n } = useLingui()
  const [now, setNow] = useState(Date.now)
  const expire = useEffectEvent(onExpire)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    function refresh() {
      clearTimeout(timer)
      const current = Date.now()
      const left = until - current
      if (left <= 0) return expire()
      setNow(current)
      // Repaint on minute boundaries and catch up after a suspended tab.
      timer = setTimeout(refresh, left % 60000 || 60000)
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [until])
  const minutes = Math.max(1, Math.ceil((until - now) / 60000))
  const hours = Math.floor(minutes / 60)
  const time = i18n._(hours ? 'auth.hoursMinutes' : 'auth.minutes', { hours, minutes: minutes % 60 })
  const duration = <time dateTime={`PT${minutes}M`} className="inline-block whitespace-nowrap tabular-nums">{time}</time>
  return (
    <span role="timer" className="block">
      <Trans id="auth.loginCountdown" values={{ time: duration }} />
    </span>
  )
}

export function AuthForm({ mode, profile, submit, retry, initialError, dark, buttonPosition = 'full' }: Props) {
  const { i18n } = useLingui()
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const message = error && failureMessage(mode, error)
  const attempts = message === 'auth.invalidCredentials' ? error?.limits.remainingAttempts : undefined
  const unlockAt = mode === 'login' ? error?.unlockAt : undefined
  const blocked = message === 'auth.loginBlocked'
  const [problems, setProblems] = useState<Problems>({})
  const [showPassword, setShowPassword] = useState(false)
  const [rememberMe, setRememberMe] = useState(false)
  const signingIn = mode === 'login'
  const resetting = mode === 'reset'
  const title = i18n._(resetting ? 'auth.resetTitle' : signingIn ? 'auth.loginTitle' : mode === 'setup' ? 'auth.setupTitle' : 'auth.invitationTitle')
  const field = { dark, standalone: true, outline: 'always', widthUnits: 'full' } as const

  function recheck(key: keyof Problems, form: HTMLFormElement | null) {
    if (!form || !problems[key]) return
    const { issues } = readForm(form, mode, profile)
    setProblems(previous => ({ ...previous, [key]: issues[key] }))
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || retry || blocked) return
    const form = event.currentTarget
    const { login, password, issues, details } = readForm(form, mode, profile)
    setError(undefined)
    setProblems(issues)
    const first = (['name', 'email', 'login', 'password'] as const).find(key => issues[key])
    if (first) {
      form.querySelector<HTMLInputElement>(`input[name="${first}"]`)?.focus()
      return
    }
    setBusy(true)
    try {
      await submit(login, password, signingIn ? { rememberMe } : { profile: details })
    } catch (e) {
      setError(e instanceof IAMError ? e : new IAMError(503))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form method="post" noValidate onSubmit={onSubmit} aria-busy={busy} aria-labelledby={titleId}
      className="@container grid w-full min-w-0 grid-cols-1 gap-6">
      {/* Leave room for pinned field messages as the available caption width shrinks. */}
      <div className="grid min-w-0 grid-cols-1 gap-6 @max-[15rem]:gap-10 @max-[12rem]:gap-14">
        <h1 id={titleId} className={`text-center ${textClasses('h4')}`}>{title}</h1>
        {!signingIn && !resetting && profile && (
          <>
            <CrmField {...field} fieldType="short_text" label={i18n._('auth.name')}
              issue={problems.name && i18n._(problems.name)}>
              {control => <InputControl {...control} name="name" autoComplete="name" required
                onChange={event => recheck('name', event.currentTarget.form)} />}
            </CrmField>
            {profile === 'editable' ? (
              <CrmField {...field} fieldType="email" label={i18n._('auth.email')}
                issue={problems.email && i18n._(problems.email)}>
                {control => <InputControl {...control} name="email" type="email" autoComplete="email" required
                  onChange={event => recheck('email', event.currentTarget.form)} />}
              </CrmField>
            ) : (
              <CrmValue widthUnits="full" fieldType="email" label={i18n._('auth.email')} value={profile.invitedEmail}
                framed trailing={<IconLock aria-hidden className="size-icon-md shrink-0" />} />
            )}
          </>
        )}
        {!resetting && <CrmField {...field} fieldType="short_text" label={i18n._('auth.login')}
          description={signingIn ? undefined : i18n._(profile ? 'auth.usernameHint' : 'auth.loginRules')}
          issue={problems.login && i18n._(problems.login)}>
          {control => <InputControl {...control} name="login" autoComplete="username" required
            autoCapitalize="none" spellCheck={false} onChange={event => {
              if (attempts) setError(undefined)
              recheck('login', event.currentTarget.form)
            }} />}
        </CrmField>}
        <CrmField {...field} fieldType="password" label={i18n._(resetting ? 'auth.newPassword' : 'auth.password')}
          description={signingIn ? undefined : i18n._('auth.passwordRules')}
          issue={problems.password && i18n._(problems.password)}>
          {control => <InputControl {...control} name="password" type={showPassword ? 'text' : 'password'}
            autoComplete={signingIn ? 'current-password' : 'new-password'} required autoCapitalize="none" spellCheck={false}
            onChange={event => recheck('password', event.currentTarget.form)}
            trailingAction={{
              label: i18n._(showPassword ? 'auth.hidePassword' : 'auth.showPassword'),
              icon: showPassword ? <IconEyeOff /> : <IconEye />,
              onClick: () => setShowPassword(visible => !visible),
              focusInput: true,
            }} />}
        </CrmField>
        {signingIn && (
          <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark }}
            label={i18n._('auth.rememberMe')} checked={rememberMe} onCheckedChange={setRememberMe} disabled={busy} />
        )}
      </div>
      {retry ? <Alert tone="error" dark={dark} title={i18n._('auth.unavailable')} />
        : blocked ? <Alert tone="error" dark={dark} title={i18n._('auth.loginBlocked')} description={<>
          {i18n._('auth.loginLimitReason')}
          {unlockAt && <LoginCountdown until={unlockAt} onExpire={() => setError(undefined)} />}
        </>} />
        : message && <Alert tone="error" dark={dark} title={i18n._(message)}
          description={attempts ? i18n._('auth.remainingAttempts', { count: attempts }) : undefined} />}
      {retry}
      <ButtonControl type="submit" label={i18n._(resetting ? 'auth.savePassword' : signingIn ? 'auth.signIn' : 'auth.create')} loading={busy ? 'left' : undefined} disabled={!!retry || blocked}
        appearance={{ dark, border, radius, size: 'md', variant: 'solid' }}
        className={`mt-2 h-auto! min-h-control-md max-w-full whitespace-normal! ${buttonPositions[buttonPosition]}`} />
    </form>
  )
}
