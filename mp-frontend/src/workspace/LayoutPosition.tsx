import { PointerActivationConstraints } from '@dnd-kit/dom'
import { KeyboardSensor, PointerSensor, type DragDropEventHandlers, type DragDropManager, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { cloneElement, useCallback, type ReactElement, type ReactNode, type Ref } from 'react'
import { pointerCollisions } from '../ui/records/SortableRecords'
import { move, moveSection, sections, type Location, type RowLocation } from './card-layout-model'
import { isTileRow } from './layout-rows'
import type { Layout } from './schema'

type Position = { tab: number; index: number } & ({ kind: 'widget' | 'section' } | { kind: 'row'; group: number })
type Trigger = ReactElement<{
  children?: ReactNode; className?: string; hidden?: boolean; ref?: Ref<HTMLElement>; 'data-layout-position'?: Position['kind']; 'data-drop-slot'?: boolean
}>

// The same check governs collision feedback and the eventual document edit.
function compatible(layout: Layout, from: Position | undefined, to: Position | undefined, main: boolean) {
  if (!from || !to || from.kind !== to.kind || from.tab !== to.tab) return false
  const page = layout[from.tab]
  if (!page) return false
  if (from.kind === 'row') {
    const rows = page.groups[from.group]?.rows
    return to.kind === 'row' && from.group === to.group && !!rows?.[from.index] && !!rows[to.index]
  }
  if (main && from.tab === 0 && (from.index === 0 || to.index === 0)) return false
  if (from.kind === 'section') {
    const parts = sections(page)
    return !!parts[from.index] && !!parts[to.index]
  }
  const a = page.groups[from.index]
  const b = page.groups[to.index]
  return !!a && !!b && (a.section ?? 0) === (b.section ?? 0)
}

export function moveLayoutPosition(layout: Layout, from: Position, to: Position | undefined, main: boolean) {
  if (!to || from.index === to.index || !compatible(layout, from, to, main)) return
  const next = structuredClone(layout)
  const page = next[from.tab]
  if (from.kind === 'row') move(page.groups[from.group].rows, from.index, to.index)
  else if (from.kind === 'section') moveSection(page, from.index, to.index)
  else move(page.groups, from.index, to.index)
  return next
}

// A field can only occur once in its section. Other widgets keep a stable
// identity across row moves and edits to their own visible field lists.
export function widgetKey(page: Layout[number], index: number) {
  const item = page.groups[index]
  const first = item.rows[0]?.[0]
  if (first && isTileRow(item)) return 'field:' + first
  const count = page.groups.slice(0, index).filter(group =>
    group.widget === item.widget && (group.section ?? 0) === (item.section ?? 0) &&
      !(isTileRow(group) && group.rows[0]?.length)).length
  return item.widget + ':' + count
}

// Sortable indices refer to rendered items. The document can also contain
// pinned, hidden or docked widgets, which must keep their own positions.
export function positionTarget({ source }: DragEndEvent['operation'], manager: DragDropManager): Position | undefined {
  if (!isSortable(source)) return
  const peers = [...manager.registry.droppables].filter(slot => isSortable(slot) && slot.group === source.group)
  const offset = peers.filter(slot => isSortable(slot) && slot.index < source.index).length
  return peers.sort((a, b) => a.data.position.index - b.data.position.index)[offset]?.data.position
}

// When a short section crosses a tall one, swapping on first contact
// leaves the pointer inside the same neighbour and immediately swaps back.
// Cross its midpoint before allowing dnd-kit to move the placeholder.
export const layoutCollisions: DragDropEventHandlers['onCollision'] = (event, manager) => {
  pointerCollisions(event, manager)
  const { source, position } = manager.dragOperation
  if (source?.data.position?.kind !== 'section' || !isSortable(source)) return
  const hit = event.collisions[0]
  const slot = hit && manager.registry.droppables.get(hit.id)
  if (!slot || !isSortable(slot) || !slot.shape || slot.index === source.index) return
  const y = position.current.y
  if (slot.index > source.index ? y < slot.shape.center.y : y > slot.shape.center.y) event.preventDefault()
}

const sensors = [PointerSensor, KeyboardSensor]
// A plain click or Enter starts renaming. Require movement even when the
// pointer started directly on the handle, where dnd-kit activates immediately.
const sectionSensors = [
  PointerSensor.configure({ activationConstraints: () => [new PointerActivationConstraints.Distance({ value: 5 })] }),
  KeyboardSensor.configure({ keyboardCodes: { ...KeyboardSensor.defaults.keyboardCodes, start: ['Space'] } }),
]

// Plain rows drag by the grip. A full widget participates as a drop target
// only, so a row can pass a linear block or a table without a second grip.
export function LayoutPosition({ kind, location, layout, main, order, children }: {
  layout: Layout; main: boolean; order: number; children: Trigger
} & ({ kind: 'row'; location: RowLocation } | { kind: 'widget' | 'section'; location: Location })) {
  const { tab, group } = location
  const page = layout[tab]
  const section = page.groups[group].section ?? 0
  const position: Position = kind === 'row' ? { kind, tab, group, index: location.row } :
    { kind, tab, index: kind === 'section' ? section : group }
  const parent = kind === 'row' ? group : kind === 'section' ? 'page' : section
  const scope = kind + ':' + tab + ':' + parent
  // Section moves remap section numbers, keeping the anchor group's index.
  const key = kind === 'section' ? group : kind === 'row' ? page.groups[group].rows[location.row][0] : widgetKey(page, group)
  const draggable = kind === 'section' ? !children.props.hidden : location.row !== undefined
  const { ref, handleRef, isDragSource, isDropTarget } = useSortable({
    id: 'position:' + scope + ':' + key, group: scope, index: order, data: { position },
    sensors: kind === 'section' ? sectionSensors : sensors, disabled: { draggable: !draggable }, transition: { duration: 150 },
    accept: item => compatible(layout, item.data.position, position, main),
  })
  const mount = useCallback((button: HTMLElement | null) => {
    ref(button?.closest(kind === 'row' ? '[data-layout-row]' : kind === 'section' ? '[data-layout-section]' : '[data-widget]') ?? null)
    handleRef(button)
  }, [ref, handleRef, kind])
  if (!draggable && kind === 'section') return cloneElement(children, { ref: mount })
  // The sortable preview needs the widget element for reordering. Keep
  // dnd-kit's disabled activator off the widget and its interactive content.
  if (!draggable) return cloneElement(children, { ref }, <span hidden ref={handleRef} />, children.props.children)
  return cloneElement(children, {
    ref: mount, 'data-layout-position': kind, 'data-drop-slot': isDropTarget || undefined,
    className: (children.props.className ?? '') + ' touch-none cursor-grab active:cursor-grabbing' +
      (isDragSource ? ' opacity-100! text-accent!' : ''),
  })
}
