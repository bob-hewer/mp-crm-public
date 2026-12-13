import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { IconMoon, IconSun } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { Hint } from './Hint'
import { useLabels } from './primitive-preview'

export type InterfaceLocale = 'ru' | 'en'
type Settings = {
  locale: InterfaceLocale
  dark: boolean
  onLocaleChange: (locale: InterfaceLocale) => void
  onDarkChange: (dark: boolean) => void
}

// The slider lives behind both targets. Arrow keys and Tab follow Base UI's radio semantics.
function Pair<T extends string>({ label, value, options, onChange, dark }: {
  dark: boolean
  label: string
  value: T
  options: readonly [Option<T>, Option<T>]
  onChange: (value: T) => void
}) {
  const thumb = dark ? 'bg-accent/75' : 'bg-surface'
  const selected = dark ? 'data-checked:text-content' : 'data-checked:text-accent'
  return (
    <RadioGroup<T> aria-label={label} value={value} onValueChange={onChange}
      className="relative inline-grid grid-cols-2 rounded-full bg-neutral-ink/8 p-0.5 inset-ring inset-ring-neutral-ink/10">
      <span aria-hidden className="pointer-events-none absolute inset-0.5">
        <span className={`block h-full w-1/2 rounded-full shadow-sm motion-safe:transition-transform motion-safe:duration-200 ${thumb} ${value === options[1].value ? 'translate-x-full' : ''}`} />
      </span>
      {options.map(option => (
        <Hint key={option.value} content={option.label} trigger={
          <Radio.Root nativeButton render={<button type="button" />}
            value={option.value} aria-label={option.label}
            className={`relative grid h-control-sm w-10 cursor-pointer place-items-center rounded-full text-xs font-semibold
              text-muted transition-colors hover:text-content ${selected} focus-visible:outline-accent`}>
            {option.content}
          </Radio.Root>
        } />
      ))}
    </RadioGroup>
  )
}

type Option<T> = { value: T; label: string; content: ReactNode }

export function InterfaceSettings({ locale, dark, onLocaleChange, onDarkChange }: Settings) {
  const t = useLabels(locale)
  return (
    <div className="flex items-center gap-2">
      <Pair dark={dark} label={t('themeChoice')} value={dark ? 'dark' : 'light'} onChange={mode => onDarkChange(mode === 'dark')}
        options={[
          { value: 'light', label: t('light'), content: <IconSun aria-hidden className="size-icon-sm" /> },
          { value: 'dark', label: t('dark'), content: <IconMoon aria-hidden className="size-icon-sm" /> },
        ]} />
      <Pair<InterfaceLocale> dark={dark} label={t('languageChoice')} value={locale} onChange={onLocaleChange}
        options={[
          { value: 'ru', label: t('russian'), content: <span lang="ru">{t('ruShort')}</span> },
          { value: 'en', label: t('english'), content: <span lang="en">{t('enShort')}</span> },
        ]} />
    </div>
  )
}
