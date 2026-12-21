import { Menu } from '@base-ui/react/menu'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { Fragment, useContext, type ReactElement, type ReactNode } from 'react'
import { ButtonControl } from './ActionControls'
import { menuItemClasses, popup } from './ChoiceControls'
import { Hint } from './Hint'
import type { ControlAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'

export type Command = {
  id: string
  label: string
  icon?: ReactNode
  tone?: 'danger'
  separatorBefore?: boolean
  disabled?: boolean
  hint?: string
  onClick: () => void
}

export type ActionMenuEntry = Command | { id: string; separatorBefore?: boolean; content: ReactElement }

export function commandGroups<T extends ActionMenuEntry>(...groups: T[][]): T[] {
  return groups.filter(group => group.length > 0).flatMap((group, index) =>
    index === 0 ? group : [{ ...group[0], separatorBefore: true }, ...group.slice(1)])
}

function Entries({ items, row }: { items: readonly ActionMenuEntry[]; row: string }) {
  return items.map(item => (
    <Fragment key={item.id}>
      {item.separatorBefore && <Menu.Separator className="my-1 h-px bg-divider" />}
      {'content' in item ? item.content : <CommandItem item={item} row={row} />}
    </Fragment>
  ))
}

function CommandItem({ item, row }: { item: Command; row: string }) {
  const entry = <Menu.Item disabled={item.disabled} onClick={item.onClick}
    className={item.tone === 'danger' ? row + ' text-danger' : row}>
    {item.icon && <span aria-hidden className="shrink-0">{item.icon}</span>}
    <span className="truncate">{item.label}</span>
  </Menu.Item>
  return item.hint ? <Hint content={item.hint} trigger={entry} /> : entry
}

export function ActionSubmenu({ label, items, disabled, icon }: {
  label: string
  items: readonly ActionMenuEntry[]
  dark: boolean
  disabled?: boolean
  icon?: ReactNode
}) {
  const portal = useContext(ControlPortalContext)
  const row = menuItemClasses() +
    ' outline-none data-disabled:cursor-default data-disabled:opacity-50'
  return <Menu.SubmenuRoot>
    <Menu.SubmenuTrigger disabled={disabled} delay={100} className={row + ' data-popup-open:bg-elevated'}>
      {icon && <span aria-hidden className="shrink-0">{icon}</span>}
      <span className="flex-1 truncate text-start">{label}</span>
      <IconChevronRight aria-hidden className="size-icon-sm shrink-0" />
    </Menu.SubmenuTrigger>
    <Menu.Portal container={portal}>
      <Menu.Positioner side="right" align="start" sideOffset={4} collisionPadding={8} className="z-30">
        <Menu.Popup aria-label={label} className={popup + ' outline-none'}>
          <Entries items={items} row={row} />
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.SubmenuRoot>
}

export function ActionMenu({ label, items, appearance, className, trigger, placement, onOpenChange, pendingLabel, finalFocus }: {
  label: string
  items: readonly ActionMenuEntry[]
  pendingLabel?: string
  appearance: ControlAppearance<'subtle' | 'ghost'>
  trigger?: ReactElement
  placement?: Pick<Menu.Positioner.Props, 'side' | 'align'>
  onOpenChange?: (open: boolean) => void
  finalFocus?: Menu.Popup.Props['finalFocus']
  className?: string
}) {
  const portal = useContext(ControlPortalContext)
  const row = `${menuItemClasses(appearance.size)} outline-none data-disabled:cursor-default data-disabled:opacity-50`
  return (
    <Menu.Root modal={false} onOpenChange={onOpenChange}>
      <Hint hoverable={false} content={label} placement={{ side: 'bottom' }} trigger={
        <Menu.Trigger render={trigger ??
          <ButtonControl label={label} iconOnly leading={<IconChevronDown />} appearance={appearance} className={className} />
        } />
      } />
      <Menu.Portal container={portal}>
        <Menu.Positioner align="end" {...placement} sideOffset={4} className="z-30">
          <Menu.Popup finalFocus={finalFocus} className={pendingLabel ? 'sr-only' : `${popup} outline-none`}>
            {pendingLabel ? <span role="status">{pendingLabel}</span> : <Entries items={items} row={row} />}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
