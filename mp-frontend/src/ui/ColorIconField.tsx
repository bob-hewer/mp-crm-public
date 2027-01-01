import { Popover } from '@base-ui/react/popover'
import { useLingui } from '@lingui/react'
import { IconCheck, IconPlus, IconSearch } from '@tabler/icons-react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useContext, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import type en from '../../resources/i18n/en/color-icon.json'
import { componentI18n } from '../i18n'
import { useComponentLabels } from './component-labels'
import { ButtonControl, InputControl } from './ActionControls'
import { CatalogIcon, catalogIconNames } from './CatalogIcon'
import { ControlGroup, GroupSegment, useControlDisabled } from './ControlGroup'
import { Hint } from './Hint'
import { type catalogColors, colorAccent, themePalettes } from './catalog-colors'
import { defaultAppearance } from './control-appearance'
import { Button } from '../components/ui/button'
import { menuSurface } from '../components/ui/dropdown-menu'
import { ControlPortalContext } from './control-portal'
import { useFieldPresentation } from './field-presentation'

export { CatalogIcon, colorAccent }
export type ColorIconValue = { color?: string; icon?: string }
type ColorChoice<T extends string> = { name: T; label: string; accent?: string }
type IconChoice = { name: string; label: string; glyph: ReactNode }
export type ColorIconFieldProps = ColorIconValue & {
  colors?: ColorChoice<string>[]; icons?: IconChoice[]
  dark: boolean; label: string; wide?: boolean; disabled?: boolean
  only?: 'color' | 'icon'
  marker?: 'icon' | 'dot' | 'square' | 'tinted'
  onChange: (value: ColorIconValue) => void
}

export function useColorIconLabels(locale: string) {
  return useComponentLabels<keyof typeof en>(locale, 'color-icon')
}

export function colorIconLabels(locale: string) {
  const i18n = componentI18n(locale, 'color-icon')
  return (key: keyof typeof en) => i18n._(key)
}

export type CatalogColor = typeof catalogColors[number]
type Picker<T> = { dark: boolean; value?: string; select: (next: T) => void; t: ReturnType<typeof colorIconLabels> }

function ColorSquare() {
  return <span aria-hidden className="size-full rounded-sm bg-current" />
}

function palette(t: Picker<string>['t']) {
  return themePalettes.map(name => ({ name, label: t(name), accent: colorAccent(name) }))
}

function Palette<T extends string>({ value, select, t, colors }: Picker<T> & { colors: ColorChoice<T>[] }) {
  return <div role="group" aria-label={t('palette')} className="grid gap-0.5">
    {colors.map(({ name, label, accent }) => <Button key={name} type="button" variant="ghost" size="sm"
      aria-label={label} aria-pressed={name === value} style={{ color: accent }}
      className="cursor-pointer justify-start gap-2 rounded-xl capitalize aria-pressed:bg-current/10"
      onClick={() => select(name)}>
      <span className="inline-flex size-icon-sm"><ColorSquare /></span>
      {label}
      {name === value && <IconCheck aria-hidden className="ms-auto size-icon-sm" />}
    </Button>)}
  </div>
}

const names = ['', ...catalogIconNames]
const cell = 40

function IconPicker({ dark, value, select, t, icons }: Picker<string | undefined> & { icons?: IconChoice[] }) {
  const id = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const [columns, setColumns] = useState(8)
  const [query, search] = useState('')
  const [active, highlight] = useState(-1)
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase().replace(/[\s_]+/g, '-')
    if (icons) return icons.filter(icon => icon.name.includes(term) || icon.label.toLowerCase().includes(term)).map(icon => icon.name)
    return term ? catalogIconNames.filter(name => name.includes(term)) : names
  }, [query, icons])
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
              const choice = icons?.find(icon => icon.name === name)
              const label = choice?.label || name || t('clearIcon')
              const selected = name === (value ?? '')
              return <Hint key={name} content={label} trigger={
                <ButtonControl role="option" tabIndex={-1} aria-selected={selected} aria-setsize={matches.length}
                  id={id + '-' + index} aria-posinset={index + 1} label={label} iconOnly
                  appearance={{ ...defaultAppearance, dark, tone: selected ? 'accent' : 'content', variant: selected ? 'subtle' : 'ghost' }}
                  leading={name ? choice?.glyph ?? <CatalogIcon name={name} /> : <span className="size-full rounded-sm border border-dashed border-current/50" />}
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

type SegmentProps<T extends string> = { disabled: boolean; content?: ReactNode; accent?: string; trigger?: ReactElement; label?: string } & (
  | Picker<T> & { kind: 'color'; colors: ColorChoice<T>[] }
  | Picker<string | undefined> & { kind: 'icon'; icons?: IconChoice[] }
)

function Segment<T extends string>(props: SegmentProps<T>) {
  const { kind, dark, disabled, value, select, t, content, accent, trigger, label: triggerLabel } = props
  const portal = useContext(ControlPortalContext)
  const [open, show] = useState(false)
  const swatch = kind === 'color'
  const label = triggerLabel ?? t(kind)
  function choose<T>(onSelect: (next: T) => void) {
    return (next: T) => {
      if (!disabled) onSelect(next)
      show(false)
    }
  }
  const size = swatch ? 'w-52 max-w-(--available-width) max-h-(--available-height) overflow-auto overscroll-contain p-1' :
    'flex size-[min(22rem,var(--available-width),var(--available-height))] flex-col gap-2 p-2'
  return <Popover.Root open={open && !disabled} onOpenChange={show}>
    <Hint content={value ? label + ' · ' + value : label} trigger={
      <Popover.Trigger {...triggerLabel && { 'aria-label': triggerLabel }} disabled={disabled} render={trigger ??
        <ButtonControl iconOnly label={label} aria-description={value} leading={content} className="w-full! p-0!"
          appearance={{ ...defaultAppearance, dark, variant: 'subtle', tone: accent ? 'accent' : 'content' }}
          style={{ '--color-control-accent': accent } as CSSProperties} />
      } />
    } />
    <Popover.Portal container={portal}>
      <Popover.Positioner side="bottom" align="start" sideOffset={4} collisionPadding={8}
        collisionAvoidance={{ side: 'flip', align: 'flip', fallbackAxisSide: 'none' }} className="z-30">
        <Popover.Popup aria-label={label} className={`${menuSurface} ${size}`}>
          <GroupSegment.Provider value={null}>
            {kind === 'color'
              ? <Palette colors={props.colors} dark={dark} value={value} t={t} select={choose(select)} />
              : <IconPicker icons={props.icons} dark={dark} value={value} t={t} select={choose(select)} />}
          </GroupSegment.Provider>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

function usePickerLabels() {
  const { i18n } = useLingui()
  const locale = useFieldPresentation().locale ?? i18n.locale
  return useColorIconLabels(locale)
}

export function ColorPicker({ dark, value, onChange, trigger, disabled }: {
  dark: boolean; value?: string; disabled?: boolean; trigger: ReactElement; onChange: (color: typeof themePalettes[number]) => void
}) {
  const t = usePickerLabels()
  const inactive = useControlDisabled(disabled)
  return <Segment kind="color" colors={palette(t)} dark={dark} t={t} value={value} disabled={inactive} trigger={trigger} select={onChange} />
}

export function IconPickerButton({ disabled, ...props }: {
  dark: boolean; label: string; value?: string; disabled?: boolean; trigger: ReactElement; select: (next: string | undefined) => void
}) {
  const t = usePickerLabels()
  const inactive = useControlDisabled(disabled)
  return <Segment {...props} kind="icon" t={t} disabled={inactive} />
}

export function ColorIconField({ dark, label, colors, icons, color = 'neutral', icon, wide, disabled, only, marker = 'square', onChange }: ColorIconFieldProps) {
  const props = { dark, disabled: useControlDisabled(disabled), t: usePickerLabels() }
  const glyph = icons?.find(item => item.name === icon)?.glyph ?? (icon ? <CatalogIcon name={icon} /> : <IconPlus />)
  const accent = colors?.find(item => item.name === color)?.accent ?? colorAccent(color)
  const swatch = {
    square: <ColorSquare />,
    dot: <span aria-hidden className="size-3.5 rounded-full bg-current" />,
    icon: glyph,
    // ButtonControl would substitute its default plus for a missing slot.
    tinted: <span aria-hidden />,
  }[marker]
  return <ControlGroup appearance={{ ...defaultAppearance, dark }} label={label} disabled={disabled} className="color-icon-picker"
    segmentClasses={only ? ['w-control-md', 'w-control-md'] : [
      wide ? 'w-[calc(var(--picker-segment)+var(--spacing-control-md))] [&_button>span]:me-auto [&_button>span]:ms-[calc(var(--picker-inset)+var(--spacing-control-md)/2)]'
        : 'w-(--picker-segment) [&_button>span]:me-auto [&_button>span]:ms-(--picker-inset)',
      'w-(--picker-segment) [&_button>span]:ms-auto [&_button>span]:me-(--picker-inset)',
    ]}>
    {only !== 'icon' && <Segment {...props} kind="color" colors={colors ?? palette(props.t)} content={swatch} accent={accent} value={color}
      select={color => onChange({ color, icon })} />}
    {only !== 'color' && <Segment {...props} kind="icon" icons={icons} content={glyph} accent={marker === 'tinted' ? accent : undefined} value={icon}
      select={icon => onChange({ color, icon })} />}
  </ControlGroup>
}
