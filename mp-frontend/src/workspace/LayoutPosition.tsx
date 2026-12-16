import { KeyboardSensor, PointerSensor, useDraggable, useDroppable } from '@dnd-kit/react'
import { cloneElement, useCallback, useLayoutEffect, useRef, type ReactElement, type Ref } from 'react'
import { SlotKeyboard } from '../ui/records/SortableRecords'
import { move, moveSection, sectionGroups, sections } from './card-layout-model'
import { useLayoutStep } from './LayoutLayer'
import type { LayoutToolsProps } from './LayoutTools'
import type { Layout } from './schema'

type Position = { tab: number; index: number } & (
  { kind: 'section' | 'widget' } | { kind: 'row'; group: number }
)
type Trigger = ReactElement<{
  className?: string; ref?: Ref<HTMLElement>; 'data-layout-position'?: Position['kind']; 'data-drop-slot'?: boolean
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
  if (from.kind === 'section') moveSection(page, from.index, to.index)
  else if (from.kind === 'row') move(page.groups[from.group].rows, from.index, to.index)
  else move(page.groups, from.index, to.index)
  return next
}

export function LayoutPosition({ kind, location, layout, main, children }:
  Pick<LayoutToolsProps, 'kind' | 'location' | 'layout' | 'main'> & { children: Trigger }) {
  const { tab, group, row } = location
  const page = layout[tab]
  if (kind === 'row' && row !== undefined && page.groups[group].rows.length > 1) {
    return <Movable position={{ kind, tab, group, index: row }} layout={layout} main={main}>{children}</Movable>
  }
  if (kind !== 'section' && kind !== 'widget') return children
  const section = page.groups[group].section ?? 0
  const index = kind === 'section' ? section : group
  const fixed = main && tab === 0 && (kind === 'section' || section === 0)
  const count = kind === 'section' ? sections(page).length : sectionGroups(page, section).length
  if (fixed && index === 0 || count - Number(fixed) < 2) return children
  return <Movable position={{ kind, tab, index }} layout={layout} main={main}>{children}</Movable>
}

const targets = { section: '[data-layout-section]', widget: '[data-widget]', row: '[data-layout-row]' }
// A click or Enter opens the existing menu. Using the trigger as the drag
// source keeps the pointer sensor's activation threshold for short clicks.
const sensors = [PointerSensor, {
  plugin: SlotKeyboard, options: { keyboardCodes: { ...KeyboardSensor.defaults.keyboardCodes, start: ['Space'] } },
}]

function Movable({ children, position, layout, main }: {
  children: Trigger; position: Position; layout: Layout; main: boolean
}) {
  const { kind, tab, index } = position
  const id = 'position:' + kind + ':' + tab + ':' + (position.kind === 'row' ? position.group + ':' : '') + index
  const step = useLayoutStep()
  const { ref: drag, isDragSource } = useDraggable({ id, data: { position, step }, sensors })
  const { ref: drop, isDropTarget } = useDroppable({
    id, data: { position }, accept: item => compatible(layout, item.data.position, position, main),
  })
  const host = useRef<HTMLElement | null>(null)
  const mount = useCallback((button: HTMLElement | null) => {
    drag(button)
    host.current = button?.closest<HTMLElement>(targets[kind]) ?? null
    drop(host.current)
  }, [drag, drop, kind])
  const active = isDropTarget && !isDragSource
  useLayoutEffect(() => {
    const element = host.current
    if (!active || !element) return
    element.classList.add('inset-ring-2', 'inset-ring-record-selection')
    return () => element.classList.remove('inset-ring-2', 'inset-ring-record-selection')
  }, [active])
  return cloneElement(children, {
    ref: mount, 'data-layout-position': kind, 'data-drop-slot': active || undefined,
    className: (children.props.className ?? '') + ' touch-none cursor-grab! active:cursor-grabbing!' +
      (active || isDragSource ? ' opacity-100! text-accent!' : ''),
  })
}
