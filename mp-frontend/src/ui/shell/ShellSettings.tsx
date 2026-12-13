import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import { IconAdjustments, IconCheck, IconCopy, IconRefresh } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import en from '../../../resources/i18n/en/shell-settings.json'
import ru from '../../../resources/i18n/ru/shell-settings.json'
import { ButtonControl } from '../ActionControls'
import { FloatingPreviewPanel } from '../FloatingPreviewPanel'
import { Hint } from '../Hint'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { TonePicker } from '../TonePicker'
import { NumberControl, SwitchControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { buttonPalettes, initialThemes, themeVariables } from '../order-theme'
import { primitiveMessages } from '../primitive-preview'
import { changeSize, initialShell, sizeBounds, type ShellSettingsValue } from './shell-theme'

const messages = {
  en: { ...primitiveMessages.en, ...en },
  ru: { ...primitiveMessages.ru, ...ru satisfies typeof en },
}

const groups = [
  {
    label: 'sections',
    sizes: ['rail', 'railButton', 'railIcon', 'railGap'],
    colors: ['railBg', 'railText', 'railHover', 'railActive', 'railSelected'],
  },
  {
    label: 'sidebar',
    sizes: ['menu', 'compact', 'menuButton', 'menuIcon', 'menuGap', 'searchHeight', 'logo'],
    colors: ['menuBg', 'menuText', 'menuHover', 'menuActive', 'menuSelected', 'logo', 'search', 'searchText'],
  },
  {
    label: 'topbar',
    sizes: ['header', 'headerButton', 'headerIcon', 'headerGutter', 'border'],
    colors: ['headerBg', 'headerText', 'headerHover'],
  },
  {
    label: 'popups',
    sizes: ['searchWidth', 'searchMaxHeight', 'popupWidth'],
    colors: [],
  },
  {
    label: 'workspace',
    sizes: ['gutter'],
    colors: ['page', 'surface', 'text', 'muted', 'divider', 'accent'],
  },
] as const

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
  const [copy, setCopy] = useState<{ text: string; result: 'copied' | 'manual' }>()
  const i18n = useMemo(() => setupI18n({ locale, messages }), [locale])
  const t = (id: keyof typeof messages.en) => i18n._(id)
  const mode = dark ? 'dark' : 'light'
  const { border, radius } = defaultAppearance
  const action = { dark, border, radius }
  const compact = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const text = JSON.stringify(value, null, 2)
  const result = copy?.text === text ? copy.result : undefined

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(text)
      setCopy({ text, result: 'copied' })
    } catch {
      setCopy({ text, result: 'manual' })
    }
  }

  const toolbar = <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />

  // Keep the editor usable even when the preview has matching text and background colors.
  const editor = { ...themeVariables(initialThemes[mode], dark), colorScheme: mode, '--color-accent': 'var(--color-blue-500)' }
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
                {(['sizes', 'colors'] as const).map(tab => (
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
            <Tabs.Panel value="sizes" className="min-h-0 flex-1 overflow-auto overscroll-contain px-3 pb-3">
              {groups.map(group => (
                <fieldset key={group.label} className="min-w-0">
                  <legend className="pt-3 pb-1 font-semibold">{t(group.label)}</legend>
                  {group.sizes.map(key => {
                    const label = t(`size.${key}`)
                    const bounds = sizeBounds(key, value.sizes)
                    function resize(next: number | null) {
                      if (next !== null) onChange({ ...value, sizes: changeSize(value.sizes, key, next) })
                    }
                    return (
                      <div key={key} className="grid grid-cols-[1fr_6rem] items-center gap-3 border-t border-current/10 py-1 sm:grid-cols-[11rem_1fr_6rem]">
                        <span>{label}</span>
                        <input type="range" aria-label={label} {...bounds} value={value.sizes[key]}
                          onChange={event => resize(event.target.valueAsNumber)}
                          className="hidden min-w-0 cursor-pointer accent-blue-600 sm:block" />
                        <NumberControl appearance={compact} label={label} {...bounds} value={value.sizes[key]}
                          increase={t('increaseMetric') + ' ' + label} decrease={t('decreaseMetric') + ' ' + label}
                          onValueChange={resize} />
                      </div>
                    )
                  })}
                </fieldset>
              ))}
            </Tabs.Panel>
            <Tabs.Panel value="colors" className="min-h-0 flex-1 overflow-auto overscroll-contain px-3 pb-3">
              {groups.filter(group => group.colors.length).map(group => (
                <fieldset key={group.label} className="min-w-0 divide-y divide-current/10">
                  <legend className="pt-3 font-semibold">{t(group.label)}</legend>
                  {group.colors.map(key => (
                    <TonePicker key={key} label={t(`color.${key}`)} paletteLabel={t('palette')}
                      palettes={buttonPalettes} tone={value.colors[mode][key]} onChange={tone => onChange({
                        ...value, colors: { ...value.colors, [mode]: { ...value.colors[mode], [key]: tone } },
                      })} />
                  ))}
                </fieldset>
              ))}
            </Tabs.Panel>
          </Tabs.Root>
          {result === 'manual' && (
            <label className="shrink-0 px-3 text-xs">{t('manual')}
              <textarea readOnly value={text} rows={2} onFocus={event => event.target.select()}
                className="block w-full rounded border p-1 font-mono select-text" />
            </label>
          )}
          <footer className="flex shrink-0 flex-wrap justify-between gap-1 border-t border-current/10 p-2">
            <ButtonControl label={t('reset')} leading={<IconRefresh />} appearance={{ ...action, variant: 'ghost', tone: 'content' }}
              onClick={() => { onChange(initialShell); setCopy(undefined) }} />
            <ButtonControl label={t(result === 'copied' ? 'copied' : 'copyAll')}
              leading={result === 'copied' ? <IconCheck /> : <IconCopy />}
              appearance={{ ...action, variant: 'solid', tone: 'accent' }} onClick={copyAll} />
          </footer>
        </FloatingPreviewPanel>
      )}
    </div>
  )
}
