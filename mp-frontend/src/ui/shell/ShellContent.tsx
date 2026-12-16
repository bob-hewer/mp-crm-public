import { Button } from '@base-ui/react/button'
import { useMemo, useState } from 'react'
import { ControlAvatar } from '../ControlAvatar'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { RecordBoard } from '../records/RecordBoard'
import { RecordCard, RecordDetails } from '../records/RecordCard'
import { RecordLine } from '../records/RecordLine'
import { RecordList } from '../records/RecordList'
import { moveVisibleRecord } from '../records/SortableRecords'
import { RecordTable, type RecordColumns } from '../records/RecordTable'
import { textClasses } from '../typography'
import { ShellCalendar } from './ShellCalendar'
import type { ShellContext } from './ShellChrome'
import { details, filterRecords, type ObjectKey, type SearchRecord } from './search-data'
import { hasSchedule, sectionOf, sources, type CalendarSource } from './shell-labels'
import { stages, type Row, type Stage, type useShellRecords } from './shell-records'
import { viewSort, type useShellViews } from './shell-views'

export type Results = { scope: 'current' | 'others'; query: string }

const stageKeys = Object.keys(stages) as Stage[]
const rowId = (row: Row) => row.id
// Locally added calendar entries belong to the personal source.
const source = (record: SearchRecord) => sources[record.index] ?? 'personal'

function person(name: string) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ControlAvatar avatar={{ initials: name.split(' ').map(word => word[0]).join('') }} className="size-6 text-(color:--shell-avatar)" />
      <span className="truncate">{name}</span>
    </span>
  )
}

// Side data belongs only to the sample rows, never to the live record adapter.
export function ShellContent({ context, current, samples, enabled, selected, results, open, views }: {
  context: ShellContext
  current: ObjectKey
  samples: ReturnType<typeof useShellRecords>
  enabled: readonly CalendarSource[]
  selected?: SearchRecord
  results?: Results
  open: (row: SearchRecord) => void
  views: ReturnType<typeof useShellViews>
}) {
  const { t, dark, locale } = context
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const others = results?.scope === 'others'
  const calendar = current === 'calendar' && !results
  const { records, originals, today, assign } = samples
  const active = selected || results || calendar ? undefined : views.view
  const order = active && views.order
  const { data, columns, badge, amount, rows } = useMemo(() => {
    const amount = new Intl.NumberFormat(locale, { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 }).format
    const badge = (stage: Stage) => <Tag label={t(stage)} shape="badge" appearance={{
      dark, border: defaultAppearance.border, variant: 'soft', tone: buttonTone(dark, stages[stage]),
    }} />
    const rows = records.filter(record => others ? record.object !== current : record.object === current)
      .filter(record => !calendar || enabled.includes(source(record)))
    if (order) {
      const positions = new Map(order.map((id, index) => [id, index]))
      rows.sort((a, b) => (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length))
    } else if (active?.sort.length) {
      const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
      rows.sort((a, b) => {
        for (const { field, desc } of active.sort) {
          const order = field === 'amount' ? a.amount - b.amount
            : field === 'stage' ? collator.compare(t(a.stage), t(b.stage))
              : collator.compare(a[field], b[field])
          if (order) return desc ? -order : order
        }
        return 0
      })
    }
    const data = filterRecords(rows, results?.query ?? active?.filter ?? '')
    const columns: Array<RecordColumns<Row>[number]> = [
      { accessorKey: 'title', header: t(!others && current === 'contacts' ? 'person' : 'name'), cell: ({ row }) => (
        <Button className="cursor-pointer font-semibold link-hover-record-link hover:underline" onClick={() => open(row.original)}>
          {row.original.title}
        </Button>
      ) },
      { accessorKey: 'detail', header: t(others ? 'details' : details[current]) },
    ]
    if (others) {
      columns.push({ id: 'object', header: t('object'), accessorFn: row => t(row.object) })
    } else if (current === 'deals') {
      columns.push(
        { id: 'stage', header: t('status'), accessorFn: row => t(row.stage), cell: ({ row }) => badge(row.original.stage) },
        { accessorKey: 'owner', header: t('owner'), cell: ({ row }) => person(row.original.owner) },
        { accessorKey: 'amount', header: t('amount'), cell: ({ row }) => amount(row.original.amount) },
      )
    }
    return { data, columns, badge, amount, rows }
  }, [active, calendar, current, dark, enabled, locale, open, order, others, records, results, t])

  const label = results ? t('searchResults') : t(current)
  const emptyLabel = t('noResults')
  const moveLabel = (row: Row) => t('move') + ' ' + row.title
  function reorder(row: Row, visible: readonly Row[], index: number) {
    const next = moveVisibleRecord(rows, row.id, visible.map(rowId), index, rowId)
    views.onReorder(next.map(rowId))
  }

  function content() {
    if (selected) return (
      <div className="rounded-lg border border-divider bg-surface p-2 @sm:p-5">
        <RecordDetails fields={[
          { key: 'name', label: t(current === 'contacts' ? 'person' : 'name'), value: selected.title },
          { key: 'detail', label: t(details[current]), value: selected.detail },
        ]} />
      </div>
    )
    if (calendar || active?.kind === 'calendar') return (
      <div className="flex h-full flex-col">
        {calendar && !enabled.length && <p role="status" className="p-2 text-sm text-muted">{t('emptyCalendar')}</p>}
        <ShellCalendar context={context} today={today} records={data} open={open} onReschedule={assign}
          sourceLabel={calendar ? row => t(source(row)) : undefined} />
      </div>
    )
    if (!active || active.kind === 'table') return (
      <RecordTable label={label} emptyLabel={emptyLabel}
        pagination={{ dark, locale }}
        data={data} columns={columns} rowId={rowId} alignEnd={['amount']}
        sort={active?.sort} onSortChange={active ? next => views.onSort(viewSort.parse(next)) : undefined} />
    )
    if (!data.length) return <p role="status" className="py-6 text-center text-muted">{emptyLabel}</p>

    const byOwner = active.group === 'owner'
    const key = (row: Row) => byOwner ? row.ownerKey : row.stage
    const move = (row: Row, target: Row) => assign(row.id, byOwner ? { ownerKey: target.ownerKey } : { stage: target.stage })
    const heading = (row: Row) => byOwner ? person(row.owner) : badge(row.stage)
    const groupSort = active.sort.find(term => term.field === active.group)
    const compare = (a: Row, b: Row) => {
      if (!byOwner && !groupSort) return stageKeys.indexOf(a.stage) - stageKeys.indexOf(b.stage)
      const order = byOwner ? a.owner.localeCompare(b.owner, locale) : t(a.stage).localeCompare(t(b.stage), locale)
      return groupSort?.desc ? -order : order
    }
    const summary = (items: readonly Row[]) => current === 'deals' && amount(items.reduce((sum, row) => sum + row.amount, 0))

    const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' })
    const scheduled = hasSchedule(current)
    const showDone = sectionOf(current) === 'tasks' && active.showDone
    if (active.kind === 'list') return (
      <RecordList label={label} data={data} emptyLabel={emptyLabel} rowId={rowId} moveLabel={moveLabel} onReorder={reorder}
        hierarchy={active.hierarchical ? {
          parentId: row => row.parentId, allRecords: rows, maxDepth: 4,
          canAccept: row => row.stage !== 'won',
          completed: showDone ? row => row.stage === 'won' : undefined,
          countLabel: t(showDone ? 'doneCount' : 'childCount'),
          toggleLabel: (row, expanded) => t(expanded ? 'collapseBranch' : 'expandBranch') + ' ' + row.title,
          collapseAllLabel: t('collapseBranches'), expandAllLabel: t('expandBranches'), rootLabel: t('moveToRoot'),
          onParentChange: (row, parent) => assign(row.id, { parentId: parent?.id }),
        } : undefined}
        grouping={active.group === 'none' ? undefined : {
          key, heading, compare, summary, onMove: move, collapseAllLabel: t('collapseAll'), expandAllLabel: t('expandAll'),
        }}>
        {(row, branch) => (
          <RecordLine layout={active.layout} branch={branch} title={row.title} reference={<>№ {row.index + 1}</>} detail={row.detail}
            status={active.group !== 'stage' && badge(row.stage)}
            person={!byOwner && current !== 'team' && (active.layout === 'singleLine' ? person(row.owner) : row.owner)}
            amount={current === 'deals' && amount(row.amount)} date={scheduled && <time>{date.format(row.date)}</time>}
            onOpen={() => open(row)} selection={{
              dark, label: t('select') + ' ' + row.title, checked: checked.has(row.id),
              onChange: value => setChecked(previous => {
                const next = new Set(previous)
                if (value) next.add(row.id)
                else next.delete(row.id)
                return next
              }),
            }} />
        )}
      </RecordList>
    )
    // A lane must still accept drops when its last card has moved away.
    const groups = new Map(originals.filter(row => row.object === current).map(row => [key(row), row]))
    const lanes = [...groups.values()].sort(compare).map(row => {
      const records = data.filter(item => key(row) === key(item))
      return { id: key(row), label: byOwner ? row.owner : t(row.stage), heading: heading(row), records, summary: summary(records) }
    })
    return (
      <RecordBoard label={label} columns={lanes} emptyLabel={emptyLabel} rowId={rowId} moveLabel={moveLabel}
        onMove={(row, column, index) => {
          const target = groups.get(column.id)
          if (target && key(row) !== column.id) move(row, target)
          reorder(row, column.records, index)
        }}>
        {row => (
          <RecordCard title={row.title} subtitle={row.detail} onOpen={() => open(row)} reference={t(current)}
            summary={<>
              {current === 'deals' && <span className={textClasses('h6')}>{amount(row.amount)}</span>}
              {scheduled && <time>{date.format(row.date)}</time>}
            </>}
            footer={byOwner ? badge(row.stage) : person(row.owner)} />
        )}
      </RecordBoard>
    )
  }
  return (
    <div key={current + (active?.id ?? results?.scope ?? '')}
      className={`min-h-0 flex-1 overflow-auto shell-inset ${calendar || active && active.kind !== 'table' ? 'shell-inset-top' : ''}`}>
      {content()}
    </div>
  )
}
