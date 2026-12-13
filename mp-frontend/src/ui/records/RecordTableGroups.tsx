import { Button } from '@base-ui/react/button'
import { KeyboardSensor, PointerSensor, useDraggable, useDroppable } from '@dnd-kit/react'
import { IconChevronDown, IconChevronsDown, IconChevronsUp, IconGripVertical } from '@tabler/icons-react'
import { useId, type ReactNode } from 'react'
import { colorTransition } from '../button-preview'

export type RecordGrouping<T> = {
  column: string
  heading: (record: T) => ReactNode
  summary: (records: T[]) => ReactNode
  expandAllLabel: string
  collapseAllLabel: string
  moveLabel: (record: T) => string
  onMove: (record: T, destination: T) => void
}

// Every group takes one keyboard step, even if its only visible row is the header.
class GroupKeyboard extends KeyboardSensor {
  protected override handleMove(direction: 'up' | 'down' | 'left' | 'right', event: KeyboardEvent) {
    if (direction === 'left' || direction === 'right') return
    event.preventDefault()
    const { source, target } = this.manager.dragOperation
    const group = target?.element ?? source?.element?.closest('tbody')
    const next = direction === 'up' ? group?.previousElementSibling : group?.nextElementSibling
    if (!(next instanceof HTMLTableSectionElement) || !next.dataset.group) return
    next.rows[0].scrollIntoView({ block: 'nearest', inline: 'nearest' })
    void this.manager.actions.setDropTarget(next.dataset.group)
  }
}

// The grip is the focusable activator. PointerSensor still ignores interactive cells.
export const groupSensors = [PointerSensor.configure({ activatorElements: source => [source.element] }), GroupKeyboard]

export function GroupToggleAll({ collapsed, label, onClick, disabled }: {
  collapsed: boolean
  label: string
  onClick: () => void
  disabled: boolean
}) {
  const Toggle = collapsed ? IconChevronsDown : IconChevronsUp
  return (
    <th scope="col" className="w-control-md ps-1">
      <Button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled}
        className="grid size-control-sm cursor-pointer place-items-center rounded-md hover:bg-content/5 hover:text-content disabled:opacity-40">
        <Toggle aria-hidden className="size-icon-sm" />
      </Button>
    </th>
  )
}

export function TableGroup({ id, columns, heading, count, summary, collapsed, onToggle, active, children }: {
  id: string
  columns: number
  heading: ReactNode
  count: number
  summary: ReactNode
  collapsed: boolean
  onToggle: () => void
  active: boolean
  children: ReactNode
}) {
  const title = useId()
  const { ref } = useDroppable({ id })
  return (
    <tbody ref={ref} aria-labelledby={title} data-group={id} data-drop-target={active || undefined}
      className={active ? 'bg-accent/5' : undefined}>
      <tr className="border-t border-divider">
        <th scope="rowgroup" colSpan={columns}>
          <Button type="button" aria-expanded={!collapsed} onClick={onToggle}
            className={`flex w-full cursor-pointer items-center gap-2 py-2 ps-2.5 pe-3 text-start font-semibold ${colorTransition}
              ${active ? 'bg-accent/10 text-accent inset-ring inset-ring-accent/50' : 'bg-elevated/60 hover:bg-elevated'}`}>
            <IconChevronDown aria-hidden className={`size-icon-sm motion-safe:transition-transform ${collapsed ? '-rotate-90' : ''}`} />
            <span id={title} className="inline-flex items-center [&_*]:cursor-pointer">{heading}</span>
            <span className="rounded-full bg-content/5 px-2 text-xs font-medium text-muted tabular-nums">{count}</span>
            <span className="ms-auto tabular-nums">{summary}</span>
          </Button>
        </th>
      </tr>
      {!collapsed && children}
    </tbody>
  )
}

export function DraggableRow({ id, label, className, children }: {
  id: string
  label: string
  className: string
  children: ReactNode
}) {
  const drag = useDraggable({ id })
  return (
    <tr ref={drag.ref} className={`group/row cursor-grab ${className} ${drag.isDragSource ? 'opacity-50' : ''}`}>
      <td className="ps-1">
        <Button type="button" ref={drag.handleRef} aria-label={label}
          className="grid size-control-sm touch-none cursor-grab place-items-center rounded-md text-muted hover:bg-content/5 hover:text-content
            active:cursor-grabbing pointer-fine:opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
          <IconGripVertical aria-hidden className="size-icon-sm" />
        </Button>
      </td>
      {children}
    </tr>
  )
}
