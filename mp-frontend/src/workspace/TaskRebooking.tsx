import { useMutation, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { getRecordFields, RecordRequestError, type Rebooking, type RecordRow, type ResolveRebooking } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { moveTimeoutMs } from './board-move'
import { usePlanningLabels } from './planning-labels'
import { quiet, useSubject } from './runtime'
import { taskPlan, type TaskChange } from './task-model'
import type { TaskPreview } from './TaskPlanReview'
import { useBoardResources } from './useBoardResources'
import { useSelectedResources } from './usePlanningResources'
import { isWipOnly, resourceName, sectionIdOf, useResourceSections } from './useResourceSections'

const details = z.object({ boardId: z.guid(), bookingId: z.guid(), bookingVersion: z.int().positive() })
type Prompt = z.infer<typeof details> & {
  assignee: string
  listTask?: string
  confirm: (choice: Rebooking) => Promise<void>
  cancel: () => void
  timeout?: () => void
}

function rebookingRequest(error: unknown) {
  const issue = error instanceof RecordRequestError && error.issues.find(item =>
    item.object === 'Task' && item.code === 'task_rebook')
  const info = details.safeParse(issue && issue.params)
  if (!info.success || !issue || !issue.id || !z.guid().safeParse(issue.id).success) throw error
  return { ...info.data, task: issue.id }
}

// Only the server can request the next role. Task edits preview the plan,
// while a list retries the entire atomic command with every choice so far.
export function useTaskRebooking(dark: boolean, csrfToken: string) {
  const [prompt, show] = useState<Prompt>()
  const current = useRef<Prompt | undefined>(undefined)
  useEffect(() => () => current.current?.cancel(), [])
  const ask = useCallback(<T,>(info: z.infer<typeof details> & { listTask?: string }, assignee: string,
    confirm: (choice: Rebooking) => Promise<T>, stopMove?: (error: unknown) => boolean) =>
    new Promise<T | undefined>((accept, reject) => {
      function finish(result?: T, error?: unknown) {
        if (current.current !== next) return
        current.current = undefined
        show(undefined)
        if (error) reject(error)
        else accept(result)
      }
      const next: Prompt = {
        ...info, assignee, cancel: () => finish(),
        timeout: stopMove && (() => finish(undefined, new DOMException('Board move timed out', 'TimeoutError'))),
        async confirm(choice) {
          try { finish(await confirm(choice)) } catch (error) {
            // A role conflict can be corrected here. Never repeat a submitted move.
            if (!stopMove?.(error)) throw error
            finish(undefined, error)
          }
        },
      }
      current.current = next
      show(next)
    }), [])
  const resolve = useCallback(<T,>(error: unknown, changes: TaskChange[], check: (next: TaskChange[]) => Promise<T>,
    stopMove?: (error: unknown) => boolean) => {
    const info = rebookingRequest(error)
    const change = changes.find(item => item.id === info.task && !item.rebook)
    const assignee = change?.values.assigneeId
    if (typeof assignee !== 'string' || current.current) throw error
    return ask(info, assignee, rebook =>
      check(changes.map(item => item.id === info.task ? { ...item, rebook } : item)), stopMove)
  }, [ask])
  function resolveAssignment(error: unknown, assignee: string, choices: Record<string, Rebooking>) {
    const info = rebookingRequest(error)
    if (Object.hasOwn(choices, info.task) || current.current) throw error
    return ask({ ...info, listTask: info.task }, assignee, async rebook => ({ task: info.task, rebook }))
  }
  const check = useCallback(async (changes: TaskChange[], signal?: AbortSignal): Promise<TaskPreview> =>
    ({ changes, rows: await taskPlan(changes, csrfToken, undefined, signal), key: crypto.randomUUID() }), [csrfToken])
  async function preview(changes: TaskChange[]) {
    try {
      return await check(changes)
    } catch (error) {
      return resolve(error, changes, check)
    }
  }
  const resolveRebooking = useCallback<ResolveRebooking>(async (error, change) =>
    (await resolve(error, [change], check))?.changes[0].rebook, [resolve, check])
  return { preview, check, resolve, resolveRebooking, resolveAssignment,
    dialog: prompt && <TaskRebooking key={prompt.bookingId} prompt={prompt} dark={dark} csrfToken={csrfToken} /> }
}

function TaskRebooking({ prompt, dark, csrfToken }: { prompt: Prompt; dark: boolean; csrfToken: string }) {
  const { t, primary, problem } = usePlanningLabels(dark)
  const subject = useSubject()
  const task = useQuery({
    ...quiet, queryKey: ['crm', 'rebooking-title', subject, prompt.listTask], enabled: !!prompt.listTask,
    queryFn: ({ signal }) => getRecordFields('Task', prompt.listTask!, ['name'], csrfToken, signal),
  })
  const name = task.isSuccess && task.data.ruleStates?.name?.visible !== false && task.data.values.name
  const board = useBoardResources(prompt.boardId, csrfToken)
  const resources = useSelectedResources([...board.ids])
  const people = resources.data?.filter(row => !row.bookingRestricted && row.values.kind === 'person' &&
    row.ruleStates?.contact?.visible !== false && row.relationAccess?.contact?.canOpen &&
    row.values.contactId === prompt.assignee) ?? []
  const grouped = people.some(sectionIdOf)
  const sections = useResourceSections(csrfToken, grouped)
  const loading = task.isLoading || board.loading || resources.isLoading || grouped && sections.isPending
  useEffect(() => {
    if (!loading || !prompt.timeout) return
    const timer = setTimeout(prompt.timeout, moveTimeoutMs)
    return () => clearTimeout(timer)
  }, [loading, prompt])
  const roles = people.filter(row => !isWipOnly(row, sections.data))
  const [selected, choose] = useState<string>()
  const role = roles.length === 1 ? roles[0] : roles.find(row => row.id === selected)
  const check = useMutation({
    ...quiet,
    mutationFn: ({ id, version }: RecordRow) => prompt.confirm({
      booking: { id: prompt.bookingId, version: prompt.bookingVersion }, performer: { id, version },
    }),
  })
  const error = board.error ?? resources.error ?? check.error
  const cancel = () => { if (!check.isPending) prompt.cancel() }
  return <Modal title={t('rebook')} open onClose={cancel}>
    <FieldSet usage="admin" layout="tile">
      <div className="grid w-96 max-w-full gap-3 p-4">
        <h2 className="font-semibold">{t('rebook')}</h2>
        {prompt.listTask && !task.isLoading && <p className="wrap-anywhere">{t('task')} · {
          typeof name === 'string' && name.trim() ? name : prompt.listTask
        }</p>}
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
