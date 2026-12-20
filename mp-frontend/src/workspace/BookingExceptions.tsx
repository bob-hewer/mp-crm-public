import { useInfiniteQuery } from '@tanstack/react-query'
import { queryRecords } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { AccessChoice } from './AccessMatrix'
import { useBuilderLabels } from './BuilderFields'
import { usePlanningLabels } from './planning-labels'
import { quiet, useSubject } from './runtime'
import { resourceName, sectionIdOf, useResourceSections } from './useResourceSections'

type Props = { dark: boolean; csrfToken: string; enabled: boolean; denied: string[]; change?: (ids: string[]) => void }

// Load the directory only after expanding Booking. Keep exceptions for
// archived resources and pages the administrator has not opened.
export function BookingExceptions({ dark, csrfToken, enabled, denied, change }: Props) {
  const { action, i18n, t, problem } = useBuilderLabels(dark)
  const { t: planning } = usePlanningLabels(dark)
  const query = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'role-booking-resources', useSubject()], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords('PlanningResource',
      { fields: ['name', 'section'], cursor: pageParam, limit: 200, includeAvatar: false, includeCover: false }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const rows = query.data?.pages.flatMap(page => page.items) ?? []
  const sections = useResourceSections(csrfToken, rows.some(sectionIdOf))
  const manage = i18n._('identity.matrix.manage')
  return <>
    {rows.map(row => {
      const name = resourceName(row, sections.data)
      return <tr key={row.id} className="group">
        <th scope="row" className="sticky left-0 z-1 border-r border-b border-divider bg-surface py-2 ps-10 pe-3 text-start font-normal wrap-anywhere group-hover:bg-elevated">
          {name}
        </th>
        <td className="border-b border-divider p-1 group-hover:bg-elevated">
          <AccessChoice dark={dark} label={manage + ' · ' + name} binary section options={['inherit', 'none']}
            inherited={enabled ? 'all' : 'none'} value={denied.includes(row.id) ? 'none' : 'inherit'}
            change={enabled && change ? level => change(level === 'none' ? [...denied, row.id] : denied.filter(id => id !== row.id)) : undefined} />
        </td>
      </tr>
    })}
    {(!rows.length || query.hasNextPage || query.isError) && <tr><td colSpan={2} className="px-3 py-2 text-muted">
      {query.isError ? <Alert dark={dark} tone="error" title={problem(query.error)} onClick={() => void query.refetch()} /> :
        query.hasNextPage ? <ButtonControl label={planning('loadResources')} appearance={action} disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()} /> : t(query.isPending ? 'loading' : 'empty')}
    </td></tr>}
  </>
}
