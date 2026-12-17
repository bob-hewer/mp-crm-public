import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { getRecord, queryRecords, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Alert } from '../ui/feedback/Feedback'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { RecordLabel } from '../ui/RelationPicker'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { TextEntry } from './BuilderFields'
import { quiet, useLabels, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { taskObjects, type TaskObject } from './task-model'
import { useTaskEditor } from './TaskEditor'

type Props = { dark: boolean; csrfToken: string; close: () => void }

export function contextTargets(catalog: CatalogItem[]) {
  const internal = new Set<string>([...taskObjects, 'Task', 'User', 'Role', 'Group'])
  return catalog.filter(item => !item.serviceOnly && !internal.has(item.object) && item.actions.includes('relate'))
}

function recordName(row: RecordRow) {
  const entry = Object.entries(row.values).find(([key, value]) =>
    row.ruleStates?.[key]?.visible !== false && typeof value === 'string' && value.trim())
  return entry ? String(entry[1]) : row.id
}

function Picker({ object, dark, csrfToken, disabled, select }: Omit<Props, 'close'> & {
  object: string; disabled: boolean; select: (row: RecordRow) => void
}) {
  const { t, i18n, problem } = useLabels(dark)
  const [query, change] = useState('')
  const [search, find] = useState('')
  const subject = useSubject()
  const records = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'task-catalog', subject, object, search], initialPageParam: '',
    queryFn: ({ pageParam, signal }) => queryRecords(object, {
      search: search || undefined, cursor: pageParam || undefined, limit: 50, includeAvatar: false, includeCover: false,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor,
  })
  const title = i18n._('tasks.search')
  return <>
    <form className="flex items-end gap-2" onSubmit={event => { event.preventDefault(); find(query.trim()) }}>
      <div className="min-w-0 flex-1"><TextEntry dark={dark} label={title} value={query} change={change} required={false} /></div>
      <ButtonControl label={title} appearance={dialogSecondary(dark)} type="submit" disabled={records.isFetching} />
    </form>
    {records.isError ? <>
      <Alert dark={dark} tone="error" title={problem(records.error)} />
      <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void records.refetch()} />
    </> : !records.data ? <ShellLoading>{t('loading')}</ShellLoading> : <div className="grid min-w-0 gap-1" inert={disabled}>
      <RecordList readOnly onRowOpen={select} label={title} emptyLabel={t('empty')} data={records.data.pages.flatMap(page => page.items)} rowId={row => row.id}>
        {row => <RecordLine title={recordName(row)} layout="twoLines" onOpen={() => select(row)}
          status={null} amount={null} date={null} person={null} reference={null} detail={null} />}
      </RecordList>
      {records.hasNextPage && <ButtonControl label={t('more')} appearance={dialogSecondary(dark)}
        disabled={records.isFetching} onClick={() => void records.fetchNextPage()} />}
    </div>}
  </>
}

export function TaskCatalog({ dark, csrfToken, close, item }: Props & { item: CatalogItem & { object: Exclude<TaskObject, 'Task'> } }) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const editor = useTaskEditor({ dark, csrfToken })
  const title = i18n._('tasks.' + item.object)
  const selected = useMutation({
    ...quiet,
    mutationFn: async (target: RecordRow) => {
      const row = await getRecord(item.object, target.id)
      if (row.version !== target.version) throw new RecordRequestError(409)
      return row
    },
    onSuccess: row => editor.show({ object: item.object, mode: item.object, row }),
  })
  const busy = selected.isPending || editor.busy
  return <FieldSet usage="admin" layout="tile">
    <Modal title={title} open onClose={() => { if (!busy) close() }}>
      <div className="grid w-lg max-w-full gap-3 p-3">
        <h2 className="font-semibold">{title}</h2>
        {selected.isError && <Alert dark={dark} tone="error" title={problem(selected.error)} />}
        {item.actions.includes('create') && <ButtonControl appearance={{ ...primary, size: 'md' }} label={i18n._('tasks.create')}
          onClick={() => editor.create({ object: item.object })} disabled={busy} />}
        {item.actions.includes('update') && <Picker dark={dark} csrfToken={csrfToken} object={item.object}
          disabled={busy} select={row => selected.mutate(row)} />}
        <ButtonControl appearance={dialogSecondary(dark)} label={t('close')} disabled={busy} onClick={close} />
        {editor.content}
      </div>
    </Modal>
  </FieldSet>
}
