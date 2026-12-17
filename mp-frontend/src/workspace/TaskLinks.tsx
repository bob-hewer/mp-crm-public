import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type RecordRow } from '../records'
import { TaskContextField } from './TaskContextField'
import { ButtonControl } from '../ui/ActionControls'
import { RelationNavigation } from './RecordRelation'
import { useInputLabels } from './input-labels'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { contextTargets } from './TaskCatalog'
import { catalogQuery, quiet, useLabels, useSubject } from './runtime'
import { attachTaskContext, type useTaskContexts } from './task-context-model'

export default function TaskLinks({ dark, csrfToken, query, pages, row, writable, pending, onOpen }: {
  dark: boolean; csrfToken: string; query: ReturnType<typeof useTaskContexts>; row: RecordRow; writable: boolean
  pages?: NonNullable<ReturnType<typeof useTaskContexts>['data']>['pages']
  pending?: boolean
  onOpen?: (object: string, id: string) => void
}) {
  const { t, i18n, action, problem } = useLabels(dark)
  const { t: input } = useInputLabels()
  const subject = useSubject()
  const client = useQueryClient()
  const catalog = useQuery({ ...catalogQuery(subject, i18n.locale), refetchOnMount: false,
    enabled: !!pages?.[0]?.items.length || writable && !!pages?.[0]?.canAttach, })
  const objects = catalog.data?.items ?? []
  const attach = useMutation({
    ...quiet,
    mutationFn: ({ object, id }: { object: string; id: string }) =>
      attachTaskContext(client, csrfToken, row, object, id),
  })
  const first = pages?.[0]
  const item = first?.items[0]
  const targets = item ? [item.object] : writable && first?.canAttach ? contextTargets(objects).map(entry => entry.object) : []
  if (query.isError) return <>
    <Alert dark={dark} tone="error" title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void query.refetch()} />
  </>
  if (!pages) return <ShellLoading>{t('loading')}</ShellLoading>
  const locked = pending || attach.isPending || query.isFetching
  return <FieldSet usage="card" layout="linear">
    <RelationNavigation onOpen={onOpen}>
      <TaskContextField dark={dark} csrfToken={csrfToken} targets={targets} readOnly={!!item || !targets.length}
        value={item ? { id: item.id, object: item.object, label: item.title || input('recordLabel'), canOpen: true } : null}
        disabled={!item && locked} change={record => {
          if (!item && record?.object && !locked) attach.mutate({ object: record.object, id: record.id })
        }} />
    </RelationNavigation>
    {attach.isError && <Alert dark={dark} tone="error" title={problem(attach.error)} />}
  </FieldSet>
}
