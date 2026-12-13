import { I18nProvider, useLingui } from '@lingui/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ComponentProps } from 'react'
import { AuthForm } from './AuthForm'
import { defaultOrnament, ornaments, type Ornament } from './AuthOrnament'
import { AuthPage } from './AuthPage'
import { useEntryPreferences } from './entry-preferences'
import { IAMError } from './iam'
import { createI18n } from './i18n'
import { ButtonControl } from './ui/ActionControls'
import { defaultAppearance } from './ui/control-appearance'
import { Alert } from './ui/feedback/Feedback'
import { usePreviewTheme } from './ui/preview-theme'

type ExampleProps = {
  mode: ComponentProps<typeof AuthForm>['mode']
  ornament?: Ornament
  failure?: boolean
  restriction?: 'warning' | 'temporary' | 'permanent'
  retryAfterSeconds?: number
}

function Example({ mode, ornament, failure, restriction, retryAfterSeconds = 600 }: ExampleProps) {
  const { i18n } = useLingui()
  const appearance = useEntryPreferences(undefined, true)
  const [success, setSuccess] = useState(false)
  const [initialError] = useState(() => {
    if (mode !== 'login') return
    if (restriction === 'warning') return new IAMError(401, 'unauthorized', { remainingAttempts: 5 })
    if (restriction === 'temporary') return new IAMError(429, 'too_many_login_attempts', { retryAfterSeconds })
    if (restriction === 'permanent') return new IAMError(429, 'too_many_login_attempts', { requiresManualReset: true })
  })
  const { dark } = appearance
  const { style } = usePreviewTheme(dark)
  const { border, radius } = defaultAppearance
  const profile = mode === 'invitation' ? { invitedEmail: i18n._('preview.invitedEmail') }
    : mode === 'setup' ? 'editable' : undefined
  return (
    <AuthPage appearance={appearance} ornament={ornament} themeStyle={style}>
      {success ? (
        <div className="grid gap-4">
          <Alert tone="success" dark={dark} title={i18n._(mode === 'login' ? 'preview.signInDone' : 'preview.registered')} />
          <ButtonControl appearance={{ dark, border, radius, size: 'md', variant: 'subtle' }} label={i18n._('preview.return')}
            onClick={() => setSuccess(false)} />
        </div>
      ) : (
        <AuthForm mode={mode} profile={profile} dark={dark} initialError={initialError} submit={async () => {
          if (failure) throw new IAMError(503)
          setSuccess(true)
        }} />
      )}
    </AuthPage>
  )
}

// Keep language changes in the preview independent of the global Storybook decorator.
function Entry(props: ExampleProps) {
  const [i18n] = useState(() => createI18n(navigator.languages))
  return <I18nProvider i18n={i18n}><Example key={[props.mode, props.restriction, props.retryAfterSeconds].join('-')} {...props} /></I18nProvider>
}

const meta = {
  title: 'Workspace/Auth',
  component: Entry,
  args: { ornament: defaultOrnament, failure: false },
  argTypes: {
    ornament: { options: ornaments },
    retryAfterSeconds: { control: { type: 'number', min: 1, step: 1 }, if: { arg: 'restriction', eq: 'temporary' } },
  },
} satisfies Meta<typeof Entry>
export default meta
type Story = StoryObj<typeof meta>
export const Login: Story = { args: { mode: 'login' } }
export const LoginWarning: Story = { args: { mode: 'login', restriction: 'warning' } }
export const LoginLocked: Story = { args: { mode: 'login', restriction: 'temporary', retryAfterSeconds: 4500 } }
export const LoginBlocked: Story = { args: { mode: 'login', restriction: 'permanent' } }
export const Registration: Story = { args: { mode: 'setup' } }
export const Invitation: Story = { args: { mode: 'invitation' } }
