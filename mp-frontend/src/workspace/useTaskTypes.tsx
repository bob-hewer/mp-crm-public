import { hashKey, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { createRecordPatcher, queryRecords, recordRow, RecordRequestError, request, type RecordProjection, type RecordRow, type RecordValues } from '../records'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { LocalSearch } from '../ui/shell/ShellSearch'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice } from './BuilderFields'
import { Lifecycle } from './Trash'
import { RecordInput } from './RecordInput'
import { taskField, taskIssueText } from './TaskPlanReview'
import { usePageRights } from './page-rights'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { options, type CatalogItem } from './schema'
import { canPlanTaskField, editableTaskField, refreshTaskViews, taskName, taskSections } from './task-model'
import { useListBoards } from './useListBoards'

type Props = { dark: boolean; csrfToken: string; item?: CatalogItem; scope: string; boards: boolean }

// A record filter has room for 64 nodes including the OR and the boardless
// types. Finish each batch's cursor before proceeding to the next boards.
const batch = 62

export function useTaskTypes({ dark, csrfToken, scope, item, boards: readable }: Props) {
  const { i18n, t, action, primary, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const { choose, dialog } = useEditConflict(dark, i18n.locale)
  const subject = useSubject()
  const [search, find] = useState('')
  const client = useQueryClient()
  const schema = useQuery({ ...schemaQuery(subject, 'TaskType', i18n.locale), enabled: !!item })
  const scoped = !!item && readable && !!schema.data?.fields.board
  const { list, boards, visible, selected, failed: boardFailure } = useListBoards(scope, scoped, csrfToken)
  useEffect(() => {
    if (scoped && boards.hasNextPage && !boards.isFetching && !boards.isError) void boards.fetchNextPage()
  }, [scoped, boards.hasNextPage, boards.isFetching, boards.isError, boards.fetchNextPage])
  const names = new Map((scoped ? visible : []).map(row => [row.id, taskName(row)]))
  const ids = [...names.keys()]
  const fields = taskSections.TaskType.filter(name => schema.data?.fields[name] && (name !== 'board' || scoped))
  const ready = !!item && schema.isSuccess && (!scoped || !boardFailure && boards.isSuccess && !boards.hasNextPage &&
    !list.isFetching && !selected.isFetching)
  const types = useInfiniteQuery({
    ...quiet, enabled: ready, queryKey: ['crm', 'task-catalog', subject, 'TaskType', scope, fields, scoped, ids, search.trim()],
    initialPageParam: { start: 0, cursor: '' },
    queryFn: ({ pageParam: { start, cursor }, signal }) => {
      const args: object[] = ids.slice(start, start + batch).map(value => ({ field: 'board', op: 'has', value }))
      if (!start) args.push({ field: 'board', op: 'isNull' })
      return queryRecords('TaskType', {
        fields, search: search.trim() || undefined, cursor: cursor || undefined, limit: 100, includeAvatar: false, includeCover: false,
        filter: !scoped ? undefined : args.length === 1 ? args[0] : { op: 'or', args },
      }, csrfToken, signal)
    },
    getNextPageParam: (page, _, { start }) => page.nextCursor ? { start, cursor: page.nextCursor } :
      start + batch < ids.length ? { start: start + batch, cursor: '' } : undefined,
  })
  const pages = types.data?.pages ?? []
  const manage = item?.actions.some(action => action === 'update' || action === 'delete')
  const { grants, rights } = usePageRights(manage && ready ? schema.data : undefined, pages, csrfToken)
  const failures = [schema, scoped ? boardFailure : undefined, types, ...rights].filter(result => result?.isError)
  const failed = failures[0]
  const retry = failed && <Alert dark={dark} tone="error" title={problem(failed.error) + ' · ' + t('retry')}
    onClick={() => { for (const failure of failures) void failure?.refetch() }} />
  const rows = pages.flatMap(page => page.items)
  function writable(row: RecordRow) {
    const grant = grants.get(row.id)
    return fields.filter(name => schema.data && canPlanTaskField(schema.data, row, grant, name) &&
      Object.hasOwn(row.values, name === 'board' ? 'boardId' : name))
  }
  const creatable = fields.filter(name => item?.actions.includes('create') && schema.data && editableTaskField(schema.data, name, true) &&
    (name !== 'board' || item.actions.includes('relate')))
  const [removing, remove] = useState<RecordRow>()
  const [editing, edit] = useState<RecordRow | 'new'>()
  const creating = editing === 'new'
  const [patch, change] = useState<RecordValues>({})
  const [invalid, report] = useState<Record<string, string | undefined>>({})
  const key = useRef<{ hash: string; id: string }>(undefined)
  const allowed = creating ? creatable : editing ? writable(editing) : []
  const dirty = !!Object.keys(patch).length || Object.values(invalid).some(Boolean)
  // The record schema omits defaults. Show the factory workload only when
  // the field offers it. Omit untouched values from the write.
  const workload = schema.data?.fields.personMode
  const initialMode = workload && options(workload).find(item => item.active && item.key === 'wip')?.key
  const source = creating ? { id: '', values: { personMode: initialMode ?? null } } : editing
  const current: RecordProjection | undefined = source && { ...source, object: 'TaskType', values: { ...source.values, ...patch } }
  function refresh() {
    void refreshTaskViews(client)
    for (const queryKey of [['task-catalog', subject, 'TaskType'], ['task-type'],
      ['candidates', subject, 'TaskType'], ['trash-overview']]) void client.invalidateQueries({ queryKey: ['crm', ...queryKey] })
  }
  const save = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (!editing) throw new RecordRequestError(409)
      const path = 'records/TaskType'
      if (!creating) {
        const update = createRecordPatcher({ object: 'TaskType', id: editing.id, version: editing.version, csrfToken })
        const independent = Object.fromEntries(Object.keys(patch).map(key => {
          const field = key === 'boardId' ? 'board' : key
          return [key, { field, label: text('field.' + field) }]
        }))
        return update(patch, { base: editing.values, independent, choose })
      }
      const body = { values: patch }
      const hash = hashKey([path, body])
      if (key.current?.hash !== hash) key.current = { hash, id: crypto.randomUUID() }
      return recordRow.parse(await request(path, {
        method: 'POST', body, csrfToken, idempotencyKey: key.current.id,
      }))
    },
    onSuccess: () => {
      close()
      refresh()
    },
  })
  function close() {
    edit(undefined)
    change({})
    report({})
    save.reset()
    key.current = undefined
  }
  const disabled = save.isPending || !Object.keys(patch).length || Object.values(invalid).some(Boolean) ||
    Object.keys(patch).some(key => !allowed.includes(key === 'boardId' ? 'board' : key)) ||
    (creating || 'name' in patch) && !String(patch.name ?? '').trim() ||
    typeof patch.boardId === 'string' && !names.has(patch.boardId)
  function submit() {
    if (!disabled) save.mutate()
  }
  function commands(row: RecordRow) {
    const items: Command[] = []
    if (writable(row).length) items.push({ id: 'edit', label: t('edit'), onClick: () => edit(row) })
    const grant = grants.get(row.id)
    if (grant?.version === row.version && grant.actions.includes('delete')) {
      items.push({ id: 'delete', label: i18n._('navigation.delete'), tone: 'danger', onClick: () => remove(row) })
    }
    const label = t('more') + ' · ' + taskName(row)
    return !!items.length && <ActionMenu label={label} appearance={action} items={items}
      ellipsis trigger={<MoreButton aria-label={label} />} />
  }
  function changeValues(values: RecordValues) {
    save.reset()
    change(old => ({ ...old, ...values }))
  }
  const boardId = current?.values.boardId
  const content = current && schema.data ? <div className="grid min-w-0 gap-2">
    <h3 className="text-sm font-semibold">{text('TaskTypeLabel')}{editing && !creating && ' · ' + taskName(editing)}</h3>
    {dialog}
    {save.error && !(save.error instanceof EditCancelled) && <Alert dark={dark} tone="error" title={save.error instanceof RecordRequestError && save.error.issues.length
      ? taskIssueText(save.error.issues, i18n) : problem(save.error)} />}
    {retry ?? (!allowed.length && (rights.some(query => query.isFetching) ? <ShellLoading>{t('loading')}</ShellLoading> :
      <Alert dark={dark} tone="warning" title={t('denied')} />))}
    {allowed.map(name => name === 'board' ?
      <Choice key={name} dark={dark} label={text('field.board')} items={['none', ...ids]}
        description={boardId ? undefined : text('unboundTypeHint')}
        display={id => names.get(id) ?? text('noBoard')} value={typeof boardId === 'string' ? boardId : 'none'}
        change={id => changeValues({ boardId: id === 'none' ? null : id })} /> :
      <RecordInput key={name} dark={dark} name={name} mode={creating ? 'create' : 'admin'} row={current} csrfToken={csrfToken}
        field={taskField(name, schema.data.fields[name], text)} onChange={changeValues}
        hideLabel={name === 'requireOutcome' && schema.data.fields[name].settings?.displayMode !== 'select'}
        onInvalid={(key, issue) => report(old => ({ ...old, [key]: issue }))} />)}
  </div> : <div className="grid min-w-0 gap-2">
    {removing && schema.data && <Lifecycle key={removing.id} schema={schema.data} dark={dark} csrfToken={csrfToken} row={removing}
      operation="delete" onDismiss={() => remove(undefined)} done={() => { remove(undefined); refresh() }} />}
    <div className="flex items-center justify-end gap-2">
      {ready && creatable.includes('name') && <ButtonControl label={text('create')} appearance={primary}
        onClick={() => edit('new')} />}
      <LocalSearch dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'} value={search} onSearch={find} />
    </div>
    {retry ?? (!ready || !types.data ? <ShellLoading>{t('loading')}</ShellLoading> :
      !rows.length ? <p className="text-sm text-muted">{t('empty')}</p> :
        <ul aria-label={text('TaskType')} className="divide-y divide-divider">
          {rows.map(row => {
            const { boardId, personMode, requireOutcome } = row.values
            const details = [
              scoped && row.ruleStates?.board?.visible !== false && (typeof boardId === 'string' ? names.get(boardId) : text('noBoard')),
              row.ruleStates?.personMode?.visible !== false && typeof personMode === 'string' && text(personMode),
              row.ruleStates?.requireOutcome?.visible !== false && requireOutcome === true && text('field.requireOutcome'),
            ]
            return <li key={row.id} className="flex min-w-0 items-center gap-2 py-2">
              <div className="min-w-0 flex-1 wrap-anywhere">
                <strong>{taskName(row)}</strong>
                <p className="text-sm text-muted">{details.filter(Boolean).join(' · ')}</p>
              </div>
              {commands(row)}
            </li>
          })}
        </ul>)}
    {types.hasNextPage && <ButtonControl label={t('more')} appearance={action}
      disabled={types.isFetching} onClick={() => void types.fetchNextPage()} />}
  </div>
  return { content, editing: !!editing, dirty, busy: save.isPending, submit, disabled, close,
    actions: editing && <ButtonControl type="submit" label={text(creating ? 'create' : 'save')} appearance={{ ...primary, size: 'md' }} disabled={disabled} /> }
}
