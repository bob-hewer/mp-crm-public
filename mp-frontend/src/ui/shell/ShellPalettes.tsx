import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { IconCheck } from '@tabler/icons-react'
import type en from '../../../resources/i18n/en/shell-settings.json'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Hint } from '../Hint'
import { ToneRow } from '../TonePicker'
import { buttonPalettes, chromatic, color, palettes, themePalettes, type Tone } from '../order-theme'
import { colorRoles, type ColorRole, type RolePalettes, type ShellTone } from './shell-theme'

type Labels = (id: keyof typeof en) => string

export function PaletteChoice<P extends Tone['palette']>({ label, description, choices, value, onChange, neutral }: {
  label: string
  description: string
  choices: readonly P[]
  value: P
  onChange: (palette: P) => void
  neutral?: boolean
}) {
  return (
    <div className="@container min-w-0 space-y-1.5 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-sm font-bold">{label}</span>
        <span className="font-mono">{value}</span>
        <span className="text-muted">{description}</span>
      </div>
      <RadioGroup<P> aria-label={label} value={value} onValueChange={onChange}
        className={neutral ? 'grid grid-cols-3 gap-1 @lg:grid-cols-9' : 'grid grid-cols-6 gap-1 @xs:grid-cols-9 @lg:grid-cols-18'}>
        {choices.map(palette => (
          <Hint key={palette} content={palette} trigger={
            <Radio.Root nativeButton render={<button type="button" />} value={palette} aria-label={palette}
              className="grid min-w-0 cursor-pointer place-items-center gap-1 p-0.5 text-xs focus-visible:outline-1 focus-visible:outline-current">
              {neutral ? <>
                <span className="relative flex h-5 w-full overflow-hidden rounded-sm">
                  {(['200', '500', '800'] as const).map(shade => (
                    <span key={shade} className="flex-1" style={{ backgroundColor: color({ palette, shade }) }} />
                  ))}
                  <Radio.Indicator className="absolute inset-0 m-auto grid size-3 place-items-center rounded-full bg-white text-black">
                    <IconCheck aria-hidden className="size-2.5" stroke={3} />
                  </Radio.Indicator>
                </span>
                <span className="max-w-full truncate">{palette}</span>
              </> : (
                <span className="grid aspect-square w-full place-items-center rounded-sm" style={{ backgroundColor: color({ palette, shade: '500' }) }}>
                  <Radio.Indicator className="grid size-3 place-items-center rounded-full bg-white text-black">
                    <IconCheck aria-hidden className="size-2.5" stroke={3} />
                  </Radio.Indicator>
                </span>
              )}
            </Radio.Root>
          } />
        ))}
      </RadioGroup>
    </div>
  )
}

export function ShellPalettes({ t, value, onChange }: {
  t: Labels
  value: RolePalettes
  onChange: (next: RolePalettes) => void
}) {
  return (
    <div className="min-w-0 divide-y divide-current/10 border-b border-current/10 pb-2">
      <PaletteChoice label={t('role.neutral')} description={t('usage.neutral')} choices={palettes} neutral
        value={value.neutral} onChange={neutral => onChange({ ...value, neutral })} />
      {(['primary', 'secondary'] as const).map(role => (
        <PaletteChoice key={role} label={t(`role.${role}`)} description={t(`usage.${role}`)} choices={themePalettes}
          value={value[role]} onChange={palette => onChange({ ...value, [role]: palette })} />
      ))}
      <details className="space-y-1 pt-2 text-muted">
        <summary className="cursor-pointer font-semibold text-content">{t('roleHelp')}</summary>
        <p>{t('bindingHint')}</p>
        <p>{t('bindingExample')}</p>
        <p>{t('bindingFixed')}</p>
        <p>{t('bindingScope')}</p>
      </details>
    </div>
  )
}

export function ShellColorRow({ t, label, tone, onChange }: {
  t: Labels
  label: string
  tone: Tone & { role?: ColorRole }
  onChange: (tone: ShellTone) => void
}) {
  const { shade, role } = tone
  // Prefix aliases so the Neutral role and Tailwind's literal neutral palette stay distinct.
  function choose(source: string) {
    const next = colorRoles.find(key => 'role.' + key === source)
    if (next) return onChange({ role: next, shade })
    const palette = buttonPalettes.find(key => key === source)
    if (palette) onChange({ palette, shade })
  }
  return (
    <ToneRow label={label} tone={tone}
      onChange={next => onChange(role ? { role, shade: next.shade } : next)}>
      <Select<string> value={role ? 'role.' + role : tone.palette} onValueChange={value => { if (value) choose(value) }}>
        <SelectTrigger size="sm" aria-label={label + ' · ' + t('source')} className="max-w-full cursor-pointer">
          <SelectValue>{role ? t(`role.${role}`) : tone.palette}</SelectValue>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} className="w-max max-w-(--available-width)">
          <SelectGroup>
            <SelectLabel>{t('roles')}</SelectLabel>
            {colorRoles.map(key => <SelectItem key={key} value={'role.' + key}>{t(`role.${key}`)}</SelectItem>)}
          </SelectGroup>
          <SelectGroup>
            <SelectLabel>{t('fixedNeutrals')}</SelectLabel>
            {palettes.map(name => <SelectItem key={name} value={name}>{name}</SelectItem>)}
          </SelectGroup>
          <SelectGroup>
            <SelectLabel>{t('fixedColors')}</SelectLabel>
            {chromatic.map(name => <SelectItem key={name} value={name}>{name}</SelectItem>)}
          </SelectGroup>
        </SelectContent>
      </Select>
    </ToneRow>
  )
}
