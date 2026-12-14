import { Menu } from '@base-ui/react/menu'
import { IconChevronDown, IconPlus } from '@tabler/icons-react'
import { useContext, type ReactNode } from 'react'
import { ButtonControl } from '../ActionControls'
import { itemClasses, popup } from '../ChoiceControls'
import { ControlGroup } from '../ControlGroup'
import { Hint } from '../Hint'
import { defaultAppearance, type ControlAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import type { ShellLabels } from './shell-labels'

type Command = {
  id: string
  label: string
  icon?: ReactNode
  disabled?: boolean
  onClick: () => void
}

type ActionGroup = {
  id: string
  label: string
  buttons?: readonly Command[]
  more?: readonly Command[]
}

export type ShellActionsProps = {
  onCreate: () => void
  /** Omit to show Create, or supply the object's complete set of actions. */
  actions?: readonly (Command | ActionGroup)[]
}

function ActionMenu({ label, items, appearance, className }: {
  label: string
  items: readonly Command[]
  appearance: ControlAppearance<'subtle'>
  className?: string
}) {
  const portal = useContext(ControlPortalContext)
  const row = `${itemClasses(appearance)} outline-none data-disabled:cursor-default data-disabled:opacity-50`
  return (
    <Menu.Root modal={false}>
      <Hint hoverable={false} content={label} placement={{ side: 'bottom' }} trigger={
        <Menu.Trigger render={
          <ButtonControl label={label} iconOnly leading={<IconChevronDown />} appearance={appearance} className={className} />
        } />
      } />
      <Menu.Portal container={portal}>
        <Menu.Positioner align="end" sideOffset={4} className="z-30">
          <Menu.Popup className={`${popup} outline-none`}>
            {items.map(item => (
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

export function ShellActions({ context, actions, onCreate }: ShellActionsProps & {
  context: { t: ShellLabels; dark: boolean }
}) {
  const appearance = { ...defaultAppearance, size: 'sm', fontSize: 'sm', dark: context.dark, tone: 'content', variant: 'subtle' } as const
  if (!actions) {
    const create = {
      label: context.t('create'), leading: <IconPlus />, onClick: onCreate,
      appearance: { ...appearance, variant: 'solid', tone: 'accent' } as const,
    }
    return <>
      <ButtonControl {...create} className="@max-sm:hidden" />
      <Hint hoverable={false} content={create.label} placement={{ side: 'bottom' }} trigger={
        <ButtonControl {...create} iconOnly className="@sm:hidden" />
      } />
    </>
  }

  const items = actions.flatMap(action => 'onClick' in action
    ? [action]
    : [...(action.buttons ?? []), ...(action.more ?? [])])
  if (!items.length) return null
  const more = context.t('moreActions')
  const button = (command: Command) => (
    <ButtonControl key={command.id} appearance={appearance} label={command.label} leading={command.icon}
      onClick={command.onClick} disabled={command.disabled} />
  )

  return <>
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto @max-sm:hidden">
      {actions.map(action => {
        if ('onClick' in action) return button(action)
        if (!action.buttons?.length) {
          if (!action.more?.length) return null
          return <ActionMenu key={action.id} label={action.label} items={action.more} appearance={appearance} />
        }
        return (
          <ControlGroup key={action.id} label={action.label} appearance={appearance}>
            {action.buttons.map(button)}
            {!!action.more?.length && <ActionMenu label={more} items={action.more} appearance={appearance} />}
          </ControlGroup>
        )
      })}
    </div>
    <ActionMenu label={more} items={items} appearance={appearance} className="@sm:hidden" />
  </>
}
