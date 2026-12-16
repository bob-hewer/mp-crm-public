import { Popover } from '@base-ui/react/popover'
import { Toggle } from '@base-ui/react/toggle'
import { IconChevronRight, IconEye, IconEyeOff, IconSearch } from '@tabler/icons-react'
import { useContext, useRef, useState, type KeyboardEvent } from 'react'
import { InputControl } from './ActionControls'
import { itemClasses } from './ChoiceControls'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext, popupSurface } from './control-portal'

type Props = {
  dark: boolean
  label: string
  searchLabel: string
  emptyLabel: string
  items: readonly { key: string; label: string; visible: boolean }[]
  change: (key: string, visible: boolean) => void
}

export function VisibleFields({ dark, label, searchLabel, emptyLabel, items, change }: Props) {
  const portal = useContext(ControlPortalContext)
  const search = useRef<HTMLInputElement>(null)
  const [open, show] = useState(false)
  const [query, filter] = useState('')
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const row = itemClasses(appearance) + ' w-full justify-between hover:bg-elevated focus-visible:outline-accent'
  const text = query.trim().toLocaleLowerCase()
  // Keep the host's order in each group and the same keyed toggle across moves.
  const matches = items.filter(item => (item.label + ' ' + item.key).toLocaleLowerCase().includes(text))
    .sort((a, b) => Number(b.visible) - Number(a.visible))

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return
    const input = event.target === search.current
    if (event.key === 'ArrowLeft' && (!input || !query)) {
      event.preventDefault()
      show(false)
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && !(input && event.key === 'Enter')) return
    event.preventDefault()
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-field-key]'))
    if (event.key === 'Enter') return buttons[0]?.click()
    const index = buttons.findIndex(button => button === event.target)
    const next = index + (event.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) search.current?.focus()
    else buttons[next]?.focus()
  }

  return <Popover.Root open={open} onOpenChange={show} onOpenChangeComplete={opened => { if (!opened) filter('') }}>
    <Popover.Trigger openOnHover delay={100} closeDelay={120}
      className={row + ' data-popup-open:bg-elevated'} onKeyDown={event => {
        if (event.key !== 'ArrowRight') return
        event.preventDefault()
        if (open) search.current?.focus()
        else event.currentTarget.click()
      }}>
      <IconEye aria-hidden className="size-icon-sm shrink-0 text-muted" />
      <span className="flex-1 truncate text-start">{label}</span>
      <IconChevronRight aria-hidden className="size-icon-sm shrink-0 text-muted" />
    </Popover.Trigger>
    <Popover.Portal container={portal}>
      <Popover.Positioner side="right" align="start" sideOffset={4} collisionPadding={8} className="z-30">
        <Popover.Popup data-visible-fields="" aria-label={label} onKeyDown={navigate}
          className={popupSurface + ' flex max-h-[min(22rem,var(--available-height))] w-64 max-w-(--available-width) flex-col gap-1 rounded-lg p-1.5'}>
          <InputControl ref={search} appearance={appearance} label={searchLabel} placeholder={searchLabel}
            leading={<IconSearch />} value={query} onValueChange={filter} />
          <div className="min-h-0 overflow-y-auto overscroll-contain">
            {!matches.length && <p role="status" className="p-2 text-sm text-muted">{emptyLabel}</p>}
            {matches.map(({ key, label: caption, visible }, index) => {
              const Eye = visible ? IconEye : IconEyeOff
              const separator = !visible && matches[index - 1]?.visible
              return <Toggle key={key} data-field-key={key} pressed={visible} onPressedChange={next => change(key, next)}
                className={row + (separator ? ' mt-1 border-t border-divider' : '')}>
                <span className="truncate">{caption}</span>
                <Eye aria-hidden className={'size-icon-sm shrink-0 ' + (visible ? 'text-accent' : 'text-muted')} />
              </Toggle>
            })}
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
