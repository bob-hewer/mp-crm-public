import { Button } from '@base-ui/react/button'
import { useMemo } from 'react'
import { ControlAvatar } from '../ControlAvatar'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { RecordDetails } from '../records/RecordCard'
import { RecordTable, type RecordColumns } from '../records/RecordTable'
import type { ShellContext } from './ShellChrome'
import { filterRecords, type ObjectKey, type SearchRecord } from './search-data'
import { sources, type CalendarSource } from './shell-labels'

export type Results = { scope: 'current' | 'others'; query: string }

const details = {
  deals: 'client', contacts: 'company', companies: 'city', projects: 'client', personal: 'project',
  team: 'owner', production: 'project', calendar: 'participant',
} as const
const stages = { new: 'blue', offer: 'violet', negotiation: 'amber', active: 'cyan', won: 'emerald' } as const
const deals = [
  ['active', 180000], ['negotiation', 48000], ['new', 30000], ['won', 92000],
  ['offer', 64000], ['active', 152000], ['negotiation', 125000], ['new', 38000],
] as const

// Side data belongs only to the sample rows, never to the live record adapter.
export function ShellContent({ context, current, records, enabled, selected, results, open }: {
  context: ShellContext
  current: ObjectKey
  records: SearchRecord[]
  enabled: readonly CalendarSource[]
  selected?: SearchRecord
  results?: Results
  open: (row: SearchRecord) => void
}) {
  const { t, dark, locale } = context
  const others = results?.scope === 'others'
  const calendar = current === 'calendar' && !results
  const { data, columns } = useMemo(() => {
    const rows = records.filter(record => record.object === current)
    const source = (record: SearchRecord) => sources[record.index]
    const data = results
      ? filterRecords(records, results.query).filter(row => others ? row.object !== current : row.object === current)
      : calendar ? rows.filter(row => enabled.includes(source(row))) : rows
    const columns: Array<RecordColumns<SearchRecord>[number]> = [
      { accessorKey: 'title', header: t(!others && current === 'contacts' ? 'person' : 'name'), cell: ({ row }) => (
        <Button className="cursor-pointer font-semibold hover:text-record-link hover:underline" onClick={() => open(row.original)}>
          {row.original.title}
        </Button>
      ) },
      { accessorKey: 'detail', header: t(others ? 'details' : details[current]) },
    ]
    if (others) {
      columns.push({ id: 'object', header: t('object'), accessorFn: row => t(row.object) })
    } else if (calendar) {
      columns.push({ id: 'source', header: t('source'), accessorFn: row => t(source(row)) })
    } else if (current === 'deals') {
      const people = records.filter(record => record.object === 'contacts')
      const owner = (record: SearchRecord) => people[record.index % 3].title
      const deal = (record: SearchRecord) => deals[record.index]
      const format = new Intl.NumberFormat(locale, { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 })
      columns.push(
        { id: 'stage', header: t('status'), accessorFn: row => t(deal(row)[0]), cell: ({ row }) => {
          const [stage] = deal(row.original)
          return <Tag label={t(stage)} shape="badge" appearance={{
            dark, border: defaultAppearance.border, variant: 'soft', tone: buttonTone(dark, stages[stage]),
          }} />
        } },
        { id: 'owner', header: t('owner'), accessorFn: owner, cell: ({ row }) => {
          const name = owner(row.original)
          return (
            <span className="flex items-center gap-2">
              <ControlAvatar avatar={{ initials: name.split(' ').map(word => word[0]).join('') }} className="size-6 text-(color:--shell-avatar)" />
              {name}
            </span>
          )
        } },
        { id: 'amount', header: t('amount'), accessorFn: row => deal(row)[1], cell: ({ row }) => format.format(deal(row.original)[1]) },
      )
    }
    return { data, columns }
  }, [calendar, current, dark, enabled, locale, open, others, records, results, t])

  return (
    <main className="min-h-0 flex-1 overflow-auto p-(--shell-gutter)">
      {selected ? (
        <div className="rounded-lg border border-divider bg-surface p-2 @sm:p-5">
          <RecordDetails fields={[
            { key: 'name', label: t(current === 'contacts' ? 'person' : 'name'), value: selected.title },
            { key: 'detail', label: t(details[current]), value: selected.detail },
          ]} />
        </div>
      ) : (
        <RecordTable key={current + (results?.scope ?? '')} label={results ? t('searchResults') : t(current)}
          emptyLabel={t(calendar ? 'emptyCalendar' : 'noResults')} data={data} columns={columns}
          rowId={row => row.id} alignEnd={['amount']} />
      )}
    </main>
  )
}
