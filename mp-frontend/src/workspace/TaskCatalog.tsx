import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { getRecord, queryRecords, RecordRequestError, request, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Alert } from '../ui/feedback/Feedback'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { RecordLabel } from '../ui/RelationPicker'
import { Choice, TextEntry } from './BuilderFields'
import { quiet, useLabels, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { taskObjects, type TaskObject } from './task-model'
import { useTaskEditor } from './TaskEditor'

type Props = { dark: boolean; csrfToken: string; close: () => void }

export function contextTargets(catalog: CatalogItem[]) {
  const internal = new Set<string>([...taskObjects, 'Task', 'User', 'Role', 'Group'])
  return catalog.filter(item => !internal.has(item.object) && item.actions.includes('relate'))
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
    </> : !records.data ? <p role="status">{t('loading')}</p> : <div className="grid min-w-0 gap-1" inert={disabled}>
      <RecordList readOnly label={title} emptyLabel={t('empty')} data={records.data.pages.flatMap(page => page.items)} rowId={row => row.id}>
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

export function TaskContext({ dark, csrfToken, close, row, targets }: Props & { row: RecordRow; targets: CatalogItem[] }) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const [object, choose] = useState(targets[0].object)
  const [target, select] = useState<RecordRow>()
  const client = useQueryClient()
  const save = useMutation({
    ...quiet,
    mutationFn: async (remove: boolean) => {
      if (!target) throw new RecordRequestError(404)
      await request('tasks/context', { method: 'POST', csrfToken, body: {
        id: row.id, version: row.version, object, recordId: target.id, remove,
      } })
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['crm', 'tasks', object] })
      void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })
      close()
    },
  })
  return <FieldSet usage="admin" layout="tile">
    <Modal title={text('context')} open onClose={() => { if (!save.isPending) close() }}>
      <div className="grid w-lg max-w-full gap-3 p-3" inert={save.isPending}>
        <h2 className="font-semibold">{text('context')}</h2>
        <Choice dark={dark} items={targets.map(item => item.object)} value={object} change={key => { choose(key); select(undefined) }}
          label={text('object')} display={name => targets.find(item => item.object === name)?.label || name} />
        {target ? <>
          <RecordLabel dark={dark} size="xs" record={{ object, id: target.id, label: recordName(target), canOpen: false }} />
          <div className="flex flex-wrap gap-2">
            <ButtonControl label={text('revise')} appearance={dialogSecondary(dark)} onClick={() => select(undefined)} />
            <ButtonControl label={text('unlink')} appearance={dialogSecondary(dark)} onClick={() => save.mutate(true)} />
            <ButtonControl label={text('link')} appearance={{ ...primary, size: 'md' }} onClick={() => save.mutate(false)} />
          </div>
        </> : <Picker key={object} object={object} dark={dark} csrfToken={csrfToken} disabled={false} select={select} />}
        {save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
      </div>
    </Modal>
  </FieldSet>
}
