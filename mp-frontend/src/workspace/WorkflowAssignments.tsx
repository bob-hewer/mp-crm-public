import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconRoute } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import type { z } from 'zod'
import { RecordRequestError } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CardMain, CardTitleFrame, RecordCard } from '../ui/card/CardFrame'
import { CardHeader } from '../ui/card/CardHeader'
import { useCardSize } from '../ui/card/card-columns'
import { frameLabels } from '../ui/card/card-frame-labels'
import { initialCardLayout } from '../ui/card/card-layout'
import { Alert } from '../ui/feedback/Feedback'
import { RecordList } from '../ui/records/RecordList'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { type runSchema, WorkflowDialog, workflowInboxPage, workflowNodeTitle, workflowTaskTitle } from './Actions'
import { quiet, useLabels, useSubject } from './runtime'
import { WorkflowRecordLink } from './WorkflowRecordLink'

type Assignment = z.infer<typeof runSchema>

export function useAssignmentList(enabled: boolean, preview: boolean) {
  const subject = useSubject()
  const query = useInfiniteQuery({
    ...quiet, enabled, queryKey: ['crm', 'workflowAssignments', subject, preview ? 'preview' : 'list'], initialPageParam: '',
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: preview ? '1' : '50' })
      if (pageParam) params.set('cursor', pageParam)
      const page = await workflowInboxPage(signal, params)
      if (page.nextCursor === pageParam) throw new RecordRequestError(409)
      return page
    },
    getNextPageParam: page => page.nextCursor,
    refetchInterval: 30000,
  })
  // The next question can replace an earlier one on the same run between reads.
  const rows = new Map<string, Assignment>()
  if (!query.isError) for (const page of query.data?.pages ?? []) {
    for (const task of page.items) if (task.status === 'waiting') rows.set(task.id, task)
  }
  return { query, rows: [...rows.values()] }
}

export function WorkflowAssignments({ dark, list, open }: {
  dark: boolean; list: ReturnType<typeof useAssignmentList>; open: (id: string) => void
}) {
  const { t, i18n, action, problem } = useLabels(dark)
  const w = (key: string) => i18n._('workflows.' + key)
  function details(task: Assignment) {
    const step = workflowNodeTitle(task, w)
    const kind = w(task.approval ? 'approval' : 'form')
    return [task.processLabel || task.process, step, step !== kind && kind, task.recordLabel].filter(Boolean).join(' · ')
  }
  const { query, rows } = list
  if (query.isError) return <div className="flex flex-wrap items-center gap-2">
    <Alert tone="error" dark={dark} title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void query.refetch()} />
  </div>
  return <>
    {!!rows.length && <RecordList readOnly label={i18n._('tasks.assignments')} emptyLabel={w('noTasks')}
      data={rows} rowId={task => task.id} onRowOpen={task => open(task.id)}>
      {task => <>
        <IconRoute aria-hidden className="me-1 size-icon-sm shrink-0 text-accent" />
        <button type="button" className="min-w-0 flex-1 cursor-pointer text-start" onClick={() => open(task.id)}>
          <span className="block truncate font-semibold">{workflowTaskTitle(task, w)}</span>
          <span className="block truncate text-xs text-muted">{details(task)}</span>
        </button>
      </>}
    </RecordList>}
    {query.hasNextPage && <ButtonControl label={i18n._('tasks.moreAssignments')} appearance={action}
      disabled={query.isFetching} onClick={() => void query.fetchNextPage()} />}
  </>
}

export function WorkflowAssignmentCard({ id, dark, csrfToken, close }: {
  id: string; dark: boolean; csrfToken: string; close: () => void
}) {
  const { t, i18n, action, primary, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = frameLabels[locale]
  const size = useCardSize()
  const subject = useSubject()
  const client = useQueryClient()
  const [picked, pick] = useState<Assignment>()
  const [answered, accept] = useState(false)
  // A direct link must not depend on which inbox pages are currently loaded.
  const detail = useQuery({
    ...quiet, queryKey: ['crm', 'workflowAssignments', subject, id],
    queryFn: async ({ signal }) => {
      const page = await workflowInboxPage(signal, new URLSearchParams({ id }))
      return page.items.find(task => task.id === id && task.status === 'waiting') ?? null
    },
    refetchInterval: 5000,
  })
  // The open card sees another tab's answer or a cancellation before the list's next poll.
  const previous = useRef(detail.data)
  useEffect(() => {
    const last = previous.current
    previous.current = detail.data
    if (last === undefined || last === detail.data) return
    if (detail.data) accept(false)
    void client.invalidateQueries({ queryKey: ['crm', 'workflowAssignments', subject, 'list'] }, { cancelRefetch: false })
  }, [client, subject, detail.data])
  const w = (key: string) => i18n._('workflows.' + key)
  const task = detail.isSuccess && detail.data
  const title = task ? workflowTaskTitle(task, w) : i18n._('tasks.TaskLabel')
  const required = i18n._(task && task.approval ? 'tasks.approvalRequired' : 'tasks.formRequired')
  const layout = initialCardLayout
  return <RecordCard label={title} resizeLabel={labels('resizeCard')} layout={layout} size={size} close={close} slideIn>
    <CardHeader layout={layout} t={labels} dark={dark} locale={locale} actions={null}
      close={close} closeLabel={t('close')} zoomLabels={{ expand: t('expand'), collapse: t('collapse') }} />
    <div className="min-h-0 overflow-auto">
      <CardTitleFrame heading={title} layout={layout}><span className="wrap-anywhere">{title}</span></CardTitleFrame>
      <CardMain layout={layout}>
        {detail.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : detail.error ? <>
          <Alert tone="error" dark={dark} title={problem(detail.error)} />
          <ButtonControl appearance={action} label={t('retry')} onClick={() => void detail.refetch()} />
        </> : task ? <div role="group" aria-label={required}
          className="mx-3 mb-2 grid grid-cols-1 justify-items-start gap-2 rounded-lg border border-accent/30 bg-accent/5 p-3">
          <div className="flex items-center gap-2 font-semibold"><IconRoute aria-hidden className="size-icon-sm shrink-0 text-accent" />{required}</div>
          <p className="text-sm wrap-anywhere text-muted">{[task.processLabel || task.process, workflowNodeTitle(task, w)].filter(Boolean).join(' · ')}</p>
          <WorkflowRecordLink run={task} />
          <ButtonControl appearance={{ ...primary, size: 'md' }}
            label={i18n._(task.approval ? 'tasks.reviewDecision' : 'tasks.fillForm')} onClick={() => pick(task)} />
          {task.task?.description && <p className="whitespace-pre-wrap wrap-anywhere">{task.task.description}</p>}
        </div> : <Alert dark={dark} tone={answered ? 'success' : 'info'}
          title={i18n._(answered ? 'flow.answered' : 'tasks.assignmentClosed')} />}
      </CardMain>
    </div>
    {picked && <WorkflowDialog dark={dark} csrfToken={csrfToken} picked={{ task: picked, title: workflowTaskTitle(picked, w) }}
      paused={detail.isError}
      withdrawn={detail.isSuccess && (!task || task.node !== picked.node || task.waitRevision !== picked.waitRevision)}
      close={() => pick(undefined)} onAnswer={() => {
        pick(undefined)
        accept(true)
        previous.current = null
        client.setQueryData(['crm', 'workflowAssignments', subject, id], null)
      }} />}
  </RecordCard>
}
