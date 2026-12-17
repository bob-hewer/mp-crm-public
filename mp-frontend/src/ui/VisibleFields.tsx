import { Menu } from '@base-ui/react/menu'
import { Popover } from '@base-ui/react/popover'
import { Toggle } from '@base-ui/react/toggle'
import { IconChevronRight, IconEye, IconEyeOff, IconSearch } from '@tabler/icons-react'
import { useContext, useRef, useState, type KeyboardEvent } from 'react'
import { InputControl } from './ActionControls'
import { itemClasses } from './ChoiceControls'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext, popupSurface } from './control-portal'

type Item = { key: string; label: string; visible: boolean }

type Props = {
  inMenu?: boolean
  relations?: {
    groups: readonly { key: string; label: string }[]
    active?: string
    expand: (key?: string) => void
    children: readonly Item[]
    status?: string
    retry?: { label: string; run: () => void }
  }
  keepOne?: boolean
  max?: number
  disabled?: boolean
  dark: boolean
  label: string
  searchLabel: string
  emptyLabel: string
  items: readonly Item[]
  change: (key: string, visible: boolean) => void
}

const className = popupSurface +
  ' flex max-h-[min(22rem,var(--available-height))] w-64 max-w-(--available-width) flex-col gap-1 rounded-lg p-1.5'
const position = { side: 'right', align: 'start', sideOffset: 9, collisionPadding: 8, className: 'z-30' } as const

// The two levels share field toggles and ordering, but each popup owns its
// search, focus and scroll position. Limits apply to the full selection.
function FieldList({ dark, searchLabel, emptyLabel, disabled, change, inMenu, items, relations, count, keepOne, max,
  close, status, retry }: Omit<Props, 'label'> & {
    count: number
    close: () => void
    status?: string
    retry?: { label: string; run: () => void }
  }) {
  const portal = useContext(ControlPortalContext)
  const search = useRef<HTMLInputElement>(null)
  const [query, filter] = useState('')
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const row = itemClasses(appearance) + ' w-full justify-between hover:bg-elevated focus-visible:outline-accent'
  const last = keepOne && count === 1
  const full = max !== undefined && count >= max
  const text = query.trim().toLocaleLowerCase()
  const matches = (item: { key: string; label: string }) => (item.label + ' ' + item.key).toLocaleLowerCase().includes(text)
  const fields = items.filter(matches).sort((a, b) => Number(b.visible) - Number(a.visible))
  const groups = relations?.groups.filter(matches) ?? []

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return
    const input = event.target === search.current
    if (event.key === 'ArrowLeft' && (!input || !query)) {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    const group = event.target instanceof HTMLElement && event.target.hasAttribute('data-field-group') ? event.target : undefined
    if (group && !inMenu && event.key === 'ArrowRight') {
      event.preventDefault()
      if (group.getAttribute('aria-expanded') !== 'true') group.click()
      return
    }
    if (group && ['ArrowRight', 'Enter', ' '].includes(event.key)) return
    if (inMenu && !['Escape', 'Tab'].includes(event.key)) event.stopPropagation()
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && !(input && event.key === 'Enter')) return
    event.preventDefault()
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-field-key]:not(:disabled), [data-field-group], [data-retry]'))
    if (event.key === 'Enter') return buttons[0]?.click()
    const index = buttons.findIndex(button => button === event.target)
    const next = index + (event.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) search.current?.focus()
    else buttons[next]?.focus()
  }

  const divider = ' mt-1 border-t border-divider'
  return <div onKeyDown={navigate} className="flex min-h-0 flex-col gap-1">
    <InputControl ref={search} autoFocus={inMenu} appearance={appearance} label={searchLabel} placeholder={searchLabel}
      leading={<IconSearch />} value={query} onValueChange={filter} />
    <div className="min-h-0 overflow-y-auto overscroll-contain">
      {!fields.length && !groups.length && <p role="status" className="p-2 text-sm text-muted">{status ?? emptyLabel}</p>}
      {fields.map(({ key, label: caption, visible }, index) => {
        const Eye = visible ? IconEye : IconEyeOff
        const separator = !visible && fields[index - 1]?.visible
        return <Toggle key={key} data-field-key={key} pressed={visible} disabled={disabled || (visible ? last : full)}
          onPressedChange={next => change(key, next)} className={row + ' data-disabled:cursor-default' + (separator ? divider : '')}>
          <span className="truncate">{caption}</span>
          <Eye aria-hidden className={'size-icon-sm shrink-0 ' + (visible ? dark ? 'text-white' : 'text-black' : dark ? 'text-neutral-400' : 'text-neutral-500')} />
        </Toggle>
      })}
      {retry && <button type="button" className={row} data-retry="" onClick={retry.run}>{retry.label}</button>}
      {relations && groups.map(({ key, label }, index) => {
        const open = relations.active === key
        const menu = { open, onOpenChange(next: boolean) {
          if (next || open) relations.expand(next ? key : undefined)
        } }
        const trigger = <><span className="truncate">{label}</span><IconChevronRight aria-hidden className="size-icon-sm shrink-0 text-muted" /></>
        const triggerProps = { 'data-field-group': key, delay: 100,
          className: row + ' data-popup-open:bg-elevated' + (!index && fields.length ? divider : '') }
        const popup = <Menu.Portal container={portal}>
          <Menu.Positioner {...position}>
            <Menu.Popup aria-label={label} data-related-fields={key} className={className}>
              {open && <FieldList inMenu dark={dark} searchLabel={searchLabel} emptyLabel={emptyLabel}
                count={count} disabled={disabled} keepOne={keepOne} max={max} items={relations.children} change={change}
                close={() => relations.expand()} status={relations.status} retry={relations.retry} />}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
        return inMenu ? <Menu.SubmenuRoot key={key} {...menu}>
          <Menu.SubmenuTrigger {...triggerProps}>{trigger}</Menu.SubmenuTrigger>
          {popup}
        </Menu.SubmenuRoot> : <Menu.Root key={key} modal={false} {...menu}>
          <Menu.Trigger openOnHover {...triggerProps}>{trigger}</Menu.Trigger>
          {popup}
        </Menu.Root>
      })}
    </div>
  </div>
}

export function VisibleFields(props: Props) {
  const { dark, label, inMenu, items, relations } = props
  const portal = useContext(ControlPortalContext)
  const [open, show] = useState(false)
  const popup = useRef<HTMLDivElement>(null)
  const row = itemClasses({ ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' }) +
    ' w-full justify-between hover:bg-elevated focus-visible:outline-accent data-popup-open:bg-elevated'
  const trigger = <>
    <IconEye aria-hidden className="size-icon-sm shrink-0 text-muted" />
    <span className="flex-1 truncate text-start">{label}</span>
    <IconChevronRight aria-hidden className="size-icon-sm shrink-0 text-muted" />
  </>
  const contents = <FieldList {...props} count={items.filter(item => item.visible).length} close={() => show(false)} />
  const root = { open, onOpenChange(next: boolean) {
    show(next)
    if (!next) relations?.expand()
  } }
  if (inMenu) return <Menu.SubmenuRoot {...root}>
    <Menu.SubmenuTrigger delay={100} className={row}>{trigger}</Menu.SubmenuTrigger>
    <Menu.Portal container={portal}>
      <Menu.Positioner {...position}>
        <Menu.Popup data-visible-fields="" aria-label={label} className={className}>{contents}</Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.SubmenuRoot>
  return <Popover.Root {...root}>
    <Popover.Trigger openOnHover delay={100} closeDelay={120} className={row} onKeyDown={event => {
      if (event.key !== 'ArrowRight') return
      event.preventDefault()
      if (!open) event.currentTarget.click()
      else popup.current?.querySelector('input')?.focus()
    }}>{trigger}</Popover.Trigger>
    <Popover.Portal container={portal}>
      <Popover.Positioner {...position}>
        <Popover.Popup ref={popup} data-visible-fields="" aria-label={label} className={className}>{contents}</Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
