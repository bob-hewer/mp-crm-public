import { Popover } from '@base-ui/react/popover'
import { setupI18n } from '@lingui/core'
import { useLingui } from '@lingui/react'
import { IconCheck, IconPlus, IconSearch } from '@tabler/icons-react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useContext, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import en from '../../resources/i18n/en/color-icon.json'
import ru from '../../resources/i18n/ru/color-icon.json'
import { ButtonControl, InputControl } from './ActionControls'
import { CatalogIcon, catalogIconNames } from './CatalogIcon'
import { ControlGroup, GroupSegment, useControlDisabled } from './ControlGroup'
import { Hint } from './Hint'
import { catalogColors, colorAccent } from './catalog-colors'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext, popupSurface } from './control-portal'
import { useFieldPresentation } from './field-presentation'

export { CatalogIcon, colorAccent }
export type ColorIconValue = { color?: string; icon?: string }
export type ColorIconFieldProps = ColorIconValue & {
  dark: boolean; label: string; wide?: boolean; disabled?: boolean
  marker?: 'icon' | 'dot' | 'square' | 'tinted'
  onChange: (value: ColorIconValue) => void
}

const translations = { en, ru: ru satisfies typeof en }
export function colorIconLabels(locale: string) {
  const i18n = setupI18n({ locale, messages: translations })
  return (key: keyof typeof en) => i18n._(key)
}

type Picker = { dark: boolean; value?: string; select: (next?: string) => void; t: ReturnType<typeof colorIconLabels> }
type PaletteOptions = { colors?: readonly string[]; resetLabel?: string }

function ColorSquare() {
  return <span aria-hidden className="size-full rounded-sm bg-current" />
}

function Palette({ dark, value, select, t, colors = catalogColors, resetLabel }: Picker & PaletteOptions) {
  const entries = [...new Set(colors)].filter(name => colorAccent(name))
  return <div role="group" aria-label={t('palette')} className="grid gap-0.5">
    {entries.map(name => {
      const key = catalogColors.find(color => color === name)
      return <ButtonControl key={name} label={key ? t(key) : name} aria-pressed={name === value}
        appearance={{ ...defaultAppearance, dark, tone: 'accent', variant: 'ghost', fontSize: 'sm' }}
        style={{ '--color-control-accent': colorAccent(name) } as CSSProperties}
        className="justify-start! aria-pressed:bg-current/10"
        leading={<ColorSquare />}
        trailing={name === value && <IconCheck />} onClick={() => select(name)} />
    })}
    {resetLabel && <>
      <div role="separator" className="my-1 border-t border-divider" />
      <ButtonControl label={resetLabel} className="justify-start!"
        appearance={{ ...defaultAppearance, dark, tone: 'content', variant: 'ghost', fontSize: 'sm' }}
        onClick={() => select()} />
    </>}
  </div>
}

const names = ['', ...catalogIconNames]
const cell = 40

function IconPicker({ dark, value, select, t }: Picker) {
  const id = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const [columns, setColumns] = useState(8)
  const [query, search] = useState('')
  const [active, highlight] = useState(-1)
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase().replace(/[\s_]+/g, '-')
    return term ? catalogIconNames.filter(name => name.includes(term)) : names
  }, [query])
  useLayoutEffect(() => {
    const node = viewport.current!
    const resize = () => setColumns(Math.max(1, Math.floor(node.clientWidth / cell)))
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    resize()
    return () => observer.disconnect()
  }, [])
  const rows = useVirtualizer({
    count: Math.ceil(matches.length / columns), getScrollElement: () => viewport.current,
    estimateSize: () => cell, overscan: 2, useFlushSync: false,
    rangeExtractor: range => {
      // Keep the search input's active descendant mounted during pointer scrolling.
      const indices = defaultRangeExtractor(range)
      const row = Math.floor(active / columns)
      if (row >= 0 && !indices.includes(row)) return [...indices, row].sort((a, b) => a - b)
      return indices
    },
  })
  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    const last = matches.length - 1
    let next = active
    const page = Math.max(1, Math.floor((viewport.current?.clientHeight ?? 0) / cell)) * columns
    switch (event.key) {
      case 'Enter':
        event.preventDefault()
        if (active >= 0) select(matches[active] || undefined)
        else if (query.trim() && matches.length) select(matches[0])
        return
      case 'ArrowDown': next = active < 0 ? 0 : active + columns; break
      case 'ArrowUp': next = active < 0 ? last : active - columns; break
      case 'PageDown': next = active + page; break
      case 'PageUp': next = active - page; break
      default:
        if (active < 0) return
        if (event.key === 'ArrowRight') next++
        else if (event.key === 'ArrowLeft') next--
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = last
        else return
    }
    if (last < 0) return
    event.preventDefault()
    next = Math.max(0, Math.min(last, next))
    highlight(next)
    rows.scrollToIndex(Math.floor(next / columns), { align: 'auto' })
  }
  return <>
    <InputControl label={t('search')} placeholder={t('search')} leading={<IconSearch />}
      appearance={{ ...defaultAppearance, dark }} role="combobox" aria-controls={id} aria-expanded
      aria-autocomplete="list" aria-activedescendant={active < 0 ? undefined : id + '-' + active}
      value={query} onKeyDown={navigate} onValueChange={text => {
        search(text)
        highlight(-1)
        if (viewport.current) viewport.current.scrollTop = 0
      }} />
    <div ref={viewport} id={id} role="listbox" aria-label={t('icons')}
      className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {!matches.length && <p role="status" className="p-2 text-sm text-muted">{t('empty')}</p>}
      <div style={{ height: rows.getTotalSize() }} className="relative">
        {rows.getVirtualItems().map(row => {
          const start = row.index * columns
          return <div key={row.key} className="absolute inset-x-0 top-0 grid"
            style={{ transform: `translateY(${row.start}px)`, height: row.size, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
            {matches.slice(start, start + columns).map((name, offset) => {
              const index = start + offset
              const label = name || t('clearIcon')
              const selected = name === (value ?? '')
              return <Hint key={name} content={label} trigger={
                <ButtonControl role="option" tabIndex={-1} aria-selected={selected} aria-setsize={matches.length}
                  id={id + '-' + index} aria-posinset={index + 1} label={label} iconOnly
                  appearance={{ ...defaultAppearance, dark, tone: selected ? 'accent' : 'content', variant: selected ? 'subtle' : 'ghost' }}
                  leading={name ? <CatalogIcon name={name} /> : <span className="size-full rounded-sm border border-dashed border-current/50" />}
                  className={`m-auto p-0! ${active === index ? 'outline-2 -outline-offset-2 outline-accent' : ''}`}
                  onClick={() => select(name || undefined)} />
              } />
            })}
          </div>
        })}
      </div>
    </div>
  </>
}

function Segment({ kind, dark, disabled, value, select, t, content, accent, trigger, colors, resetLabel }: Picker & PaletteOptions & {
  kind: 'color' | 'icon'; disabled: boolean; content?: ReactNode; accent?: string; trigger?: ReactElement
}) {
  const portal = useContext(ControlPortalContext)
  const [open, show] = useState(false)
  const swatch = kind === 'color'
  const label = t(kind)
  const PickerBody = swatch ? Palette : IconPicker
  const size = swatch ? 'w-52 max-w-(--available-width) max-h-(--available-height) overflow-auto overscroll-contain p-1' :
    'flex size-[min(22rem,var(--available-width),var(--available-height))] flex-col gap-2 p-2'
  return <Popover.Root open={open && !disabled} onOpenChange={show}>
    <Hint content={value ? label + ' · ' + value : label} trigger={
      <Popover.Trigger disabled={disabled} render={trigger ??
        <ButtonControl iconOnly label={label} aria-description={value} leading={content} className="w-full! p-0!"
          appearance={{ ...defaultAppearance, dark, variant: 'subtle', tone: accent ? 'accent' : 'content' }}
          style={{ '--color-control-accent': accent } as CSSProperties} />
      } />
    } />
    <Popover.Portal container={portal}>
      <Popover.Positioner side="bottom" align="start" sideOffset={4} collisionPadding={8}
        collisionAvoidance={{ side: 'flip', align: 'flip', fallbackAxisSide: 'none' }} className="z-30">
        <Popover.Popup aria-label={label} className={`rounded-lg outline-none ${popupSurface} ${size}`}>
          <GroupSegment.Provider value={null}>
            <PickerBody dark={dark} value={value} t={t} colors={colors} resetLabel={resetLabel} select={next => {
              if (!disabled) select(next)
              show(false)
            }} />
          </GroupSegment.Provider>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

function usePickerLabels() {
  const { i18n } = useLingui()
  const locale = useFieldPresentation().locale ?? i18n.locale
  return useMemo(() => colorIconLabels(locale), [locale])
}

export function ColorPicker({ dark, value, colors, onChange, trigger, reset, disabled }: {
  dark: boolean; value?: string; colors?: readonly string[]; disabled?: boolean
  onChange: (color: string) => void; trigger: ReactElement; reset?: { label: string; onClick: () => void }
}) {
  const t = usePickerLabels()
  const inactive = useControlDisabled(disabled)
  return <Segment kind="color" dark={dark} t={t} value={value} disabled={inactive} trigger={trigger}
    colors={colors} resetLabel={reset?.label} select={color => color === undefined ? reset?.onClick() : onChange(color)} />
}

export function ColorIconField({ dark, label, color = 'neutral', icon, wide, disabled, marker = 'square', onChange }: ColorIconFieldProps) {
  const props = { dark, disabled: useControlDisabled(disabled), t: usePickerLabels() }
  const glyph = icon ? <CatalogIcon name={icon} /> : <IconPlus />
  const accent = colorAccent(color)
  const swatch = {
    square: <ColorSquare />,
    dot: <span aria-hidden className="size-3.5 rounded-full bg-current" />,
    icon: glyph,
    // ButtonControl would substitute its default plus for a missing slot.
    tinted: <span aria-hidden />,
  }[marker]
  return <ControlGroup appearance={{ ...defaultAppearance, dark }} label={label} disabled={disabled}
    segmentClasses={[wide ? 'w-[calc(2*var(--spacing-control-md))]' : 'w-control-md', 'w-control-md']}>
    <Segment {...props} kind="color" content={swatch} accent={accent} value={color}
      select={color => onChange({ color, icon })} />
    <Segment {...props} kind="icon" content={glyph} accent={marker === 'tinted' ? accent : undefined} value={icon}
      select={icon => onChange({ color, icon })} />
  </ControlGroup>
}
