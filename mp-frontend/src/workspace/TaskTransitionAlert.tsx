import { useInfiniteQuery } from '@tanstack/react-query'
import { RecordRequestError, request, taskPage } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTitleLink } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { quiet, useLabels, useSubject } from './runtime'
import { taskIssueText } from './TaskPlanReview'

type Props = {
  dark: boolean
  csrfToken: string
  error: unknown
  id: string
  status?: string
  open?: (id: string) => void
  inline?: boolean
}
type Blockers = 'openChildren' | 'openPredecessors'

// A refusal applies even when none of the blockers are readable. Only the
// dedicated, independently authorized page supplies names and destinations.
function BlockerLinks({ id, scope, csrfToken, dark, open }: Pick<Props, 'id' | 'csrfToken' | 'dark' | 'open'> & { scope: Blockers }) {
  const { i18n, t, action } = useLabels(dark)
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'tasks', 'blockers', useSubject(), id, scope], initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => taskPage.parse(await request('tasks/query', {
      method: 'POST', csrfToken, body: { scope, id, offset: pageParam, limit: 10, fields: ['name', 'status'], includeAvatar: false },
    }, signal)),
    getNextPageParam: page => page.nextOffset,
  })
  if (result.isPending || result.isRefetching) return <ShellLoading>{t('loading')}</ShellLoading>
  if (result.error) {
    if (result.error instanceof RecordRequestError && [400, 403, 404].includes(result.error.status)) return null
    return <ButtonControl label={t('retry')} appearance={action} onClick={() => void result.refetch()} />
  }
  const tasks = new Map(result.data.pages.flatMap(page => page.items.map(row => [row.id, row] as const)))
  return <span className="flex max-h-48 flex-col items-start gap-1 overflow-auto">
    {[...tasks.values()].map(row => {
      if (row.ruleStates?.status?.visible === false) return null
      const href = '/crm/Task/record/' + row.id
      const name = row.ruleStates?.name?.visible !== false && typeof row.values.name === 'string' && row.values.name || i18n._('tasks.untitled')
      return open ? <RecordTitleLink key={row.id} href={href} onOpen={() => open(row.id)}>{name}</RecordTitleLink> :
        <a key={row.id} className="crm-link" href={href} target="_blank" rel="noopener noreferrer">{name}</a>
    })}
    {result.hasNextPage && <ButtonControl label={t('more')} appearance={action} disabled={result.isFetching}
      onClick={() => void result.fetchNextPage()} />}
  </span>
}

export function TaskTransitionAlert({ error, status, inline, ...props }: Props) {
  const { i18n, problem, t } = useLabels(props.dark)
  const issues = error instanceof RecordRequestError ? error.issues : []
  const closing = status === 'completed' || status === 'cancelled'
  const scope = closing && issues.some(issue => issue.code === 'task_parent') ? 'openChildren' :
    (status === 'completed' || status === 'in_progress') && issues.some(issue => issue.code === 'task_dependency') ? 'openPredecessors' : undefined
  const title = scope ? i18n._('tasks.' + scope) : issues.length ? taskIssueText(issues, i18n) :
    error instanceof RecordRequestError && error.code === 'PIPELINE_CAPACITY' ? t('capacity') : problem(error)
  return <Alert dark={props.dark} inline={inline} tone="error" title={title}
    description={scope && <BlockerLinks {...props} scope={scope} />} />
}
