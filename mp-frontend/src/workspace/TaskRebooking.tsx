import { useMutation } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, type RecordRow, type ResolveRebooking } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { usePlanningLabels } from './planning-labels'
import { quiet } from './runtime'
import { taskPlan, type TaskChange } from './task-model'
import type { TaskPreview } from './TaskPlanReview'
import { useBoardResources } from './useBoardResources'
import { useSelectedResources } from './usePlanningResources'
import { isWipOnly, resourceName, sectionIdOf, useResourceSections } from './useResourceSections'

const details = z.object({ boardId: z.guid(), bookingId: z.guid(), bookingVersion: z.int().positive() })
type Prompt = z.infer<typeof details> & {
  assignee: string
  changes: TaskChange[]
  task: string
  finish: (proposal?: TaskPreview) => void
}

// The server asks for a choice only if the task has a synchronized booking
// and the caller can manage it. Ordinary edits never query resource details.
export function useTaskRebooking(dark: boolean, csrfToken: string) {
  const [prompt, show] = useState<Prompt>()
  const current = useRef<Prompt | undefined>(undefined)
  useEffect(() => () => current.current?.finish(), [])
  const resolve = useCallback((error: unknown, changes: TaskChange[]) => {
    const issue = error instanceof RecordRequestError && error.issues.find(item =>
      item.object === 'Task' && item.code === 'task_rebook')
    const info = details.safeParse(issue && issue.params)
    const change = issue && changes.find(item => item.id === issue.id && !item.rebook)
    const assignee = change && change.values.assigneeId
    if (!info.success || !change || typeof assignee !== 'string' || current.current) throw error
    return new Promise<TaskPreview | undefined>(accept => {
      const next: Prompt = { ...info.data, assignee, changes, task: change.id, finish(result) {
        if (current.current !== next) return
        current.current = undefined
        show(undefined)
        accept(result)
      } }
      current.current = next
      show(next)
    })
  }, [])
  async function preview(changes: TaskChange[]) {
    try {
      return { changes, rows: await taskPlan(changes, csrfToken), key: crypto.randomUUID() }
    } catch (error) {
      return resolve(error, changes)
    }
  }
  const resolveRebooking = useCallback<ResolveRebooking>(async (error, change) =>
    (await resolve(error, [change]))?.changes[0].rebook, [resolve])
  return { preview, resolveRebooking, dialog: prompt && <TaskRebooking prompt={prompt} dark={dark} csrfToken={csrfToken} /> }
}

function TaskRebooking({ prompt, dark, csrfToken }: { prompt: Prompt; dark: boolean; csrfToken: string }) {
  const { t, primary, problem } = usePlanningLabels(dark)
  const board = useBoardResources(prompt.boardId, csrfToken)
  const resources = useSelectedResources([...board.ids])
  const people = resources.data?.filter(row => !row.bookingRestricted && row.values.kind === 'person' &&
    row.ruleStates?.contact?.visible !== false && row.relationAccess?.contact?.canOpen &&
    row.values.contactId === prompt.assignee) ?? []
  const grouped = people.some(sectionIdOf)
  const sections = useResourceSections(csrfToken, grouped)
  const loading = board.loading || resources.isLoading || grouped && sections.isPending
  const roles = people.filter(row => !isWipOnly(row, sections.data))
  const [selected, choose] = useState<string>()
  const role = roles.length === 1 ? roles[0] : roles.find(row => row.id === selected)
  const check = useMutation({
    ...quiet,
    mutationFn: async ({ id, version }: RecordRow) => {
      const changes = prompt.changes.map(item => item.id === prompt.task ? { ...item, rebook: {
        booking: { id: prompt.bookingId, version: prompt.bookingVersion }, performer: { id, version },
      } } : item)
      return { changes, rows: await taskPlan(changes, csrfToken), key: crypto.randomUUID() }
    },
    onSuccess: result => prompt.finish(result),
  })
  const error = board.error ?? resources.error ?? check.error
  const cancel = () => { if (!check.isPending) prompt.finish() }
  return <Modal title={t('rebook')} open onClose={cancel}>
    <FieldSet usage="admin" layout="tile">
      <div className="grid w-96 max-w-full gap-3 p-4">
        <h2 className="font-semibold">{t('rebook')}</h2>
        <p>{t('rebookDetails')}</p>
        {loading ? <p>{t('loading')}</p> : roles.length ? <CrmField label={t('performer')} fieldType="enum"
          dark={dark} widthUnits="full" required disabled={check.isPending}>
          {control => <SelectControl {...control} items={roles.map(row => row.id)} value={role?.id ?? null}
            itemLabels={Object.fromEntries(roles.map(row => [row.id, resourceName(row, sections.data)]))}
            emptyLabel={t('none')} onValueChange={id => { check.reset(); choose(id ?? undefined) }} />}
        </CrmField> : !error && <Alert dark={dark} tone="warning" title={t('noRole')} />}
        {!!error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.status === 409
          ? t('rebookBusy') : problem(error)} />}
        <div className="flex flex-wrap justify-end gap-2">
          <ButtonControl appearance={dialogSecondary(dark)} disabled={check.isPending} label={t('cancel')} onClick={cancel} />
          <ButtonControl appearance={primary} disabled={loading || !role || check.isPending || !!board.error || !!resources.error}
            label={t('confirmRebook')} onClick={() => role && check.mutate(role)} />
        </div>
      </div>
    </FieldSet>
  </Modal>
}
