import { Button } from '@base-ui/react/button'
import { DragDropProvider, DragOverlay } from '@dnd-kit/react'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  columnGroupingFeature, createGroupedRowModel, createSortedRowModel, flexRender,
  rowSortingFeature, sortFn_text, tableFeatures, useTable, type TableOptions,
} from '@tanstack/react-table'
import { useMemo, useState } from 'react'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'
import { DraggableRow, GroupToggleAll, TableGroup, groupSensors, type RecordGrouping } from './RecordTableGroups'

const features = tableFeatures({
  columnGroupingFeature,
  groupedRowModel: createGroupedRowModel(),
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { text: sortFn_text },
})

export type RecordColumns<T extends object> = TableOptions<typeof features, T>['columns']

type TableProps<T extends object> = {
  label: string
  emptyLabel: string
  data: T[]
  columns: RecordColumns<T>
  rowId: (record: T) => string
  grouping?: RecordGrouping<T>
  alignEnd?: readonly string[]
}

// The scroll viewport owns overflow at narrow widths. Only horizontal rules
// separate rows, so a table can also span a card with its own outside frame.
export function RecordTable<T extends object>({ label, emptyLabel, data, columns, rowId, alignEnd, grouping }: TableProps<T>) {
  const column = grouping?.column
  const state = useMemo(() => ({ grouping: column ? [column] : [] }), [column])
  const table = useTable({
    features, columns, data, getRowId: rowId, enableMultiSort: false, sortDescFirst: false,
    state, groupedColumnMode: false,
  })
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [activeGroup, setActiveGroup] = useState<string | number>()
  const rows = table.getRowModel().rows
  const alignment = (id: string) => alignEnd?.includes(id) ? 'text-end tabular-nums' : 'text-start'

  const groupColumn = column && table.getColumn(column)
  // Keep the destinations in a stable order when a group's first record moves
  // or a different column is sorted. TanStack sorts the rows inside each group.
  const groups = groupColumn && !groupColumn.getIsSorted()
    ? [...rows].sort((a, b) => groupColumn.getSortFn()(a, b, groupColumn.id)) : rows
  const allCollapsed = groups.length > 0 && groups.every(row => collapsed.has(row.id))
  const span = table.getAllLeafColumns().length + (grouping ? 1 : 0)

  function toggle(ids: string[], collapse: boolean) {
    setCollapsed(previous => {
      const updated = new Set(previous)
      for (const id of ids) {
        if (collapse) updated.add(id)
        else updated.delete(id)
      }
      return updated
    })
  }

  function record(row: typeof rows[number]) {
    const className = `border-t border-divider hover:bg-elevated/60 focus-within:bg-elevated/60 ${colorTransition}`
    const cells = row.getAllCells().map(cell => (
      <td key={cell.id} className={`px-3 py-2 ${alignment(cell.column.id)}`}>
        {/* Keep the grouped column visible on leaf rows alongside their group heading. */}
        {flexRender(cell.column.columnDef.cell, cell.getContext())}
      </td>
    ))
    return grouping
      ? <DraggableRow key={row.id} id={row.id} label={grouping.moveLabel(row.original)} className={className}>{cells}</DraggableRow>
      : <tr key={row.id} className={className}>{cells}</tr>
  }

  const content = (
    <div className="w-full min-w-0 overflow-auto bg-surface">
      <table aria-label={label} className={`w-full whitespace-nowrap border-y border-divider ${textClasses('body', 'sm')}`}>
        <thead className="bg-elevated/60 text-muted">
          {table.getHeaderGroups().map(group => (
            <tr key={group.id}>
              {grouping && <GroupToggleAll collapsed={allCollapsed} disabled={!groups.length}
                label={allCollapsed ? grouping.expandAllLabel : grouping.collapseAllLabel}
                onClick={() => toggle(groups.map(row => row.id), !allCollapsed)} />}
              {group.headers.map(header => {
                const { column } = header
                const sorted = column.getIsSorted()
                const Arrow = sorted === 'asc' ? IconArrowUp : sorted === 'desc' ? IconArrowDown : IconArrowsSort
                const content = <table.FlexRender header={header} />
                return (
                  <th scope="col" key={header.id} colSpan={header.colSpan}
                    aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
                    className={`px-3 py-1 font-semibold ${alignment(column.id)}`}>
                    {!header.isPlaceholder && (column.getCanSort() ? (
                      <Button type="button" onClick={column.getToggleSortingHandler()}
                        className={`inline-flex h-control-sm cursor-pointer items-center gap-gutter-sm hover:text-content ${colorTransition}`}>
                        {content}
                        <Arrow aria-hidden className={`size-icon-xs ${sorted ? 'text-accent' : 'opacity-60'}`} />
                      </Button>
                    ) : content)}
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        {!rows.length ? (
          <tbody><tr><td className="p-6 text-center text-muted" colSpan={span}>{emptyLabel}</td></tr></tbody>
        ) : grouping ? groups.map(group => (
          <TableGroup key={group.id} id={group.id} columns={span} heading={grouping.heading(group.original)}
            summary={grouping.summary(group.subRows.map(row => row.original))} count={group.subRows.length}
            collapsed={collapsed.has(group.id)} onToggle={() => toggle([group.id], !collapsed.has(group.id))}
            active={activeGroup === group.id}>
            {group.subRows.map(record)}
          </TableGroup>
        )) : <tbody>{rows.map(record)}</tbody>}
      </table>
    </div>
  )
  if (!grouping) return content
  return (
    <DragDropProvider sensors={groupSensors}
      onCollision={(event, manager) => {
        // Keyboard navigation uses adjacent groups. Recomputing collisions while
        // scrolling a long table can otherwise select the preceding group.
        if (manager.dragOperation.activatorEvent instanceof KeyboardEvent) event.preventDefault()
      }}
      onDragStart={({ operation: { source, activatorEvent } }, manager) => {
        if (source && activatorEvent instanceof KeyboardEvent) {
          source.handle?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          void manager.actions.setDropTarget(table.getCoreRowModel().rowsById[source.id]?.parentId)
        }
      }}
      onDragOver={({ operation }) => setActiveGroup(operation.target?.id)}
      onDragEnd={({ canceled, operation: { source, target, activatorEvent } }) => {
        setActiveGroup(undefined)
        if (canceled || !source || !target) return
        const destination = groups.find(group => group.id === target.id)
        const record = table.getCoreRowModel().rowsById[source.id]
        if (!destination || !record || record.parentId === destination.id) return
        if (activatorEvent instanceof KeyboardEvent) target.element?.querySelector('button')?.focus({ preventScroll: true })
        grouping.onMove(record.original, destination.original)
      }}>
      {content}
      <DragOverlay dropAnimation={null} className="pointer-events-none flex items-center justify-center">
        {source => {
          const row = table.getCoreRowModel().rowsById[source.id]
          if (!row || source.manager?.dragOperation.activatorEvent instanceof KeyboardEvent) return null
          return (
            <span aria-hidden className="max-w-full truncate rounded-lg bg-surface px-3 py-1.5 text-sm font-medium shadow-lg ring ring-accent/50">
              {grouping.moveLabel(row.original)}
            </span>
          )
        }}
      </DragOverlay>
    </DragDropProvider>
  )
}
