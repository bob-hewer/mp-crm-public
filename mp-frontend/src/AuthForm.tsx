import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { Trans, useLingui } from '@lingui/react'
import { IconEye, IconEyeOff, IconLock } from '@tabler/icons-react'
import { IAMError, type Invitation } from './iam'
import { passwordProblem, registrationProblems, type RegistrationProfile } from './iam-registration'
import { ButtonControl, InputControl } from './ui/ActionControls'
import { CrmField, CrmValue } from './ui/CrmField'
import { defaultAppearance } from './ui/control-appearance'
import { CheckboxControl } from './ui/ValueControls'
import { Alert } from './ui/feedback/Feedback'
import { FieldSet } from './ui/field-presentation'
import { textClasses } from './ui/typography'

const buttonPositions = {
  full: 'w-full',
  left: 'justify-self-start',
  center: 'justify-self-center',
  right: 'justify-self-end',
}
const { border, radius } = defaultAppearance

type Registration = ({ mode: 'setup' } | { mode: 'invitation'; invitation: Invitation }) & {
  submit(login: string, password: string, options: { profile: RegistrationProfile; rememberMe: boolean }): Promise<void>
}

type Props = (Registration | {
  mode: 'login' | 'reset'
  submit(login: string, password: string, options: { rememberMe?: boolean }): Promise<void>
}) & {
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

function readForm(form: HTMLFormElement, mode: Props['mode'], invitation?: Invitation) {
  const values = new FormData(form)
  const login = invitation && 'login' in invitation ? invitation.login : String(values.get('login') ?? '')
  const password = String(values.get('password') ?? '')
  const details = {
    name: String(values.get('name') ?? ''),
    email: invitation && 'email' in invitation ? invitation.email : String(values.get('email') ?? ''),
  }
  const registration = mode === 'login' || mode === 'reset' ? undefined : registrationProblems(login, password, details)
  const issues = {
    name: registration?.name,
    email: registration?.email,
    login: mode === 'reset' ? undefined : /^\p{White_Space}*$/u.test(login) ? 'auth.required' : registration?.login,
    password: !password ? 'auth.required' : mode === 'reset' ? passwordProblem(password) : registration?.password,
  }
  return { login, password, details, issues }
}

type Problems = Partial<ReturnType<typeof readForm>['issues']>

function registrationIssue(error: IAMError) {
  if (!error.field) return
  if (error.status === 409 && error.code === 'registration_conflict') {
    if (error.field === 'email') return 'auth.emailTaken'
    if (error.field === 'login') return 'auth.loginTaken'
  }
  if (error.status === 400 && error.code === 'invalid_registration') {
    return {
      name: 'auth.nameInvalid', email: 'auth.emailRules', login: 'auth.usernameHint', password: 'auth.passwordRules',
    }[error.field]
  }
}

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

// Place diagnostics and password visibility after submit in the native Tab order.
// Reserve the same space when a skipped hint becomes a focusable diagnostic.
function FormAction({ target, size, children }: {
  target: HTMLDivElement | null; size: string; children: ReactElement
}) {
  const { i18n } = useLingui()
  const name = '--entry-' + useId()
  const anchor = useRef<HTMLSpanElement>(null)
  const action = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (!target || CSS.supports('top', 'anchor(top)')) return
    const form = target.closest('form')
    const slot = anchor.current
    const button = action.current
    if (!form || !slot || !button) return
    const place = () => {
      const bounds = form.getBoundingClientRect()
      const point = slot.getBoundingClientRect()
      button.style.left = point.left - bounds.left + 'px'
      button.style.top = point.top - bounds.top + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(form)
    observer.observe(slot)
    return () => observer.disconnect()
  }, [target, i18n.locale])
  if (!target) return null
  return <>
    <span ref={anchor} aria-hidden className={`shrink-0 ${size}`} style={{ anchorName: name }} />
    {createPortal(<span ref={action} className="absolute inline-flex"
      style={{ positionAnchor: name, left: 'anchor(left)', top: 'anchor(top)' }}>{children}</span>, target)}
  </>
}

export function AuthForm(props: Props) {
  const { mode, retry, initialError, dark, buttonPosition = 'full' } = props
  const invitation = props.mode === 'invitation' ? props.invitation : undefined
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
  const [help, setHelp] = useState<HTMLDivElement | null>(null)
  const [actions, setActions] = useState<HTMLDivElement | null>(null)
  const signingIn = mode === 'login'
  const resetting = mode === 'reset'
  const title = i18n._(resetting ? 'auth.resetTitle' : signingIn ? 'auth.loginTitle' : mode === 'setup' ? 'auth.setupTitle' : 'auth.invitationTitle')
  const field = { dark, standalone: true, widthUnits: 'full' } as const

  function recheck(key: keyof Problems, form: HTMLFormElement | null) {
    if (!form || !problems[key]) return
    const { issues } = readForm(form, mode, invitation)
    setProblems(previous => ({ ...previous, [key]: issues[key] }))
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || retry || blocked) return
    const form = event.currentTarget
    const { login, password, issues, details } = readForm(form, mode, invitation)
    setError(undefined)
    setProblems(issues)
    const first = (['name', 'email', 'login', 'password'] as const).find(key => issues[key])
    if (first) {
      form.querySelector<HTMLInputElement>(`input[name="${first}"]`)?.focus()
      return
    }
    setBusy(true)
    try {
      if (props.mode === 'setup' || props.mode === 'invitation') {
        await props.submit(login, password, { profile: details, rememberMe })
      } else {
        await props.submit(login, password, signingIn ? { rememberMe } : {})
      }
    } catch (e) {
      const error = e instanceof IAMError ? e : new IAMError(503)
      const issue = !signingIn && !resetting && registrationIssue(error)
      if (issue && error.field) {
        setProblems({ [error.field]: issue })
        form.querySelector<HTMLInputElement>(`input[name="${error.field}"]`)?.focus()
      } else setError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <FieldSet usage="admin" locale={i18n.locale} placeAction={(kind, size, button) =>
      <FormAction target={kind === 'help' ? help : actions} size={size}>{button}</FormAction>}>
      <form method="post" data-fixed-labels={resetting ? undefined : ''} noValidate onSubmit={onSubmit} aria-busy={busy} aria-labelledby={titleId}
        className="@container relative grid w-full min-w-0 grid-cols-1 gap-6">
        {/* Leave room for pinned field messages as the available caption width shrinks. */}
        <div className="grid min-w-0 grid-cols-1 gap-6 @max-[15rem]:gap-10 @max-[12rem]:gap-14">
          <h1 id={titleId} className={`text-center ${textClasses('h4')}`}>{title}</h1>
          {!signingIn && !resetting && (
            <>
              <CrmField {...field} fieldType="short_text" label={i18n._('auth.name')}
                issue={problems.name && i18n._(problems.name)}>
                {control => <InputControl {...control} name="name" autoComplete="name" required readOnly={busy}
                  onChange={event => recheck('name', event.currentTarget.form)} />}
              </CrmField>
              {invitation && 'email' in invitation ? (
                <CrmValue widthUnits="full" fieldType="email" label={i18n._('auth.email')} value={invitation.email}
                  issue={problems.email && i18n._(problems.email)}
                  framed trailing={<IconLock aria-hidden className="size-icon-md shrink-0" />} />
              ) : (
                <CrmField {...field} fieldType="email" label={i18n._('auth.email')} description={i18n._('auth.emailHint')}
                  issue={problems.email && i18n._(problems.email)}>
                  {control => <InputControl {...control} name="email" type="email" autoComplete="email" required readOnly={busy}
                    onChange={event => recheck('email', event.currentTarget.form)} />}
                </CrmField>
              )}
            </>
          )}
          {invitation && 'login' in invitation ? (
            <CrmValue widthUnits="full" fieldType="short_text" label={i18n._('auth.login')} value={invitation.login}
              issue={problems.login && i18n._(problems.login)}
              framed trailing={<IconLock aria-hidden className="size-icon-md shrink-0" />} />
          ) : !resetting && <CrmField {...field} fieldType="short_text" label={i18n._('auth.login')}
            description={i18n._(signingIn ? 'auth.signInHint' : 'auth.usernameHint')}
            issue={problems.login && i18n._(problems.login)}>
            {control => <InputControl {...control} name="login" autoComplete="username" required readOnly={busy}
              autoCapitalize="none" spellCheck={false} onChange={event => {
                if (attempts) setError(undefined)
                recheck('login', event.currentTarget.form)
              }} />}
          </CrmField>}
          <CrmField {...field} fieldType="password" label={i18n._(resetting ? 'auth.newPassword' : 'auth.password')}
            description={signingIn ? undefined : i18n._('auth.passwordRules')}
            issue={problems.password && i18n._(problems.password)}>
            {control => <InputControl {...control} name="password" type={showPassword ? 'text' : 'password'}
              autoComplete={signingIn ? 'current-password' : 'new-password'} required readOnly={busy} autoCapitalize="none" spellCheck={false}
              onChange={event => recheck('password', event.currentTarget.form)}
              trailingAction={{
                label: i18n._(showPassword ? 'auth.hidePassword' : 'auth.showPassword'),
                icon: showPassword ? <IconEyeOff /> : <IconEye />,
                onClick: () => setShowPassword(visible => !visible),
                focusInput: true,
              }} />}
          </CrmField>
          {!resetting && (
            <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark }}
              label={i18n._('auth.rememberMe')} checked={rememberMe} onCheckedChange={setRememberMe} disabled={busy} />
          )}
        </div>
        {retry ? <Alert inline tone="error" dark={dark} title={i18n._('auth.unavailable')} />
          : blocked ? <Alert inline tone="error" dark={dark} title={i18n._('auth.loginBlocked')} description={<>
            {i18n._('auth.loginLimitReason')}
            {unlockAt && <LoginCountdown until={unlockAt} onExpire={() => setError(undefined)} />}
          </>} />
          : message && <Alert inline tone="error" dark={dark} title={i18n._(message)}
            description={attempts ? i18n._('auth.remainingAttempts', { count: attempts }) : undefined} />}
        {retry}
        <ButtonControl type="submit" label={i18n._(resetting ? 'auth.savePassword' : signingIn ? 'auth.signIn' : 'auth.create')} loading={busy ? 'left' : undefined} disabled={!!retry || blocked}
          appearance={{ dark, border, radius, size: 'md', variant: 'solid' }}
          className={`mt-2 h-auto! min-h-control-md max-w-full whitespace-normal! ${buttonPositions[buttonPosition]}`} />
        <div className="contents" ref={setHelp} />
        <div className="contents" ref={setActions} />
      </form>
    </FieldSet>
  )
}
