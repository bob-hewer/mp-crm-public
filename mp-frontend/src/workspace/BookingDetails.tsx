import { useLingui } from '@lingui/react'
import { useQuery } from '@tanstack/react-query'
import { useContext } from 'react'
import type { RecordRow } from '../records'
import { Alert } from '../ui/feedback/Feedback'
import { projectedRange, relatedRows, type Allocation } from './booking-model'
import { usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { quiet } from './runtime'
import { useSelectedResources } from './usePlanningResources'
import { resourceName, sectionIdOf, useResourceSections } from './useResourceSections'

export function TimeWindow({ row }: { row: RecordRow }) {
  const { i18n } = useLingui()
  const { timeZone } = useContext(PreferencesContext)
  const range = projectedRange(row)
  return range && <span className="text-sm text-muted">{new Intl.DateTimeFormat(i18n.locale,
    { dateStyle: 'medium', timeStyle: 'short', timeZone }).formatRange(range.start, range.end)}</span>
}

export function Slots({ booking, csrfToken, dark, compare }: {
  csrfToken: string; dark: boolean; booking: RecordRow; compare?: Allocation[]
}) {
  const { t, problem } = usePlanningLabels(dark)
  const slots = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'slots', booking.id, booking.version],
    queryFn: ({ signal }) => relatedRows('Occupancy', 'booking', booking.id, csrfToken, signal),
  })
  const ids = slots.data?.flatMap(row => row.ruleStates?.resource?.visible !== false && row.relationAccess?.resource?.canOpen &&
    typeof row.values.resourceId === 'string' ? [row.values.resourceId] : []) ?? []
  const previous = new Map(compare?.map(({ resource }) => [resource.id, resource.version]))
  const resources = useSelectedResources([...new Set([...ids, ...previous.keys()])])
  const current = resources.isError ? undefined : resources.data
  const sections = useResourceSections(csrfToken, !!current?.some(sectionIdOf))
  const titles = new Map(current?.map(row => [row.id, resourceName(row, sections.data)]))
  if (slots.error) return <Alert dark={dark} tone="warning" title={problem(slots.error)} />
  return <>
    {resources.error && <Alert inline dark={dark} tone="warning" title={t('resourceLoadFailed')} />}
    <ul>
      {current?.map(row => previous.has(row.id) && previous.get(row.id) !== row.version &&
        <li key={row.id} className="flex flex-wrap gap-x-2 font-semibold">
          <span>{titles.get(row.id)} · {t('version')} {previous.get(row.id)} → {row.version}</span>
          {row.ruleStates?.capacity?.visible !== false && typeof row.values.capacity === 'number' &&
            <span>{t('capacity')} · {row.values.capacity}</span>}
        </li>)}
      {slots.data?.map(row => <li key={row.id} className="flex flex-wrap gap-x-2">
        <span>{row.ruleStates?.resource?.visible === false ? t('resource') :
          (row.relationAccess?.resource?.canOpen && typeof row.values.resourceId === 'string' && titles.get(row.values.resourceId))
            || (typeof row.values.resourceName === 'string' ? row.values.resourceName : t('resource'))}</span>
        <TimeWindow row={row} />
        {row.ruleStates?.quantity?.visible !== false && typeof row.values.quantity === 'number' &&
          <span>{t('units')} · {row.values.quantity}</span>}
      </li>)}
    </ul>
  </>
}
