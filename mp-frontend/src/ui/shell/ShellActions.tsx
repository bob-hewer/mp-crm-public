import { IconFileExport, IconFileImport, IconPlus } from '@tabler/icons-react'
import { ButtonGroup } from '../../components/ui/button-group'
import { ButtonControl } from '../ActionControls'
import { ActionMenu, type Command } from '../ActionMenu'
import { ControlGroup } from '../ControlGroup'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import type { ShellLabels } from './shell-labels'

type ActionGroup = {
  id: string
  label: string
  buttons?: readonly Command[]
  more?: readonly Command[]
}

export type ShellActionsProps = {
  onCreate?: () => void
  createLabel?: string
  creating?: boolean
  /** Omit to show Create, or supply the object's complete set of actions. */
  actions?: readonly (Command | ActionGroup)[]
}

export function ExchangeActions(props: { dark: boolean; t: ShellLabels } & (
  | { pending: true; canImport: boolean }
  | { pending?: false; onImport?: () => void; onExport: () => void }
)) {
  const { dark, t } = props
  const appearance = { ...defaultAppearance, dark, size: 'md', tone: 'content', variant: 'subtle' } as const
  const command = (label: string, Icon: typeof IconFileImport, onClick: (() => void) | undefined, iconOnly: boolean) =>
    <Hint content={label} hoverable={false} placement={{ side: 'bottom' }} trigger={
      <ButtonControl label={label} iconOnly={iconOnly} collapse={iconOnly ? undefined : { below: 'xl' }} leading={<Icon />} appearance={appearance} onClick={onClick} />
    } />
  const onExport = props.pending ? undefined : props.onExport
  const download = command(t('exportRecords'), IconFileExport, onExport, false)
  if (props.pending ? !props.canImport : !props.onImport) return download
  return <ControlGroup label={t('exchange')} appearance={appearance}>
    {download}
    {command(t('importRecords'), IconFileImport, props.pending ? undefined : props.onImport, true)}
  </ControlGroup>
}

export function ShellActions({ context, actions, onCreate, createLabel, creating }: ShellActionsProps & {
  context: { t: ShellLabels; dark: boolean }
}) {
  const appearance = { ...defaultAppearance, size: 'md', fontSize: 'sm', dark: context.dark, tone: 'content', variant: 'subtle' } as const
  if (!actions) {
    if (!onCreate) return null
    const create = {
      label: createLabel ?? context.t('create'), disabled: creating, leading: <IconPlus />, onClick: onCreate,
      appearance: { ...appearance, variant: 'solid', tone: 'accent' } as const,
    }
    return <Hint onlyOverflow hoverable={false} content={create.label} placement={{ side: 'bottom' }} trigger={
      <ButtonControl {...create} collapse={{ below: 'xl' }} />
    } />
  }

  const more = context.t('moreActions')
  const items = actions.flatMap(action => 'onClick' in action
    ? [action]
    : [...(action.buttons ?? []), ...(action.more ?? [])])
  if (!items.length) return null
  // Keep a single split action available at every width. Unrelated commands
  // still share the compact menu when the header cannot show the full set.
  const [single] = actions
  const split = actions.length === 1 && !('onClick' in single) && single.buttons?.length === 1 && !!single.more?.length
  const button = (command: Command) => (
    <ButtonControl key={command.id} appearance={command.tone ? { ...appearance, tone: command.tone } : appearance} label={command.label} leading={command.icon}
      collapse={split ? { below: 'xl', icon: command.icon ?? <IconPlus /> } : undefined} onClick={command.onClick} disabled={command.disabled} />
  )

  return <>
    <div className={`flex min-w-0 items-center gap-1 overflow-x-auto ${split ? '' : '@max-sm:hidden'}`}>
      {actions.map(action => {
        if ('onClick' in action) return button(action)
        if (!action.buttons?.length) {
          if (!action.more?.length) return null
          return <ActionMenu key={action.id} label={action.label} items={action.more} appearance={appearance} />
        }
        return (
          <ButtonGroup key={action.id} aria-label={action.label}>
            {action.buttons.map(button)}
            {!!action.more?.length && <ActionMenu label={more} items={action.more} appearance={appearance} />}
          </ButtonGroup>
        )
      })}
    </div>
    {!split && <ActionMenu label={more} items={items} appearance={appearance} className="@sm:hidden" />}
  </>
}
