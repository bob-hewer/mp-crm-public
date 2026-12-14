import { useLingui } from '@lingui/react'
import { IconLogout } from '@tabler/icons-react'
import { ButtonControl } from './ui/ActionControls'
import { CrmValue } from './ui/CrmField'
import { FieldSet } from './ui/field-presentation'
import { defaultAppearance } from './ui/control-appearance'
import { Alert } from './ui/feedback/Feedback'
import { initialThemes } from './ui/order-theme'
import { textClasses } from './ui/typography'

type HomeProps = {
  dark: boolean
  profile?: { name: string; login: string; email?: string }
  openWorkspace?: () => void
  profileFailed: boolean
  retryProfile: () => void
  signOut: () => void
  signingOut: boolean
  signOutFailed: boolean
}

export function Home({ dark, profile, openWorkspace, profileFailed, retryProfile, signOut, signingOut, signOutFailed }: HomeProps) {
  const { i18n } = useLingui()
  const { border, radius } = defaultAppearance
  const theme = initialThemes[dark ? 'dark' : 'light']
  return (
    <FieldSet usage="admin"><main className="grid min-h-dvh grid-cols-1 place-items-center bg-page px-3 py-4 text-content">
      <section className={`max-w-full rounded-lg border-card border-outline bg-surface p-5 ${theme.elevation}`}>
        <div className="grid w-auth max-w-full grid-cols-1 gap-5">
          <h1 className={`text-center ${textClasses('h1')}`}>{i18n._('app.name')}</h1>
          {profileFailed ? (
            <div className="grid gap-3">
              <Alert tone="error" dark={dark} title={i18n._('auth.profileFailed')} />
              <ButtonControl label={i18n._('auth.retry')} onClick={retryProfile} disabled={signingOut}
                appearance={{ dark, border, radius, size: 'md', variant: 'subtle' }} />
            </div>
          ) : profile ? (
            <div className="grid min-w-0 grid-cols-1 gap-2">
              {profile.name && profile.name !== profile.login && (
                <CrmValue widthUnits="full" fieldType="short_text" label={i18n._('auth.name')} value={profile.name} />
              )}
              {profile.email && profile.email !== profile.login && (
                <CrmValue widthUnits="full" fieldType="email" label={i18n._('auth.email')} value={profile.email} />
              )}
              <CrmValue widthUnits="full" fieldType="short_text" label={i18n._('auth.login')} value={profile.login} />
            </div>
          ) : (
            <p role="status" className="text-center text-sm text-muted">{i18n._('auth.profileLoading')}</p>
          )}
          {openWorkspace && profile && <ButtonControl label={i18n._('crm.open')} onClick={openWorkspace}
            appearance={{ dark, border, radius, size: 'md', variant: 'solid', tone: 'accent' }} />}
          {signOutFailed && <Alert tone="error" dark={dark} title={i18n._('auth.signOutFailed')} />}
          <ButtonControl label={i18n._('auth.signOut')} leading={<IconLogout />} onClick={signOut}
            loading={signingOut ? 'left' : undefined} appearance={{ dark, border, radius, size: 'md', variant: 'outline' }} />
        </div>
      </section>
    </main></FieldSet>
  )
}
