import type { Menu } from '@base-ui/react/menu'
import { IconChevronDown } from '@tabler/icons-react'
import { Fragment, useContext, type ReactElement, type ReactNode } from 'react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
import { ButtonControl } from './ActionControls'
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

function Entries({ items }: { items: readonly ActionMenuEntry[] }) {
  return items.map(item => (
    <Fragment key={item.id}>
      {item.separatorBefore && <DropdownMenuSeparator />}
      {'content' in item ? item.content : <CommandItem item={item} />}
    </Fragment>
  ))
}

function CommandItem({ item }: { item: Command }) {
  const entry = <DropdownMenuItem disabled={item.disabled} onClick={item.onClick}
    variant={item.tone === 'danger' ? 'destructive' : 'default'}>
    {item.icon && <span aria-hidden className="shrink-0">{item.icon}</span>}
    <span className="truncate">{item.label}</span>
  </DropdownMenuItem>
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
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger disabled={disabled} delay={100}>
      {icon && <span aria-hidden className="shrink-0">{icon}</span>}
      <span className="flex-1 truncate text-start">{label}</span>
    </DropdownMenuSubTrigger>
    <DropdownMenuContent container={portal} aria-label={label} side="right">
      <Entries items={items} />
    </DropdownMenuContent>
  </DropdownMenuSub>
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
  return (
    <DropdownMenu modal={false} onOpenChange={onOpenChange}>
      <Hint hoverable={false} content={label} placement={{ side: 'bottom' }} trigger={
        <DropdownMenuTrigger render={trigger ??
          <ButtonControl label={label} iconOnly leading={<IconChevronDown />} appearance={appearance} className={className} />
        } />
      } />
      <DropdownMenuContent container={portal} align="end" {...placement} finalFocus={finalFocus}
        className={pendingLabel ? 'sr-only' : undefined}>
        {pendingLabel ? <span role="status">{pendingLabel}</span> : <Entries items={items} />}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
