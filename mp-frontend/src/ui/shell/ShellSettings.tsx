import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import { IconAdjustments } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import en from '../../../resources/i18n/en/shell-settings.json'
import ru from '../../../resources/i18n/ru/shell-settings.json'
import { ButtonControl } from '../ActionControls'
import { FloatingPreviewPanel, PreviewActions, PreviewSizeRow } from '../FloatingPreviewPanel'
import { Hint } from '../Hint'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { SwitchControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { initialThemes, themeVariables } from '../order-theme'
import { primitiveMessages } from '../primitive-preview'
import { ShellColorRow, ShellPalettes } from './ShellPalettes'
import { changeSize, exportShell, groupsByTab, initialShell, shellColors, sizeBounds, type ShellSettingsValue } from './shell-theme'

const messages = {
  en: { ...primitiveMessages.en, ...en },
  ru: { ...primitiveMessages.ru, ...ru satisfies typeof en },
}

const tabs = ['sizes', 'colors'] as const
type Props = {
  value: ShellSettingsValue
  onChange: (value: ShellSettingsValue) => void
  dark: boolean
  setDark: (dark: boolean) => void
  locale: InterfaceLocale
  setLocale: (locale: InterfaceLocale) => void
}

export function ShellSettings({ value, onChange, dark, setDark, locale, setLocale }: Props) {
  const [panel, setPanel] = useState<'open' | 'closed'>()
  const i18n = useMemo(() => setupI18n({ locale, messages }), [locale])
  const t = (id: keyof typeof messages.en) => i18n._(id)
  const mode = dark ? 'dark' : 'light'
  const { border, radius } = defaultAppearance
  const action = { dark, border, radius }
  const compact = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const colors = shellColors(value, mode)

  function sizeRow(key: keyof ShellSettingsValue['sizes']) {
    return <PreviewSizeRow key={key} t={t} dark={dark} label={t(`size.${key}`)}
      bounds={sizeBounds(key, value.sizes)} value={value.sizes[key]}
      change={next => onChange({ ...value, sizes: changeSize(value.sizes, key, next) })} />
  }

  function colorRow(key: keyof typeof colors) {
    return (
      <ShellColorRow key={key} t={t} label={t(`color.${key}`)} tone={colors[key]}
        onChange={tone => onChange({
          ...value, colors: { ...value.colors, [mode]: { ...value.colors[mode], [key]: tone } },
        })} />
    )
  }

  const toolbar = <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />

  // Keep the editor usable even when the preview has matching text and background colors.
  const editor = {
    ...themeVariables(initialThemes[mode], dark), colorScheme: mode, '--color-accent': 'var(--color-blue-500)',
    '--color-control-accent': 'initial', '--color-control-bg': 'initial', '--color-control-ink': 'initial',
    '--color-control-hover': 'initial', '--color-control-raised': 'initial',
  }
  return (
    <div className="contents" style={editor} onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) setPanel('closed')
    }}>
      {panel !== 'open' ? (
        <Hint content={t('openPanel')} placement={{ side: 'left' }} trigger={
          <ButtonControl label={t('openPanel')} autoFocus={panel === 'closed'} iconOnly leading={<IconAdjustments />}
            appearance={{ ...action, variant: 'outline', tone: 'content', size: 'lg' }}
            className="fixed end-4 bottom-4 z-10 shadow-md" onClick={() => setPanel('open')} />
        } />
      ) : (
        <FloatingPreviewPanel t={t} dark={dark} close={() => setPanel('closed')} toolbar={toolbar}>
          <Tabs.Root defaultValue="sizes" className="flex min-h-0 flex-1 flex-col text-xs">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-current/10 p-2">
              <Tabs.List aria-label={t('settingsTitle')} activateOnFocus className="flex gap-1">
                {tabs.map(tab => (
                  <Tabs.Tab key={tab} value={tab} autoFocus={tab === 'sizes'}
                    className="cursor-pointer rounded-md px-2 py-1.5 font-medium hover:bg-current/10 data-active:bg-blue-700 data-active:text-white">
                    {t(tab)}
                  </Tabs.Tab>
                ))}
              </Tabs.List>
              <div>
                <SwitchControl label={t('updates')} checked={value.updates} appearance={{ ...compact, variant: 'none' }}
                  onCheckedChange={updates => onChange({ ...value, updates })} />
              </div>
            </div>
            {tabs.map(tab => (
              <Tabs.Panel key={tab} value={tab} className="min-h-0 flex-1 overflow-auto overscroll-contain px-3 pb-3">
                {tab === 'colors' && (
                  <ShellPalettes t={t} value={value.roles[mode]}
                    onChange={roles => onChange({ ...value, roles: { ...value.roles, [mode]: roles } })} />
                )}
                <Tabs.Root defaultValue="sections">
                  <Tabs.List aria-label={t(tab)} className="sticky top-0 z-10 flex flex-wrap gap-1 bg-surface py-2">
                    {groupsByTab[tab].map(group => (
                      <Tabs.Tab key={group.label} value={group.label}
                        className="cursor-pointer rounded-md px-2 py-1.5 font-semibold hover:bg-elevated data-active:bg-accent/15">
                        {t(`group.${group.label}`)}
                      </Tabs.Tab>
                    ))}
                  </Tabs.List>
                  {groupsByTab[tab].map(group => (
                    <Tabs.Panel key={group.label} value={group.label} className="min-w-0 divide-y divide-current/10">
                      {tab === 'sizes' ? group.sizes.map(sizeRow) : group.colors.map(colorRow)}
                    </Tabs.Panel>
                  ))}
                </Tabs.Root>
              </Tabs.Panel>
            ))}
          </Tabs.Root>
          <PreviewActions t={t} dark={dark} text={exportShell(value)} reset={() => onChange(initialShell)} />
        </FloatingPreviewPanel>
      )}
    </div>
  )
}
