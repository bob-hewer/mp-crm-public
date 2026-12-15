import { useRef } from 'react'
import { buttonTone } from './button-preview'
import { InputControl } from './ActionControls'
import { ComboboxControl, SelectControl } from './ChoiceControls'
import { ControlPortalContext } from './control-portal'
import { defaultAppearance } from './control-appearance'
import { MonacoInput } from './MonacoInput'
import { Tag, primaryTagVariants, type TagShape } from './Tag'
import type { Labels } from './primitive-preview'
import type { Tone } from './order-theme'

type Props = { t: Labels; dark: boolean; avatar: boolean }

function Samples({ t, dark, avatar, shape, variant }: Props & {
  shape: TagShape
  variant: typeof primaryTagVariants[number]
}) {
  const appearance = { ...defaultAppearance, dark }
  const label = `${t(shape)} · ${variant}`
  const palettes: Record<string, Tone['palette']> = {
    [t('tagSample')]: 'blue', [t('tagPartner')]: 'emerald',
    [t('tagVendor')]: 'violet', [t('tagContractor')]: 'orange',
  }
  const items = Object.keys(palettes)
  function tag(value: string) {
    const palette = palettes[value]
    return (
      <Tag shape={shape} label={value} avatar={avatar ? { initials: t('tagInitials') } : undefined}
        appearance={{ variant, dark, tone: buttonTone(dark, palette), border: { line: 'solid' } }} />
    )
  }
  const input = { appearance, startContent: tag(items[0]), defaultValue: t('person') }
  const choice = { appearance, items, renderItem: tag, defaultValue: items[0], emptyLabel: t('empty') }
  return (
    <tr className="border-t-rule border-divider">
      <th scope="row" className="sticky left-0 z-1 whitespace-nowrap bg-surface px-4 text-start text-sm font-medium">
        {t(shape)} <span className="font-mono text-xs text-muted">{variant}</span>
      </th>
      <td className="min-w-72 px-3 py-2"><InputControl label={`${t('input')} · ${label}`} {...input} /></td>
      <td className="min-w-72 px-3 py-2"><MonacoInput label={`${t('monaco')} · ${label}`} singleLine {...input} /></td>
      <td className="min-w-52 px-3 py-2"><SelectControl label={`${t('select')} · ${label}`} {...choice} /></td>
      <td className="min-w-52 px-3 py-2"><ComboboxControl label={`${t('combo')} · ${label}`} {...choice} /></td>
    </tr>
  )
}

export function TagExamples({ t, dark, avatar }: Props) {
  const portal = useRef<HTMLDivElement>(null)
  return (
    <ControlPortalContext.Provider value={portal}>
      <section className="grid min-w-0 gap-3">
        <h2 className="text-lg font-semibold">{t('tagExamples')}</h2>
        <div className="overflow-auto rounded-lg border-card border-outline bg-surface">
          <table className="w-full text-start" aria-label={t('tagExamples')}>
            <thead>
              <tr className="text-sm text-muted">
                <th scope="col" className="sticky left-0 z-1 bg-surface px-4 text-start font-semibold">{t('buttonVariant')}</th>
                {(['input', 'monaco', 'select', 'combo'] as const).map(key =>
                  <th key={key} scope="col" className="px-3 py-3 text-start font-semibold">{t(key)}</th>)}
              </tr>
            </thead>
            <tbody>
              {(['pill', 'badge'] as const).map(shape => primaryTagVariants.map(variant =>
                <Samples key={shape + variant} {...{ t, dark, avatar, shape, variant }} />))}
            </tbody>
          </table>
        </div>
      </section>
      <div ref={portal} />
    </ControlPortalContext.Provider>
  )
}
