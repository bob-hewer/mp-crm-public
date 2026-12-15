import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { usePublishedActions, WorkflowDialog, type WorkflowSelection } from './Actions'
import { LaunchButton } from './WorkflowButton'
import { useLabels, type Screen } from './runtime'

export function CardActionWidget({ dark, csrfToken, schema, id }: Screen & { id: string }) {
  const { action, t, problem } = useLabels(dark)
  const [picked, pick] = useState<WorkflowSelection>()
  const actions = usePublishedActions(true)
  if (actions.isError) return <>
    <Alert dark={dark} tone="error" title={problem(actions.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void actions.refetch()} />
  </>
  if (!actions.data) return <p role="status">{t('loading')}</p>
  const visible = actions.data.filter(item => item.object === schema.object && item.scope === 'record')
  return <FieldSet usage="admin" layout="tile">
    <div className="flex flex-wrap gap-1">
      {visible.map(item => {
        const title = item.button?.label || item.label || item.key
        return <LaunchButton key={item.key} dark={dark} button={item.button} label={title}
          onClick={() => pick({ title, action: item })} />
      })}
      {!visible.length && <p className="text-sm text-muted">{t('empty')}</p>}
    </div>
    {picked && <WorkflowDialog id={id} dark={dark} csrfToken={csrfToken} picked={picked} close={() => pick(undefined)} />}
  </FieldSet>
}
