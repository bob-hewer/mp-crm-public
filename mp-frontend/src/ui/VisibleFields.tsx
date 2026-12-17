import { Menu } from '@base-ui/react/menu'
import { Popover } from '@base-ui/react/popover'
import { Toggle } from '@base-ui/react/toggle'
import { IconChevronRight, IconEye, IconEyeOff, IconSearch } from '@tabler/icons-react'
import { useContext, useRef, useState, type KeyboardEvent } from 'react'
import { InputControl } from './ActionControls'
import { itemClasses } from './ChoiceControls'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext, popupSurface } from './control-portal'

type Props = {
  inMenu?: boolean
  action?: { label: string; onClick: () => void }
  keepOne?: boolean
  disabled?: boolean
  dark: boolean
  label: string
  searchLabel: string
  emptyLabel: string
  items: readonly { key: string; label: string; visible: boolean }[]
  change: (key: string, visible: boolean) => void
}

export function VisibleFields({ inMenu, action, keepOne, disabled, dark, label, searchLabel, emptyLabel, items, change }: Props) {
  const portal = useContext(ControlPortalContext)
  const search = useRef<HTMLInputElement>(null)
  const [open, show] = useState(false)
  const [query, filter] = useState('')
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const row = itemClasses(appearance) + ' w-full justify-between hover:bg-elevated focus-visible:outline-accent'
  const last = keepOne && items.filter(item => item.visible).length === 1
  const text = query.trim().toLocaleLowerCase()
  // Keep the host's order in each group and the same keyed toggle across moves.
  const matches = items.filter(item => (item.label + ' ' + item.key).toLocaleLowerCase().includes(text))
    .sort((a, b) => Number(b.visible) - Number(a.visible))

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return
    const input = event.target === search.current
    if (inMenu && !['Escape', 'Tab'].includes(event.key)) event.stopPropagation()
    if (event.key === 'ArrowLeft' && (!input || !query)) {
      event.preventDefault()
      show(false)
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && !(input && event.key === 'Enter')) return
    event.preventDefault()
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-field-key]:not(:disabled), [data-fields-action]'))
    if (event.key === 'Enter') return buttons.find(button => button.hasAttribute('data-field-key'))?.click()
    const index = buttons.findIndex(button => button === event.target)
    const next = index + (event.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) search.current?.focus()
    else buttons[next]?.focus()
  }

  const trigger = <>
    <IconEye aria-hidden className="size-icon-sm shrink-0 text-muted" />
    <span className="flex-1 truncate text-start">{label}</span>
    <IconChevronRight aria-hidden className="size-icon-sm shrink-0 text-muted" />
  </>
  const contents = <>
    <InputControl ref={search} autoFocus={inMenu} appearance={appearance} label={searchLabel} placeholder={searchLabel}
      leading={<IconSearch />} value={query} onValueChange={filter} />
    <div className="min-h-0 overflow-y-auto overscroll-contain">
      {!matches.length && <p role="status" className="p-2 text-sm text-muted">{emptyLabel}</p>}
      {matches.map(({ key, label: caption, visible }, index) => {
        const Eye = visible ? IconEye : IconEyeOff
        const separator = !visible && matches[index - 1]?.visible
        return <Toggle key={key} data-field-key={key} pressed={visible} disabled={disabled || (last && visible)} onPressedChange={next => change(key, next)}
          className={row + ' data-disabled:cursor-default' + (separator ? ' mt-1 border-t border-divider' : '')}>
          <span className="truncate">{caption}</span>
          <Eye aria-hidden className={'size-icon-sm shrink-0 ' + (visible ? dark ? 'text-white' : 'text-black' : dark ? 'text-neutral-400' : 'text-neutral-500')} />
        </Toggle>
      })}
    </div>
  </>
  const className = popupSurface +
    ' flex max-h-[min(22rem,var(--available-height))] w-64 max-w-(--available-width) flex-col gap-1 rounded-lg p-1.5'
  const position = { side: 'right', align: 'start', sideOffset: 4, collisionPadding: 8, className: 'z-30' } as const
  const root = { open, onOpenChange: show, onOpenChangeComplete: (opened: boolean) => { if (!opened) filter('') } }
  if (inMenu) return <Menu.SubmenuRoot {...root}>
    <Menu.SubmenuTrigger delay={100} className={row + ' data-popup-open:bg-elevated'}>{trigger}</Menu.SubmenuTrigger>
    <Menu.Portal container={portal}>
      <Menu.Positioner {...position}>
        <Menu.Popup data-visible-fields="" aria-label={label} onKeyDown={navigate} className={className}>
          {contents}
          {action && <Menu.Item data-fields-action="" className={row + ' shrink-0 border-t border-divider'}
            onClick={action.onClick}>{action.label}</Menu.Item>}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.SubmenuRoot>
  return <Popover.Root {...root}>
    <Popover.Trigger openOnHover delay={100} closeDelay={120}
      className={row + ' data-popup-open:bg-elevated'} onKeyDown={event => {
        if (event.key !== 'ArrowRight') return
        event.preventDefault()
        if (open) search.current?.focus()
        else event.currentTarget.click()
      }}>{trigger}</Popover.Trigger>
    <Popover.Portal container={portal}>
      <Popover.Positioner {...position}>
        <Popover.Popup data-visible-fields="" aria-label={label} onKeyDown={navigate} className={className}>
          {contents}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
