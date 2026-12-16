import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { contextTargets, TaskContext } from './TaskCatalog'
import { catalogQuery, quiet, useLabels, useSubject } from './runtime'
import { updateTaskContext, type useTaskContexts } from './task-context-model'

export default function TaskLinks({ dark, csrfToken, query, pages, row, writable, pending, onOpen }: {
  dark: boolean; csrfToken: string; query: ReturnType<typeof useTaskContexts>; row: RecordRow; writable: boolean
  pages?: NonNullable<ReturnType<typeof useTaskContexts>['data']>['pages']
  pending?: boolean
  onOpen?: (object: string, id: string) => void
}) {
  const { t, i18n, action, problem } = useLabels(dark)
  const [adding, add] = useState(false)
  const client = useQueryClient()
  const catalog = useQuery({ ...catalogQuery(useSubject(), i18n.locale), refetchOnMount: false })
  const targets = contextTargets(catalog.data?.items ?? [])
  const detach = useMutation({
    ...quiet,
    mutationFn: ({ object, id }: { object: string; id: string }) =>
      updateTaskContext(client, csrfToken, row, object, id, true),
  })
  if (query.isError) return <>
    <Alert dark={dark} tone="error" title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void query.refetch()} />
  </>
  if (!pages) return <ShellLoading>{t('loading')}</ShellLoading>
  const first = pages[0]
  const locked = pending || query.isPending
  return <div className="grid gap-1" inert={locked}>
    {!first.items.length && <p className="p-1 text-sm text-muted">{t('empty')}</p>}
    {pages.flatMap(page => page.items).map(item => {
      const caption = catalog.data?.items.find(entry => entry.object === item.object)?.label || item.object
      const label = item.title ? caption + ' · ' + item.title : caption
      return <div className="flex min-w-0 items-center justify-between gap-1" key={item.id}>
        <ButtonControl appearance={action} label={label} disabled={!onOpen} onClick={() => onOpen?.(item.object, item.id)} />
        {writable && item.removable && <ButtonControl appearance={action} label={i18n._('tasks.unlink')}
          disabled={detach.isPending} onClick={() => detach.mutate(item)} />}
      </div>
    })}
    {detach.isError && <Alert dark={dark} tone="error" title={problem(detach.error)} />}
    {query.hasNextPage && <ButtonControl appearance={action} label={t('more')} disabled={query.isFetching}
      onClick={() => void query.fetchNextPage()} />}
    {writable && first.canAttach && targets.length > 0 && <>
      <ButtonControl appearance={action} label={i18n._('tasks.context')} disabled={detach.isPending} onClick={() => add(true)} />
      {adding && !locked && <TaskContext dark={dark} csrfToken={csrfToken} row={row} targets={targets} attachOnly close={() => add(false)} />}
    </>}
  </div>
}
