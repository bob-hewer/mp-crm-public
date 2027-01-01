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
  const appearance = { ...defaultAppearance, dark, size: 'sm', tone: 'content', variant: 'subtle' } as const
  const command = (label: string, Icon: typeof IconFileImport, onClick: (() => void) | undefined, iconOnly: boolean, className?: string) =>
    <Hint content={label} hoverable={false} placement={{ side: 'bottom' }} trigger={
      <ButtonControl label={label} className={className} iconOnly={iconOnly} leading={<Icon />} appearance={appearance} onClick={onClick} />
    } />
  const onExport = props.pending ? undefined : props.onExport
  // Keep the responsive alternatives in the same segment as the pane narrows.
  const download = <>
    {command(t('exportRecords'), IconFileExport, onExport, false, '@max-sm:hidden')}
    {command(t('exportRecords'), IconFileExport, onExport, true, '@sm:hidden')}
  </>
  if (props.pending ? !props.canImport : !props.onImport) return download
  return <ControlGroup label={t('exchange')} appearance={appearance}>
    {download}
    {command(t('importRecords'), IconFileImport, props.pending ? undefined : props.onImport, true)}
  </ControlGroup>
}

export function ShellActions({ context, actions, onCreate, createLabel, creating }: ShellActionsProps & {
  context: { t: ShellLabels; dark: boolean }
}) {
  const appearance = { ...defaultAppearance, size: 'sm', fontSize: 'sm', dark: context.dark, tone: 'content', variant: 'subtle' } as const
  if (!actions) {
    if (!onCreate) return null
    const create = {
      label: createLabel ?? context.t('create'), disabled: creating, leading: <IconPlus />, onClick: onCreate,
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
    <ButtonControl key={command.id} appearance={command.tone ? { ...appearance, tone: command.tone } : appearance} label={command.label} leading={command.icon}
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
          <ButtonGroup key={action.id} aria-label={action.label}>
            {action.buttons.map(button)}
            {!!action.more?.length && <ActionMenu label={more} items={action.more} appearance={appearance} />}
          </ButtonGroup>
        )
      })}
    </div>
    <ActionMenu label={more} items={items} appearance={appearance} className="@sm:hidden" />
  </>
}
