import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { RecordRequestError, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { useTaskRebooking } from './TaskRebooking'
import { TaskBookingConflict, TaskPlanReview, taskIssueText, type TaskPreview } from './TaskPlanReview'
import { quiet, useLabels } from './runtime'
import type { Schema } from './schema'
import { busyBookingTask, canPlanTaskField, keepTaskInBacklog, taskPlan, type TaskChange, type TaskRights } from './task-model'
import type { OrderIssue } from './task-order'

type Props = {
  schema?: Schema
  dark: boolean
  csrfToken: string
  records: ReadonlyMap<string, RecordRow>
  grants: TaskRights
  loading: boolean
  reload: () => void
}

// List and timeline drops keep the source projection unchanged while the
// server checks the plan. A retry reuses both the original versions and key.
export function useTaskPlan({ schema, dark, csrfToken, records, grants, loading, reload }: Props) {
  const { t, i18n, input, primary: action, problem } = useLabels(dark)
  const primary = { ...action, size: input.size, fontSize: input.fontSize }
  const text = (key: string) => i18n._('tasks.' + key)
  const client = useQueryClient()
  const [notice, setNotice] = useState<string>()
  const rebooking = useTaskRebooking(dark, csrfToken)
  const outdated = (plan: TaskPreview) => plan.changes.some(change => {
    const row = records.get(change.id)
    const grant = grants.get(change.id)
    return !schema || row?.version !== change.version ||
      Object.keys(change.values).some(key => !canPlanTaskField(schema, row, grant, key))
  })
  const latest = useRef(outdated)
  useLayoutEffect(() => { latest.current = outdated })
  const preview = useMutation({
    ...quiet,
    mutationFn: rebooking.preview,
    onSuccess(plan) {
      if (plan) apply.mutate(plan)
    },
  })
  const apply = useMutation({
    ...quiet,
    mutationFn: async (proposal: TaskPreview) => {
      if (latest.current(proposal)) throw new RecordRequestError(409)
      return taskPlan(proposal.changes, csrfToken, proposal.key)
    },
    onSuccess() {
      preview.reset()
      for (const key of ['task-workspace', 'tasks', 'rights', 'planning', 'calendar']) {
        void client.invalidateQueries({ queryKey: ['crm', key] })
      }
    },
  })
  const proposal = preview.data
  const stale = proposal && outdated(proposal)
  const busy = loading || apply.isPending || preview.isPending
  function propose(changes: TaskChange[] | OrderIssue | undefined) {
    if (!schema || busy || proposal) return false
    setNotice(undefined)
    preview.reset()
    apply.reset()
    if (!Array.isArray(changes) || changes.length > 200) {
      setNotice(Array.isArray(changes) ? 'planLimit' : changes ?? 'planUnavailable')
      return false
    }
    if (changes.length) preview.mutate(changes)
    return true
  }
  function refresh() {
    setNotice(undefined)
    preview.reset()
    apply.reset()
    reload()
  }
  function failure(error: unknown, changes?: TaskChange[]) {
    const occupied = busyBookingTask(error)
    if (occupied && changes?.some(change => change.id === occupied)) {
      return <TaskBookingConflict inline={!!proposal} dark={dark} disabled={busy || !!stale}
        keep={() => {
          apply.reset()
          preview.mutate(keepTaskInBacklog(changes, occupied))
        }} />
    }
    return <Alert dark={dark} tone="error" title={problem(error)}
      description={error instanceof RecordRequestError ? taskIssueText(error.issues, i18n) : undefined} />
  }
  const conflict = apply.error instanceof RecordRequestError && apply.error.status === 409
  const feedback = <>
    {rebooking.dialog}
    {notice && <Alert dark={dark} tone="warning" title={text(notice)} />}
    {preview.error && failure(preview.error, preview.variables)}
    {proposal && schema && apply.error && <Modal open onClose={() => {
      if (stale || conflict) refresh()
      else preview.reset()
    }} title={text('preview')}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3">
        {stale ? <Alert dark={dark} tone="warning" title={t('conflict')} /> :
          <TaskPlanReview schema={schema} preview={proposal} source={id => records.get(id)?.values} />}
        {!stale && failure(apply.error, proposal.changes)}
        <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-divider bg-surface py-2">
          {stale || conflict ? <ButtonControl label={t('reload')} appearance={primary} onClick={refresh} /> : <>
            <ButtonControl label={t('cancel')} appearance={input} onClick={() => preview.reset()} />
            <ButtonControl label={t('retry')} appearance={primary} disabled={busy} onClick={() => apply.mutate(proposal)} />
          </>}
        </div>
      </div>
    </Modal>}
  </>
  return { busy, feedback, failure, propose, refresh }
}
