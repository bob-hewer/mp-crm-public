import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { IconDeviceDesktop, IconMoon, IconSun } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import flags from 'react-phone-number-input/flags'
import { choiceCapsule, tabFill, tabSlide } from './tab-appearance'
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
function ChoiceBar<T extends string>({ label, value, options, onChange }: {
  label: string
  value: T
  options: readonly Option<T>[]
  onChange: (value: T) => void
}) {
  // Only the selected option takes extra space for a caption. The remaining
  // buttons are squares, so the pill tracks changes in text and theme sizes.
  const index = options.findIndex(option => option.value === value)
  return (
    <RadioGroup<T> aria-label={label} value={value} onValueChange={onChange}
      className={`relative inline-flex min-w-0 items-center text-sm font-medium text-(color:--shell-tab-text)
        [--choice-size:calc(var(--shell-tab-height,40px)-12px)] ${choiceCapsule}`}>
      <span aria-hidden className={`pointer-events-none absolute start-[3px] h-(--choice-size) rounded-full ${tabFill} ${tabSlide}`}
        style={{ width: `calc(100% - 6px - ${options.length - 1} * var(--choice-size))`,
          translate: `calc(${index} * var(--choice-size))` }} />
      {options.map(option => (
        <Radio.Root key={option.value} nativeButton render={<button type="button" />}
          value={option.value} lang={option.lang} aria-label={option.label}
          className="relative inline-flex h-(--choice-size) min-w-(--choice-size) cursor-pointer items-center rounded-full
            data-checked:pe-(--shell-tab-padding) data-checked:text-(color:--shell-tab-selected)
            not-data-checked:hover:bg-(--shell-tab-hover) focus-visible:outline-accent">
          <span aria-hidden className="grid w-(--choice-size) shrink-0 place-items-center [&_svg]:w-(--shell-tab-icon)">{option.content}</span>
          {option.value === value && <span className="truncate">{option.label}</span>}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}

type Option<T> = { value: T; label: string; content: ReactNode; lang?: InterfaceLocale }

export function InterfaceSettings(settings: Settings) {
  const { locale, dark, onLocaleChange } = settings
  const t = useLabels(locale)
  const { RU, GB } = flags
  return (
    <div className="flex flex-wrap items-center gap-2">
      {settings.only !== 'locale' && <>
        <ChoiceBar<InterfaceMode> label={t('themeChoice')} value={settings.mode ?? (dark ? 'dark' : 'light')}
          onChange={mode => settings.mode ? settings.onModeChange(mode) : settings.onDarkChange(mode === 'dark')}
          options={[
            { value: 'light', label: t('light'), content: <IconSun aria-hidden className="size-icon-sm" /> },
            { value: 'dark', label: t('dark'), content: <IconMoon aria-hidden className="size-icon-sm" /> },
            ...(settings.mode ? [{ value: 'system' as const, label: t('systemTheme'), content: <IconDeviceDesktop aria-hidden className="size-icon-sm" /> }] : []),
          ]} />
        {settings.renderReset?.('mode', t('themeChoice'))}
      </>}
      {settings.only !== 'mode' && <>
        <ChoiceBar<InterfaceLocale> label={t('languageChoice')} value={locale} onChange={onLocaleChange}
          options={[
            { value: 'ru', lang: 'ru', label: t('russian'), content: RU ? <RU title="" /> : t('ruShort') },
            { value: 'en', lang: 'en', label: t('english'), content: GB ? <GB title="" /> : t('enShort') },
          ]} />
        {settings.renderReset?.('locale', t('languageChoice'))}
      </>}
    </div>
  )
}
