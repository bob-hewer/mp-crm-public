import { useQuery } from '@tanstack/react-query'
import { queryRecords, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ComboboxControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { Choice, useBuilderLabels } from './BuilderFields'
import { catalogQuery, quiet, useSubject } from './runtime'

async function scopeTargets(board: boolean, csrfToken: string, signal: AbortSignal) {
  const rows = new Map<string, RecordRow>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await queryRecords(board ? 'TaskBoard' : 'TaskList', {
      fields: board ? ['name', 'list', 'crmObject'] : ['name'], includeAvatar: false, includeCover: false,
      cursor, limit: 200,
    }, csrfToken, signal)
    for (const row of page.items) {
      if (row.ruleStates?.name?.visible !== false && typeof row.values.name === 'string') rows.set(row.id, row)
    }
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return [...rows.values()]
}

export function TaskFieldScope({ value = 'all', change, dark, csrfToken, issue }: {
  value?: string; change: (value: string) => void; dark: boolean; csrfToken: string; issue?: string
}) {
  const { b, t, i18n, action, problem } = useBuilderLabels(dark)
  const subject = useSubject()
  const board = value.startsWith('board:')
  const mode = value === 'all' ? 'all' : board ? 'board' : 'list'
  const catalog = useQuery({ ...catalogQuery(subject, i18n.locale), enabled: mode !== 'all', refetchOnMount: false })
  const query = useQuery({ ...quiet, queryKey: ['crm', 'task-catalog', subject, 'field-scope', mode],
    enabled: mode !== 'all', queryFn: ({ signal }) => scopeTargets(board, csrfToken, signal) })
  const labels = new Map<string, string>()
  if (!board) labels.set('inbox', i18n._('tasks.inbox'))
  for (const item of catalog.data?.items ?? []) {
    if (item.tasksEnabled && !item.serviceOnly && item.actions.includes('read')) {
      labels.set('crm:' + item.object, item.pluralLabel || item.label || item.object)
    }
  }
  const targets = new Map(board ? [] : labels)
  for (const { id, values, ruleStates } of query.data ?? []) {
    const list = ruleStates?.list?.visible !== false && values.listName
    const crm = ruleStates?.crmObject?.visible !== false && typeof values.crmObject === 'string' && labels.get('crm:' + values.crmObject)
    const owner = board && (list || crm)
    targets.set(mode + ':' + id, owner ? owner + ' · ' + values.name : String(values.name))
  }
  const failure = query.error ?? catalog.error
  return <>
    <div className="grid min-w-0 items-end gap-2.5 @min-[26rem]:grid-cols-2">
      <Choice dark={dark} label={b('taskFieldScope')} items={['all', 'list', 'board']} value={mode}
        display={type => type === 'all' ? b('allTasks') : i18n._(type === 'list' ? 'tasks.list' : 'tasks.boardView')}
        change={type => change(type === 'all' ? 'all' : type + ':')} />
      {mode !== 'all' && <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" required
        label={i18n._(board ? 'tasks.field.board' : 'tasks.field.list')}>
        {control => <ComboboxControl {...control} items={[...targets.keys()]} width="full"
          value={value.endsWith(':') ? null : value} emptyLabel={query.isPending ? t('loading') : t('empty')}
          itemToStringLabel={key => targets.get(key) ?? b('scopeUnavailable')}
          onValueChange={key => change(key || mode + ':')} />}
      </CrmField>}
    </div>
    {issue && <Alert inline dark={dark} tone="warning" title={b(issue)} />}
    {mode !== 'all' && failure && <div className="flex items-center gap-1">
      <Alert inline dark={dark} tone="error" title={problem(failure)} />
      <ButtonControl label={t('retry')} appearance={action} onClick={() => {
        if (catalog.error) void catalog.refetch()
        if (query.error) void query.refetch()
      }} />
    </div>}
  </>
}
