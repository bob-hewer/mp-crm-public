import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { IconDeviceDesktop, IconMoon, IconSun } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { Hint } from './Hint'
import { useLabels } from './primitive-preview'

export type InterfaceLocale = 'ru' | 'en'
export type InterfaceMode = 'light' | 'dark' | 'system'
type Settings = {
  locale: InterfaceLocale
  dark: boolean
  onLocaleChange: (locale: InterfaceLocale) => void
  only?: 'mode' | 'locale'
  renderReset?: (key: 'locale' | 'mode', label: string) => ReactNode
} & (
  | { mode?: never; onDarkChange: (dark: boolean) => void }
  | { mode: InterfaceMode; onModeChange: (mode: InterfaceMode) => void }
)

// The slider lives behind the options. Arrow keys and Tab follow Base UI's radio semantics.
function ChoiceBar<T extends string>({ label, value, options, onChange, dark }: {
  dark: boolean
  label: string
  value: T
  options: readonly Option<T>[]
  onChange: (value: T) => void
}) {
  const track = options.length === 3 ? 'grid-cols-3' : 'grid-cols-2'
  const width = options.length === 3 ? 'w-1/3' : 'w-1/2'
  const offset = value === options[2]?.value ? 'translate-x-[200%]' : value === options[1].value ? 'translate-x-full' : ''
  const thumb = dark ? 'bg-accent/75' : 'bg-accent/10'
  const selected = dark ? 'data-checked:text-content' : 'data-checked:text-accent'
  return (
    <RadioGroup<T> aria-label={label} value={value} onValueChange={onChange}
      className={`relative inline-grid w-fit ${track} rounded-full bg-[color:var(--choice-track,var(--color-surface))] p-0.5`}>
      <span aria-hidden className="pointer-events-none absolute inset-0.5">
        <span className={`block h-full ${width} rounded-full shadow-sm motion-safe:transition-transform motion-safe:duration-200 ${thumb} ${offset}`} />
      </span>
      {options.map(option => (
        <Hint key={option.value} content={option.label} trigger={
          <Radio.Root nativeButton render={<button type="button" />}
            value={option.value} aria-label={option.label}
            className={`relative grid h-control-sm min-w-control-sm cursor-pointer place-items-center rounded-full text-xs font-semibold
              text-muted transition-colors hover:text-content ${selected} focus-visible:outline-accent`}>
            {option.content}
          </Radio.Root>
        } />
      ))}
    </RadioGroup>
  )
}

type Option<T> = { value: T; label: string; content: ReactNode }

export function InterfaceSettings(settings: Settings) {
  const { locale, dark, onLocaleChange } = settings
  const t = useLabels(locale)
  return (
    <div className="flex flex-wrap items-center gap-2">
      {settings.only !== 'locale' && <>
        <ChoiceBar<InterfaceMode> dark={dark} label={t('themeChoice')} value={settings.mode ?? (dark ? 'dark' : 'light')}
          onChange={mode => settings.mode ? settings.onModeChange(mode) : settings.onDarkChange(mode === 'dark')}
          options={[
            { value: 'light', label: t('light'), content: <IconSun aria-hidden className="size-icon-sm" /> },
            { value: 'dark', label: t('dark'), content: <IconMoon aria-hidden className="size-icon-sm" /> },
            ...(settings.mode ? [{ value: 'system' as const, label: t('systemTheme'), content: <IconDeviceDesktop aria-hidden className="size-icon-sm" /> }] : []),
          ]} />
        {settings.renderReset?.('mode', t('themeChoice'))}
      </>}
      {settings.only !== 'mode' && <>
        <ChoiceBar<InterfaceLocale> dark={dark} label={t('languageChoice')} value={locale} onChange={onLocaleChange}
          options={[
            { value: 'ru', label: t('russian'), content: <span lang="ru">{t('ruShort')}</span> },
            { value: 'en', label: t('english'), content: <span lang="en">{t('enShort')}</span> },
          ]} />
        {settings.renderReset?.('locale', t('languageChoice'))}
      </>}
    </div>
  )
}
