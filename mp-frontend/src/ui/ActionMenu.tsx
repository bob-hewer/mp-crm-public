import type { Menu } from '@base-ui/react/menu'
import { Button } from '../components/ui/button'
import { IconChevronDown, IconDots, IconDotsVertical, IconLoader2 } from '@tabler/icons-react'
import { Fragment, useContext, type ReactElement, type ReactNode } from 'react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
import { ButtonControl } from './ActionControls'
import { colorAccent } from './catalog-colors'
import { color, type Tone } from './order-theme'
import { Hint } from './Hint'
import type { ControlAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'

export type Command = {
  id: string
  label: string
  icon?: ReactNode
  tone?: 'danger'
  color?: string | Tone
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
  // A disabled command can still explain why it is unavailable on hover.
  const entry = <DropdownMenuItem disabled={item.disabled} onClick={item.onClick}
    style={item.color ? { color: typeof item.color === 'string' ? colorAccent(item.color) : color(item.color) } : undefined}
    className={`${item.color ? '**:text-current!' : ''} ${item.hint ? 'data-disabled:pointer-events-auto' : ''}`}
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

// Release lazy commands only when Base UI has finished the exit. The
// positioner is inert from dismissal, even while the menu remains visible.
function menuLifetime(callback?: (open: boolean) => void) {
  if (!callback) return
  return {
    onOpenChange(open: boolean) { if (open) callback(true) },
    onOpenChangeComplete(open: boolean) { if (!open) callback(false) },
  }
}

// Keep the light theme's distinct tab and row buttons.
export const darkEllipsisSurface = 'dark:bg-popover dark:hover:bg-maia-muted dark:aria-expanded:bg-popover'

export function RowActionMenu({ label, items, disabled, pendingLabel, onOpenChange, horizontal = false }: {
  label: string
  items: readonly Command[]
  horizontal?: boolean
  disabled?: boolean
  pendingLabel?: string
  onOpenChange?: (open: boolean) => void
}) {
  const portal = useContext(ControlPortalContext)
  const Dots = horizontal ? IconDots : IconDotsVertical
  return <DropdownMenu modal={false} {...menuLifetime(onOpenChange)}>
    <Hint hoverable={false} content={label} placement={{ side: 'bottom' }} closeOnClick trigger={
      <DropdownMenuTrigger data-ellipsis-trigger={pendingLabel ? undefined : ''} render={<Button type="button" size="icon-sm" variant="outline" disabled={disabled}
        aria-label={label} className={`cursor-pointer bg-popover hover:bg-popover aria-expanded:bg-popover text-popover-foreground shadow-sm
          focus-visible:ring-0 focus-visible:border-muted-foreground ${darkEllipsisSurface}`}>
        <Dots aria-hidden stroke={1.75} className={pendingLabel ? 'size-4 group-aria-expanded/button:hidden' : 'size-4'} />
        {pendingLabel && <IconLoader2 aria-hidden className="hidden size-4 group-aria-expanded/button:block motion-safe:animate-spin" />}
      </Button>} />
    } />
    <DropdownMenuContent container={portal} align="end" aria-label={label}
      expandFrom={pendingLabel ? undefined : horizontal ? 'horizontal' : 'vertical'} className={pendingLabel ? 'sr-only' : undefined}>
      {pendingLabel ? <span role="status">{pendingLabel}</span> : <Entries items={items} />}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function ActionMenu({ label, items, appearance, className, trigger, ellipsis, placement, onOpenChange, pendingLabel, finalFocus }: {
  label: string
  items: readonly ActionMenuEntry[]
  pendingLabel?: string
  appearance: ControlAppearance<'subtle' | 'ghost'>
  trigger?: ReactElement
  ellipsis?: boolean
  placement?: Pick<Menu.Positioner.Props, 'side' | 'align'>
  onOpenChange?: (open: boolean) => void
  finalFocus?: Menu.Popup.Props['finalFocus']
  className?: string
}) {
  const portal = useContext(ControlPortalContext)
  return (
    <DropdownMenu modal={false} {...(ellipsis ? menuLifetime(onOpenChange) : { onOpenChange })}>
      <Hint hoverable={false} content={label} placement={{ side: 'bottom' }} trigger={
        <DropdownMenuTrigger data-ellipsis-trigger={ellipsis ? '' : undefined} render={trigger ??
          <ButtonControl label={label} iconOnly leading={<IconChevronDown />} appearance={appearance} className={className} />
        } />
      } />
      <DropdownMenuContent container={portal} align="end" {...placement} finalFocus={finalFocus}
        expandFrom={ellipsis && !pendingLabel ? 'vertical' : undefined} className={pendingLabel ? 'sr-only' : undefined}>
        {pendingLabel ? <span role="status">{pendingLabel}</span> : <Entries items={items} />}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
