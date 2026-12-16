import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { ShellLabels } from '../ui/shell/shell-labels'
import { quiet, useLabels, useSubject } from './runtime'
import { objectKey, type CatalogItem } from './schema'

const counts = z.object({ items: z.array(z.object({ object: objectKey, total: z.int().positive() })) })

export function TrashOverview({ dark, items, labels }: { dark: boolean; items: CatalogItem[]; labels: ShellLabels }) {
  const { t, action, problem, i18n } = useLabels(dark)
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'trash-overview', useSubject()],
    queryFn: async ({ signal }) => counts.parse(await request('trash', { method: 'GET' }, signal)),
  })
  if (result.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  if (result.isError) return <div className="m-auto grid justify-items-center gap-2">
    <Alert dark={dark} tone="error" title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void result.refetch()} />
  </div>
  const totals = new Map(result.data.items.map(entry => [entry.object, entry.total]))
  const nonempty = items.filter(item => totals.has(item.object))
  if (!nonempty.length) return <p className="m-auto text-muted">{labels('emptyTrash')}</p>
  return <section aria-label={labels('trash')} className="flex-1 overflow-auto shell-inset">
    <ul className="max-w-3xl divide-y divide-divider rounded-lg border border-divider bg-surface">
      {nonempty.map(item => <li key={item.object}>
        <Link to={'/crm/trash/' + item.object} className="flex items-center justify-between gap-3 px-3 py-2 text-content link-hover-accent hover:underline">
          <span>{item.pluralLabel || item.label || item.object}</span>
          <span className="text-muted tabular-nums">{totals.get(item.object)?.toLocaleString(i18n.locale)}</span>
        </Link>
      </li>)}
    </ul>
  </section>
}
