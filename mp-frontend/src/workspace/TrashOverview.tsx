import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { searchLabels } from '../ui/shell/search-data'
import type { ShellLabels } from '../ui/shell/shell-labels'
import { TrashToolbar } from './TrashToolbar'
import { quiet, useLabels, useSubject } from './runtime'
import { objectKey, type CatalogItem } from './schema'

const counts = z.object({ items: z.array(z.object({ object: objectKey, total: z.int().positive() })) })

export function TrashOverview({ dark, items, labels }: { dark: boolean; items: CatalogItem[]; labels: ShellLabels }) {
  const { t, action, problem, i18n } = useLabels(dark)
  const [query, setQuery] = useState('')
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
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const term = query.trim().toLocaleLowerCase(locale)
  const matches = items.filter(item => totals.has(item.object) && [item.pluralLabel, item.label, item.object]
    .some(name => name?.toLocaleLowerCase(locale).includes(term)))
  return <section aria-label={labels('trash')} className="flex min-h-0 flex-1 flex-col shell-inset">
    <TrashToolbar dark={dark} value={query} onSearch={setQuery} />
    {matches.length ? <div className="min-h-0 overflow-auto">
      <ul className="max-w-3xl divide-y divide-divider rounded-lg border border-divider bg-surface">
        {matches.map(item => <li key={item.object}>
          <Link to={'/crm/trash/' + item.object} className="flex items-center justify-between gap-3 px-3 py-2 crm-link">
            <span>{item.pluralLabel || item.label || item.object}</span>
            <span className="text-muted tabular-nums">{totals.get(item.object)?.toLocaleString(locale)}</span>
          </Link>
        </li>)}
      </ul>
    </div> : <p className="m-auto text-muted">{term ? searchLabels(locale)('empty') : labels('emptyTrash')}</p>}
  </section>
}
