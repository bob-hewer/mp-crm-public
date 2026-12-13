import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { I18nProvider, useLingui } from '@lingui/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconAdjustmentsHorizontal, IconAlignCenter, IconAlignLeft, IconAlignRight, IconRestore } from '@tabler/icons-react'
import { useState, type ComponentProps } from 'react'
import { AuthForm } from './AuthForm'
import { AuthPage } from './AuthPage'
import { useEntryPreferences } from './entry-preferences'
import { IAMError } from './iam'
import { createI18n } from './i18n'
import { ButtonControl } from './ui/ActionControls'
import { FloatingPreviewPanel } from './ui/FloatingPreviewPanel'
import { Hint } from './ui/Hint'
import { SwitchControl } from './ui/ValueControls'
import { defaultAppearance } from './ui/control-appearance'
import { Alert } from './ui/feedback/Feedback'
import { useLabels } from './ui/primitive-preview'

type Mode = ComponentProps<typeof AuthForm>['mode']
const positions = [
  ['left', IconAlignLeft], ['center', IconAlignCenter], ['right', IconAlignRight],
] as const
const defaults = { width: 336, full: true, position: 'center' as typeof positions[number][0], failure: false }
type Settings = typeof defaults
const { border, radius } = defaultAppearance

function LayoutPanel({ dark, settings, change }: {
  dark: boolean
  settings: Settings
  change: (patch: Partial<Settings>) => void
}) {
  const { i18n } = useLingui()
  const t = useLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const [open, setOpen] = useState(() => window.matchMedia('(min-width: 1160px)').matches)
  const button = { dark, border, radius, tone: 'content', variant: 'ghost' } as const
  const toggle = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'none' } as const
  if (!open) return (
    <div className="fixed bottom-4 end-4">
      <ButtonControl label={t('settingsTitle')} leading={<IconAdjustmentsHorizontal />}
        appearance={{ ...button, variant: 'outline' }} onClick={() => setOpen(true)} />
    </div>
  )
  return (
    <FloatingPreviewPanel compact dark={dark} close={() => setOpen(false)} t={t}
      toolbar={<Hint content={i18n._('preview.reset')} trigger={
        <ButtonControl appearance={button} iconOnly label={i18n._('preview.reset')} leading={<IconRestore />} onClick={() => change(defaults)} />
      } />}>
      <div className="grid gap-2 overflow-auto p-3 text-sm">
        <label className="grid grid-cols-[1fr_auto] items-center gap-2 px-inset-sm">
          {i18n._('preview.width')}
          <span className="tabular-nums text-muted">{settings.width} {i18n._('preview.pixels')}</span>
          <input type="range" min={200} max={480} step={4} value={settings.width}
            aria-label={i18n._('preview.width')} className="col-span-2 w-full cursor-pointer accent-accent"
            onChange={event => change({ width: event.currentTarget.valueAsNumber })} />
        </label>
        <SwitchControl label={i18n._('preview.full')} checked={settings.full}
          onCheckedChange={full => change({ full })} appearance={toggle} />
        {!settings.full && (
          <RadioGroup<Settings['position']> value={settings.position} aria-label={i18n._('preview.align')}
            onValueChange={position => change({ position })} className="grid grid-cols-3 gap-1">
            {positions.map(([id, Icon]) => (
              <Radio.Root key={id} nativeButton value={id} render={
                <ButtonControl label={i18n._(`preview.${id}`)} leading={<Icon />}
                  appearance={{ ...button, variant: 'subtle', tone: settings.position === id ? 'accent' : 'content' }} />
              } />
            ))}
          </RadioGroup>
        )}
        <SwitchControl label={i18n._('preview.serviceError')} checked={settings.failure}
          onCheckedChange={failure => change({ failure })} appearance={toggle} />
      </div>
    </FloatingPreviewPanel>
  )
}

function Example({ mode }: { mode: Mode }) {
  const { i18n } = useLingui()
  const appearance = useEntryPreferences(undefined, true)
  const [settings, setSettings] = useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('mpcrm.preview.authLayout') ?? '{}')
      const width = Number.isInteger(saved.width) && saved.width >= 200 && saved.width <= 480 ? saved.width : defaults.width
      const position = positions.find(([id]) => id === saved.position)?.[0] ?? defaults.position
      return { ...defaults, width, position, full: saved.full !== false }
    } catch {
      return defaults
    }
  })
  const [success, setSuccess] = useState(false)
  const { dark } = appearance
  function change(patch: Partial<Settings>) {
    const next = { ...settings, ...patch }
    setSettings(next)
    // Keep comparisons consistent across the three examples in this tab.
    const { width, full, position } = next
    try {
      sessionStorage.setItem('mpcrm.preview.authLayout', JSON.stringify({ width, full, position }))
    } catch {
      // The panel remains usable without storage.
    }
  }
  const profile = mode === 'invitation' ? { invitedEmail: i18n._('preview.invitedEmail') }
    : mode === 'setup' ? 'editable' : undefined
  const panel = <LayoutPanel settings={settings} change={change} dark={dark} />
  return (
    <AuthPage appearance={appearance} width={settings.width} tools={panel}>
      {success ? (
        <div className="grid gap-4">
          <Alert tone="success" dark={dark} title={i18n._(mode === 'login' ? 'preview.signInDone' : 'preview.registered')} />
          <ButtonControl appearance={{ dark, border, radius, size: 'md', variant: 'subtle' }} label={i18n._('preview.return')}
            onClick={() => setSuccess(false)} />
        </div>
      ) : (
        <AuthForm mode={mode} profile={profile} dark={dark} buttonPosition={settings.full ? 'full' : settings.position} submit={async () => {
          if (settings.failure) throw new IAMError(503)
          setSuccess(true)
        }} />
      )}
    </AuthPage>
  )
}

// Keep language changes in the preview independent of the global Storybook decorator.
function Entry({ mode }: { mode: Mode }) {
  const [i18n] = useState(() => createI18n(navigator.languages))
  return <I18nProvider i18n={i18n}><Example key={mode} mode={mode} /></I18nProvider>
}

const meta = { title: 'Workspace/Auth', component: Entry } satisfies Meta<typeof Entry>
export default meta
type Story = StoryObj<typeof meta>
export const Login: Story = { args: { mode: 'login' } }
export const Registration: Story = { args: { mode: 'setup' } }
export const Invitation: Story = { args: { mode: 'invitation' } }
