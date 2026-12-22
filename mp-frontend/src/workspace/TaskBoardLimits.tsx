import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { getRecordFields, RecordRequestError, recordRow, request, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useBoardSourceGuard } from './BoardSettings'
import { TextEntry } from './BuilderFields'
import { usePipelineLabels } from './pipeline-labels'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import { canPlanTaskField, editableTaskField, useTaskCommandKey, type TaskGrant } from './task-model'

const limits = ['wipLimit', 'wipLimitPerAssignee'] as const
type Limit = typeof limits[number]
type Props = Screen & { id: string; grant: TaskGrant; close: () => void }

export function TaskBoardLimits({ dark, schema, csrfToken, id, grant, close }: Props) {
  const { t, primary, problem } = useLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const fields = limits.filter(key => editableTaskField(schema, key, false))
  const source = useQuery({
    ...quiet, enabled: !!fields.length, queryKey: ['crm', 'task-catalog', subject, 'TaskBoard', id, grant.version, fields],
    queryFn: ({ signal }) => getRecordFields('TaskBoard', id, fields, csrfToken, signal),
  })
  function refresh() {
    close()
    for (const name of ['task-catalog', 'task-workspace', 'task-editor']) {
      void client.invalidateQueries({ queryKey: ['crm', name] })
    }
    void client.invalidateQueries({ queryKey: ['crm', 'rights', 'TaskBoard'] })
  }
  if (!fields.length) return null
  if (source.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  if (source.isError || source.data.version !== grant.version) return <>
    <Alert dark={dark} tone="error" title={source.error ? problem(source.error) : t('conflict')} />
    <ButtonControl appearance={primary} label={t('reload')} onClick={refresh} />
  </>
  const allowed = fields.filter(key => canPlanTaskField(schema, source.data, grant, key))
  return allowed.length ? <Editor key={id + ':' + grant.version} row={source.data} dark={dark}
    csrfToken={csrfToken} fields={allowed} refresh={refresh} /> : null
}

function Editor({ dark, csrfToken, row, fields, refresh }: Pick<Screen, 'dark' | 'csrfToken'> & {
  row: RecordRow; fields: Limit[]; refresh: () => void
}) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const pipe = usePipelineLabels(dark)
  const [draft, change] = useState(() => ({
    wipLimit: String(row.values.wipLimit ?? ''), wipLimitPerAssignee: String(row.values.wipLimitPerAssignee ?? ''),
  }))
  const [confirming, confirm] = useState(false)
  const [attempted, attempt] = useState(false)
  const keyFor = useTaskCommandKey()
  const valid = (value: string) => !value || /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647
  const changed = fields.filter(key => draft[key] !== String(row.values[key] ?? ''))
  const save = useMutation({
    ...quiet,
    mutationFn: async () => {
      const values = Object.fromEntries(changed.map(key => [key, draft[key] ? Number(draft[key]) : null]))
      const body = { version: row.version, values }
      const saved = recordRow.parse(await request('records/TaskBoard/' + row.id, {
        method: 'PATCH', csrfToken, idempotencyKey: keyFor(body), body,
      }))
      if (saved.id !== row.id || saved.version <= row.version) throw new RecordRequestError(409)
    },
    onSuccess: refresh,
  })
  useBoardSourceGuard(!!changed.length, save.isPending)
  const error = save.error
  const stale = error instanceof RecordRequestError && [401, 403, 404, 409].includes(error.status)
  const capacity = error instanceof RecordRequestError && error.issues.some(issue => issue.code === 'task_wip')
  return <section className="grid gap-3">
    <h2 className="font-semibold">{t('boardLimit')}</h2>
    <p className="text-sm text-muted">{t('taskLimitScope')}</p>
    <fieldset disabled={save.isPending || stale} className="grid gap-3 @lg:grid-cols-2">
      {fields.map(key => <TextEntry key={key} dark={dark} required={false} inputMode="numeric" value={draft[key]}
        label={key === 'wipLimit' ? t('boardWip') : pipe.t('perAssignee')}
        change={value => change(current => ({ ...current, [key]: value }))}
        issue={!attempted || valid(draft[key]) ? undefined : t('taskLimitRange')} />)}
    </fieldset>
    {error && <Alert dark={dark} tone="error" title={capacity ? i18n._('tasks.task_wip') : problem(error)} />}
    <div className="flex justify-end">
      {stale ? <ButtonControl appearance={primary} label={t('reload')} onClick={refresh} /> :
        <ButtonControl appearance={primary} label={t('applyLimits')} disabled={save.isPending || !changed.length}
          onClick={() => {
            attempt(true)
            if (fields.every(key => valid(draft[key]))) confirm(true)
          }} />}
    </div>
    {confirming && <MessageDialog open dark={dark} tone="warning" title={t('applyLimits')}
      description={t('taskLimitScope')} cancelLabel={t('cancel')} onClose={() => confirm(false)}
      confirm={{ label: t('confirm'), onClick: () => { confirm(false); save.mutate() } }} />}
  </section>
}
