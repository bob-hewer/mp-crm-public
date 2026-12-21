import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useCardActions } from './Actions'
import { LaunchButton } from './WorkflowButton'
import { useLabels, type Screen } from './runtime'

export function CardActionWidget(props: Screen & { id: string; disabled?: boolean }) {
  const { dark } = props
  const { action, t, problem } = useLabels(dark)
  const { catalog: actions, buttons, controls } = useCardActions(props, true, !!props.disabled)
  if (actions.isError) return <>
    <Alert dark={dark} tone="error" title={problem(actions.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void actions.refetch()} />
  </>
  if (!actions.data) return <ShellLoading>{t('loading')}</ShellLoading>
  return <FieldSet usage="admin" layout="tile">
    <div className="flex flex-wrap gap-1">
      {buttons.map(command => <LaunchButton key={command.id} dark={dark} {...command} />)}
      {!buttons.length && <p className="text-sm text-muted">{t('empty')}</p>}
    </div>
    {controls}
  </FieldSet>
}
