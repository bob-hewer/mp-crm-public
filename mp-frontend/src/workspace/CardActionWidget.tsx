import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { usePublishedActions, useRecordAction, WorkflowDialog, type WorkflowSelection } from './Actions'
import { LaunchButton } from './WorkflowButton'
import { useLabels, type Screen } from './runtime'

export function CardActionWidget({ dark, csrfToken, schema, id, disabled }: Screen & { id: string; disabled?: boolean }) {
  const { action, t, problem, i18n } = useLabels(dark)
  const [picked, pick] = useState<WorkflowSelection>()
  const actions = usePublishedActions(true)
  const direct = useRecordAction(dark, csrfToken)
  if (actions.isError) return <>
    <Alert dark={dark} tone="error" title={problem(actions.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void actions.refetch()} />
  </>
  if (!actions.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const visible = actions.data.filter(item => item.object === schema.object && item.scope === 'record')
  return <FieldSet usage="admin" layout="tile">
    <div className="flex flex-wrap gap-1">
      {visible.map(item => {
        const title = item.button?.label || item.label || i18n._('workflows.action')
        return <LaunchButton key={item.key} dark={dark} button={item.button} label={title} disabled={disabled || direct.busy}
          onClick={() => direct.launch(item, id, () => pick({ title, action: item }))} />
      })}
      {!visible.length && <p className="text-sm text-muted">{t('empty')}</p>}
    </div>
    {direct.feedback}
    {picked && <WorkflowDialog id={id} paused={disabled} dark={dark} csrfToken={csrfToken} picked={picked} close={() => pick(undefined)} />}
  </FieldSet>
}
