import { Menu } from '@base-ui/react/menu'
import { IconChevronDown } from '@tabler/icons-react'
import { useContext, type ReactElement, type ReactNode } from 'react'
import { ButtonControl } from './ActionControls'
import { itemClasses, popup } from './ChoiceControls'
import { Hint } from './Hint'
import type { ControlAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'

export type Command = {
  id: string
  label: string
  icon?: ReactNode
  disabled?: boolean
  onClick: () => void
}

export function ActionMenu({ label, items, appearance, className, trigger, placement, onOpenChange, pendingLabel }: {
  label: string
  items: readonly Command[]
  pendingLabel?: string
  appearance: ControlAppearance<'subtle' | 'ghost'>
  trigger?: ReactElement
  placement?: Pick<Menu.Positioner.Props, 'side' | 'align'>
  onOpenChange?: (open: boolean) => void
  className?: string
}) {
  const portal = useContext(ControlPortalContext)
  const row = `${itemClasses(appearance)} outline-none data-disabled:cursor-default data-disabled:opacity-50`
  return (
    <Menu.Root modal={false} onOpenChange={onOpenChange}>
      <Hint hoverable={false} content={label} placement={{ side: 'bottom' }} trigger={
        <Menu.Trigger render={trigger ??
          <ButtonControl label={label} iconOnly leading={<IconChevronDown />} appearance={appearance} className={className} />
        } />
      } />
      <Menu.Portal container={portal}>
        <Menu.Positioner align="end" {...placement} sideOffset={4} className="z-30">
          <Menu.Popup className={pendingLabel ? 'sr-only' : `${popup} outline-none`}>
            {pendingLabel ? <span role="status">{pendingLabel}</span> : items.map(item => (
              <Menu.Item key={item.id} className={row} disabled={item.disabled} onClick={item.onClick}>
                {item.icon && <span aria-hidden className="shrink-0">{item.icon}</span>}
                <span className="truncate">{item.label}</span>
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
