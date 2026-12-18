import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { type RecordRow } from '../records'
import type { RelationValue } from '../ui/RelationControl'
import { TaskContextField } from './TaskContextField'
import { ButtonControl } from '../ui/ActionControls'
import { useInputLabels } from './input-labels'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { contextTargets } from './TaskCatalog'
import { catalogQuery, quiet, useLabels, useSubject } from './runtime'
import { changeTaskContexts, taskContextChanges, taskContextItems, type useTaskContexts } from './task-context-model'

export type TaskContextSource = {
  query: ReturnType<typeof useTaskContexts>
  pages?: NonNullable<ReturnType<typeof useTaskContexts>['data']>['pages']
  version: number
}

export default function TaskLinks({ dark, csrfToken, query, pages, row, writable, pending, onOpen, caption }: {
  dark: boolean; csrfToken: string; row: RecordRow; writable: boolean; caption: string
  pending?: boolean
  onOpen?: (object: string, id: string) => void
} & Pick<TaskContextSource, 'query' | 'pages'>) {
  const { t, i18n, action, problem } = useLabels(dark)
  const { t: input } = useInputLabels()
  const subject = useSubject()
  const client = useQueryClient()
  const first = pages?.[0]
  const canAttach = writable && !!first?.canAttach
  const catalog = useQuery({ ...catalogQuery(subject, i18n.locale), refetchOnMount: false,
    enabled: !!first?.items.length || canAttach })
  // An imported CRM task without an owner can accept exactly one record
  // from its original CRM workspace. A present owner is always protected.
  const targets = canAttach ? contextTargets(catalog.data?.items ?? [])
    .filter(entry => first.multiple || !first.items.length && first.scope === 'crm:' + entry.object)
    .map(entry => entry.object) : []
  const mutationKey = ['crm', 'change-task-contexts', subject, row.id]
  const saving = useIsMutating({ mutationKey }) > 0
  const change = useMutation({
    ...quiet, mutationKey,
    mutationFn: (changes: ReturnType<typeof taskContextChanges>) => changeTaskContexts(client, csrfToken, row, changes),
  })
  const { hasNextPage, fetchNextPage, isFetching, isError } = query
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage({ cancelRefetch: false })
  }, [hasNextPage, isFetching, isError, fetchNextPage, pages?.length])
  if (query.isError) return <>
    <Alert dark={dark} tone="error" title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void query.refetch()} />
  </>
  if (!pages || !first) return <ShellLoading>{t('loading')}</ShellLoading>
  const items = taskContextItems(pages)
  const values = items.map(item => ({ id: item.id, object: item.object, label: item.title || input('recordLabel'),
    canOpen: true, removable: !!item.removable }))
  // Never apply a selection against an incomplete or retained page.
  const locked = pending || saving || !query.isSuccess || isFetching || hasNextPage
  const shared = { dark, csrfToken, caption, onOpen, targets, readOnly: !targets.length, disabled: locked && !!targets.length }
  function apply(next: readonly RelationValue[]) {
    if (locked || !targets.length || client.isMutating({ mutationKey })) return
    const changes = taskContextChanges(items, next, targets)
    if (changes.length) change.mutate(changes)
  }
  return <div className="w-full min-w-0">
    {first.multiple
      ? <TaskContextField {...shared} multiple values={values} change={apply} />
      : <TaskContextField {...shared} value={values[0] ?? null} change={record => { if (record) apply([record]) }} />}
    {canAttach && catalog.isError && <>
      <Alert dark={dark} tone="error" title={problem(catalog.error)} />
      <ButtonControl appearance={action} label={t('retry')} onClick={() => void catalog.refetch()} />
    </>}
    {change.isError && <Alert dark={dark} tone="error" title={problem(change.error)} />}
  </div>
}
