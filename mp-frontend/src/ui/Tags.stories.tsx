import { Button } from '@base-ui/react/button'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  IconAdjustmentsHorizontal, IconArrowLeft, IconArrowRight, IconCheck, IconPin, IconStar, IconX,
} from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { FloatingPreviewPanel } from './FloatingPreviewPanel'
import { PreviewHeader, previewTool } from './PreviewHeader'
import { PickOne } from './PrimitiveSettings'
import { TagExamples } from './TagExamples'
import { Tag, tagDefaults, tagSizes, tagVariants, type TagShape, type TagVariant } from './Tag'
import { buttonTone, radii, states, type State } from './button-preview'
import { borderStyles, type ControlAppearance } from './control-appearance'
import type { CompactSize } from './control-size'
import { buttonPalettes, color, shades, widths, type ThemeTokens, type Tone } from './order-theme'
import { usePreviewTheme } from './preview-theme'
import { useLabels, type Labels } from './primitive-preview'

const shapes = ['pill', 'badge'] as const
const flags = ['leftIcon', 'rightIcon', 'leftAction', 'rightAction', 'avatar'] as const
type Row = {
  shade: Tone['shade'] | 'auto'
  radius: ControlAppearance['radius']
  line: ControlAppearance['border']['line']
  width: typeof widths[number] | 'auto'
}
type Options = Record<typeof flags[number], boolean> & Row & {
  label: string
  clickable: boolean
  size: CompactSize
  font: CompactSize | 'auto'
  icon: CompactSize | 'auto'
  state: State | 'auto'
  rows: Partial<Record<TagVariant, Partial<Row>>>
}

function defaults(t: Labels): Options {
  return {
    label: t('tagSample'), size: tagDefaults.size, font: 'auto', icon: 'auto', state: 'auto',
    shade: 'auto', radius: tagDefaults.radius, line: 'solid', width: 'auto', rows: {},
    leftIcon: false, rightIcon: false, leftAction: false, rightAction: false, avatar: false, clickable: false,
  }
}

type Editor = { t: Labels; options: Options; change: (patch: Partial<Options>) => void }
type Panel = 'allTags' | TagVariant

function Settings({ t, options, change, panel, show, dark }: Editor & {
  panel: Panel; show: (panel: Panel | null) => void; dark: boolean
}) {
  const row = panel === 'allTags' ? options : { ...options, ...options.rows[panel] }
  function edit(patch: Partial<Row>) {
    if (panel === 'allTags') change(patch)
    else change({ rows: { ...options.rows, [panel]: { ...options.rows[panel], ...patch } } })
  }
  return (
    <FloatingPreviewPanel compact dark={dark} close={() => show(null)} t={t}
      toolbar={<select className="rounded-md border border-current/20 bg-transparent p-1.5" aria-label={t('options')}
        value={panel} onChange={event => show(event.target.value as Panel)}>
        <option value="allTags">{t('allTags')}</option>
        {tagVariants.map(variant => <option key={variant}>{variant}</option>)}
      </select>}>
      <div className="grid min-h-0 gap-4 overflow-auto overscroll-contain p-4 text-sm">
        {panel === 'allTags' && <>
          <label className="grid gap-1 text-xs">{t('tagLabel')}
            <input className="rounded-md border border-current/20 bg-transparent px-2 py-1.5" value={options.label}
              onChange={event => change({ label: event.target.value })} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            {flags.map(flag => <label key={flag} className="flex items-center gap-2">
              <input type="checkbox" checked={options[flag]} onChange={event => change({ [flag]: event.target.checked })} />
              {t(flag)}
            </label>)}
            <PickOne label={t('iconSize')} items={['auto', ...tagSizes]} value={options.icon}
              display={v => v === 'auto' ? t(v) : v} select={icon => change({ icon })} />
          </div>
        </>}
        <div className="grid grid-cols-2 gap-3">
          <PickOne label={t('shade')} items={['auto', ...shades]} value={row.shade}
            display={v => v === 'auto' ? t(v) : v} select={shade => edit({ shade })} />
          <PickOne label={t('badgeRadius')} items={radii} value={row.radius}
            display={v => v.replace('rounded-', '')} select={radius => edit({ radius })} />
          <PickOne label={t('line')} items={borderStyles} value={row.line}
            display={t} select={line => edit({ line })} />
          <PickOne label={t('borderWidth')} items={['auto', ...widths.map(String)]} value={String(row.width)}
            display={v => v === 'auto' ? t('auto') : v}
            select={v => edit({ width: widths.find(w => String(w) === v) ?? 'auto' })} />
        </div>
        {panel !== 'allTags' && <Button className={previewTool} disabled={!options.rows[panel]}
          onClick={() => change({ rows: { ...options.rows, [panel]: undefined } })}>{t('inheritTags')}</Button>}
      </div>
    </FloatingPreviewPanel>
  )
}

function swatch(palette: Tone['palette'], dark: boolean): ThemeTokens {
  return { '--color-accent': color(buttonTone(dark, palette)) }
}

function Matrix({ shape, t, dark, options, show, report }: {
  shape: TagShape
  t: Labels
  dark: boolean
  options: Options
  show: (panel: Panel) => void
  report: (message: string) => void
}) {
  const name = t(shape)
  const label = options.label.trim() || t('tagSample')
  const sticky = 'sticky left-0 z-1 bg-surface px-4 text-start'
  return (
    <table aria-label={name} className="w-full whitespace-nowrap text-center">
      <thead>
        <tr>
          <th className={`${sticky} py-3 text-base font-semibold`}>{name}</th>
          {buttonPalettes.map(palette => (
            <th key={palette} scope="col" className="px-2 py-3 text-xs font-medium text-muted">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-accent" style={swatch(palette, dark)} />
                {palette}
              </span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {tagVariants.map(variant => {
          const row = { ...options, ...options.rows[variant] }
          const shade = row.shade === 'auto' ? buttonTone(dark).shade : row.shade
          return (
            <tr key={variant} className="border-t-rule border-divider">
              <th scope="row" className={sticky}>
                <Button aria-label={`${t('editRow')} ${name} ${variant}`} onClick={() => show(variant)}
                  className={`inline-flex cursor-pointer items-center gap-2 font-mono text-xs font-medium hover:text-content
                    ${options.rows[variant] ? 'text-content' : 'text-muted'}`}>
                  {variant}<IconAdjustmentsHorizontal className="size-3.5" />
                </Button>
              </th>
              {buttonPalettes.map(palette => {
                const id = `${name} · ${variant} · ${palette}-${shade}`
                return (
                  <td key={palette} className="px-2 py-2 leading-none">
                    <Tag shape={shape} label={label}
                      appearance={{
                        dark, variant, tone: { palette, shade }, radius: row.radius,
                        border: { line: row.line, width: row.width === 'auto' ? undefined : row.width },
                        size: options.size, fontSize: options.font === 'auto' ? options.size : options.font, state: options.state,
                      }}
                      avatar={options.avatar ? { initials: t('tagInitials') } : undefined}
                      iconSize={options.icon === 'auto' ? undefined : options.icon}
                      leading={options.leftIcon && <IconStar />}
                      trailing={options.rightIcon && <IconCheck />}
                      leadingAction={options.leftAction ? {
                        icon: <IconPin />, label: t('pin'), onClick: () => report(`${t('pin')} · ${id}`),
                      } : undefined}
                      trailingAction={options.rightAction ? {
                        icon: <IconX />, label: t('removeTag'), onClick: () => report(`${t('removeTag')} · ${id}`),
                      } : undefined}
                      onClick={options.clickable ? () => report(`${label} · ${id}`) : undefined} />
                  </td>
                )
              })}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function Tags({ locale: initialLocale }: { locale: 'ru' | 'en' }) {
  const [locale, setLocale] = useState(initialLocale)
  const t = useLabels(locale)
  const [options, setOptions] = useState(() => defaults(t))
  const [dark, setDark] = useState(false)
  const { style } = usePreviewTheme(dark)
  const [message, report] = useState('')
  const [panel, show] = useState<Panel | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  function change(patch: Partial<Options>) {
    setOptions(current => ({ ...current, ...patch }))
    report('')
  }

  function move(direction: number) {
    const area = scroll.current
    if (!area) return
    const frozenWidth = area.querySelector('th')?.offsetWidth ?? 0
    area.scrollBy({ left: direction * (area.clientWidth - frozenWidth), behavior: 'smooth' })
  }

  return (
    <main lang={locale} style={style}
      className={`grid min-h-dvh grid-cols-1 content-start gap-4 bg-page px-3 py-5 font-sans text-content sm:p-6 ${dark ? 'scheme-dark' : 'scheme-light'}`}>
      <PreviewHeader locale={locale} setLocale={setLocale} title={t('tags')} t={t} dark={dark} toggleTheme={() => { setDark(!dark); report('') }}
        reset={() => { change(defaults(t)); scroll.current?.scrollTo(0, 0) }} settings={options} />
      <div className="flex flex-wrap items-end gap-3 rounded-lg border-card border-outline bg-surface px-4 py-3">
        <PickOne label={t('size')} items={tagSizes} value={options.size} select={size => change({ size })} />
        <PickOne label={t('controlFont')} items={['auto', ...tagSizes]} value={options.font}
          display={v => v === 'auto' ? t(v) : v} select={font => change({ font })} />
        <PickOne label={t('buttonState')} items={['auto', ...states]} value={options.state}
          display={t} select={state => change({ state })} />
        <Button className={previewTool} onClick={() => show('allTags')}>
          <IconAdjustmentsHorizontal className="size-4" />{t('options')}
        </Button>
        <label className="flex items-center gap-2 self-center text-sm">
          <input type="checkbox" checked={options.clickable} onChange={event => change({ clickable: event.target.checked })} />
          {t('clickable')}
        </label>
        <span className="ms-auto flex items-center gap-2 self-center text-sm text-muted">
          {buttonPalettes.length} {t('palettesCount')}
          <Button className={previewTool} aria-label={t('previousColors')} onClick={() => move(-1)}><IconArrowLeft className="size-4" /></Button>
          <Button className={previewTool} aria-label={t('nextColors')} onClick={() => move(1)}><IconArrowRight className="size-4" /></Button>
        </span>
      </div>
      <div ref={scroll} className="overflow-x-auto overscroll-x-contain rounded-lg border-card border-outline bg-surface">
        {shapes.map(shape => (
          <section key={shape} className="w-max min-w-full not-first:border-t not-first:border-divider">
            <Matrix {...{ t, dark, options, shape, show, report }} />
          </section>
        ))}
      </div>
      <p role="status" className="text-sm text-muted">{message || t('tagHint')}</p>
      <TagExamples t={t} dark={dark} avatar={options.avatar} />
      {panel && <Settings {...{ t, options, change, panel, show, dark }} />}
    </main>
  )
}

const meta = { title: 'Foundations/Tags', component: Tags } satisfies Meta<typeof Tags>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
