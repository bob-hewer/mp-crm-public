import { IconPlus, IconTrash } from '@tabler/icons-react'
import { buttonTone, radii } from './button-preview'
import { borderStyles } from './control-appearance'
import { controlSizes } from './control-size'
import { FloatingPreviewPanel } from './FloatingPreviewPanel'
import { buttonPalettes, widths } from './order-theme'
import { panels, segmentVariants, segmentKinds, type Labels, type Options, type Panel, type Segment } from './primitive-preview'
import { TonePicker } from './TonePicker'

type Editor = { t: Labels; options: Options; change: (patch: Partial<Options>) => void }
const field = 'min-w-0 cursor-pointer rounded-md border border-current/20 bg-transparent px-2 py-1.5 text-sm font-medium'

export function PickOne<T extends string>({ label, value, items, display, select }: {
  label: string
  value: T
  items: readonly T[]
  display?: (value: T) => string
  select: (value: T) => void
}) {
  return (
    <label className="grid min-w-0 gap-1 text-xs">{label}
      <select className={field} value={value} onChange={event => select(event.target.value as T)}>
        {items.map(item => <option key={item} value={item}>{display ? display(item) : item}</option>)}
      </select>
    </label>
  )
}

export function CommonSettings({ t, options, change }: Editor) {
  return (
    <>
      <PickOne label={t('size')} items={controlSizes} value={options.size} select={size => change({ size })} />
      <PickOne label={t('controlFont')} items={['auto', ...controlSizes]} value={options.font}
        display={item => item === 'auto' ? t('auto') : item} select={font => change({ font })} />
      <PickOne label={t('radius')} items={radii} value={options.radius}
        display={item => item.replace('rounded-', '')} select={radius => change({ radius })} />
      <label className="grid gap-1 text-xs">{t('borderWidth')}
        <select className={field} value={options.border.width ?? 'auto'} onChange={event => {
          const width = widths.find(item => String(item) === event.target.value)
          change({ border: { ...options.border, width } })
        }}>
          <option value="auto">{t('auto')}</option>
          {widths.map(width => <option key={width}>{width}</option>)}
        </select>
      </label>
    </>
  )
}

function FrameSettings({ t, options: { border }, change, dark }: Editor & { dark: boolean }) {
  function set(patch: Partial<Options['border']>) {
    change({ border: { ...border, ...patch } })
  }
  return (
    <>
      <PickOne label={t('line')} value={border.line} items={borderStyles} display={t} select={line => set({ line })} />
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={Boolean(border.tone)}
          onChange={event => set({ tone: event.target.checked ? buttonTone(dark) : undefined })} />
        {t('custom')}
      </label>
      {border.tone && <TonePicker tone={border.tone} palettes={buttonPalettes}
        label={t('stroke')} paletteLabel={t('palette')} onChange={tone => set({ tone })} />}
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={border.alpha === undefined}
          onChange={event => set({ alpha: event.target.checked ? undefined : 100 })} />
        {t('opacity')} · {t('auto')}
      </label>
      <label className="flex items-center gap-2">{t('opacity')}
        <input type="range" min={0} max={100} disabled={border.alpha === undefined} value={border.alpha ?? 100}
          onChange={event => set({ alpha: event.target.valueAsNumber })} />
        <span>{border.alpha ?? t('auto')}</span>
      </label>
    </>
  )
}

function Segments({ options: { segments, segmentBorders }, change, t, dark }: Editor & { dark: boolean }) {
  function replace(index: number, patch: Partial<Segment>) {
    change({ segments: segments.map((item, i) => i === index ? { ...item, ...patch } : item) })
  }
  return (
    <>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={segmentBorders} onChange={event => change({ segmentBorders: event.target.checked })} />
        {t('segmentBorders')}
      </label>
      <p className="text-xs">{t('groupHint')}</p>
      {segments.map(({ kind, variant, tone }, index) => (
        <div key={index} className="grid grid-cols-[1fr_1fr_1fr_auto] items-end gap-2">
          <PickOne label={`${t('segment')} ${index + 1}`} items={segmentKinds} value={kind} display={t}
            select={value => replace(index, { kind: value, variant: segmentVariants(value).includes(variant) ? variant : 'row' })} />
          <PickOne label={`${t('buttonVariant')} ${index + 1}`} items={segmentVariants(kind)}
            value={variant} select={value => replace(index, { variant: value })} display={item => item === 'row' ? t('row') : item} />
          <PickOne label={`${t('color')} ${index + 1}`} items={['group', 'accent', 'custom'] as const}
            value={typeof tone === 'object' ? 'custom' : tone === 'accent' ? 'accent' : 'group'}
            select={value => replace(index, {
              tone: value === 'group' ? undefined : value === 'accent' ? 'accent' : buttonTone(dark, 'teal'),
            })} display={t} />
          <button className="cursor-pointer rounded p-2 hover:bg-current/10 disabled:opacity-30" disabled={segments.length === 1}
            aria-label={`${t('removeSegment')} ${index + 1}`} onClick={() => change({ segments: segments.filter((_, i) => i !== index) })}>
            <IconTrash className="size-4" />
          </button>
          {typeof tone === 'object' && <div className="col-span-full">
            <TonePicker label={t('color')} paletteLabel={t('palette')} palettes={buttonPalettes}
              tone={tone} onChange={value => replace(index, { tone: value })} />
          </div>}
        </div>
      ))}
      <button className="flex cursor-pointer items-center justify-center gap-2 rounded-md border border-current/20 py-2"
        onClick={() => change({ segments: [...segments, { kind: 'button', variant: 'row' }] })}>
        <IconPlus className="size-4" />{t('addSegment')}
      </button>
    </>
  )
}

export function PrimitiveSettings({ panel, show, close, dark, ...editor }: Editor & {
  panel: Panel
  show: (panel: Panel) => void
  close: () => void
  dark: boolean
}) {
  const { t, options, change } = editor
  function flag(key: 'left' | 'right' | 'iconOnly' | 'leading' | 'trailing' | 'leadingAction' | 'trailingAction', label: string) {
    return <label className="flex items-center gap-2">
      <input type="checkbox" checked={options[key]} onChange={event => change({ [key]: event.target.checked })} />
      {label}
    </label>
  }
  return (
    <FloatingPreviewPanel compact dark={dark} close={close} t={t}
      toolbar={<select className={field} aria-label={t('options')} value={panel} onChange={event => show(event.target.value as Panel)}>
        {panels.map(item => <option key={item} value={item}>{t(item)}</option>)}
      </select>}>
      <div className="grid min-h-0 gap-3 overflow-auto overscroll-contain p-4 text-sm">
        {panel === 'frame' && <FrameSettings dark={dark} {...editor} />}
        {panel === 'button' && <>
          <PickOne label={t('color')} value={options.buttonTone} items={['content', 'accent'] as const}
            display={tone => t(tone === 'content' ? 'neutral' : 'accent')} select={buttonTone => change({ buttonTone })} />
          <div className="grid grid-cols-2 gap-3">
            {flag('left', t('leftIcon'))}{flag('right', t('rightIcon'))}
          </div>
          {flag('iconOnly', t('iconOnly'))}
          <PickOne label={t('loading')} value={options.loading} items={['off', 'left', 'right', 'both'] as const}
            display={t} select={loading => change({ loading })} />
          <PickOne label={t('iconSize')} value={options.icon} items={['auto', ...controlSizes]}
            display={item => item === 'auto' ? t('auto') : item} select={icon => change({ icon })} />
        </>}
        {panel === 'input' && <div className="grid grid-cols-2 gap-3">
          {flag('leading', t('leftIcon'))}{flag('trailing', t('rightIcon'))}
          {flag('leadingAction', t('leftAction'))}{flag('trailingAction', t('rightAction'))}
        </div>}
        {(panel === 'select' || panel === 'combo') && (
          <PickOne label={t('arrow')} value={options[panel]} items={['auto', 'none', ...controlSizes]}
            display={item => item === 'auto' || item === 'none' ? t(item) : item}
            select={item => change({ [panel]: item })} />
        )}
        {panel === 'group' && <Segments dark={dark} {...editor} />}
      </div>
    </FloatingPreviewPanel>
  )
}
