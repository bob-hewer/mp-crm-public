import { Accessibility, defaultPreset, PointerActivationConstraints, type Draggable } from '@dnd-kit/dom'
import { DragDropProvider, DragOverlay, useDraggable } from '@dnd-kit/react'
import { createContext, useContext, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { GrabbingPointer } from '../GrabbingPointer'
import type { ShellMenuGroup, ShellMenuItem } from './ShellSidebar'

type Row = { group: ShellMenuGroup; item?: ShellMenuItem }
type Preview = { preview: ReactNode }
type Point = { x: number; y: number }
type Mark = { key: string; side: 'top' | 'bottom' | 'inside' }
const Indicator = createContext<Mark | undefined>(undefined)
// Only the native buttons are interactive. The default plugin would turn
// every wrapper into a second focusable button, including fixed entries.
const plugins = defaultPreset.plugins.filter(plugin => plugin !== Accessibility)
class MenuPointer extends GrabbingPointer {
  protected override grabOnPress = false

  constructor(manager: ConstructorParameters<typeof GrabbingPointer>[0]) {
    super(manager, {
      activationConstraints: event => event.pointerType === 'touch'
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
        : [new PointerActivationConstraints.Distance({ value: 5 })],
      preventActivation: event => event.target instanceof Element && !!event.target.closest('[data-menu-actions]'),
    })
  }
}
const sensors = [MenuPointer]
const rowKey = ({ group, item }: Row) => (group.id ?? group.label) + '/' + (item?.layoutId ?? item?.id ?? '')
const rowId = ({ group, item }: Row) => item ? item.layoutId : group.id
const isFolder = (row: Row) => row.item?.expanded !== undefined

// Resolve both the marker and the commit against the same, unmodified tree.
// A collapsed folder is a destination in its own right. Its edges still
// insert a sibling, including after the last child of an expanded folder.
function destination(view: HTMLElement, rows: Row[], source: Row, point: Point) {
  const bounds = view.getBoundingClientRect()
  if (point.x < bounds.left || point.x > bounds.right || point.y < bounds.top || point.y > bounds.bottom) return
  const elements = view.querySelectorAll<HTMLElement>('[data-menu-slot]')
  let closest: { index: number; offset: number; distance: number } | undefined
  elements.forEach((element, index) => {
    const rect = element.getBoundingClientRect()
    const offset = (point.y - rect.top) / rect.height
    const distance = Math.max(rect.top - point.y, point.y - rect.bottom, 0)
    if (!closest || distance < closest.distance) closest = { index, offset, distance }
  })
  if (!closest || closest.distance > 14) return
  const { index, offset } = closest
  const target = rows[index]
  if (!target || target === source) return
  const mark = (row: Row, side: Mark['side']) => ({ key: rowKey(row), side })
  const id = rowId(source)
  const place = source.group.place
  // CRM sections share a placement callback. Personal and shared task
  // layouts have different owners and must never accept one another's rows.
  if (!id || !place || target.group.place !== place || source.item?.draggable === false) return
  if (!rowId(target)) return
  rows = rows.filter(row => row.group.place === place && rowId(row))
  const targetIndex = rows.indexOf(target)
  if (!source.item) {
    if (target.group === source.group) return
    const below = target.group.fixed || rows.indexOf(source) < targetIndex
    const edge = below ? rows.filter(row => row.group === target.group).at(-1)! : rows.find(row => row.group === target.group)!
    const before = below
      ? rows.slice(rows.indexOf(edge) + 1).find(row => !row.item)?.group.id : target.group.id
    if (before === id) return
    return { mark: mark(edge, below ? 'bottom' : 'top'), apply: () => place(id, null, before) }
  }
  if (isFolder(target) && !isFolder(source) && offset > 0.23 && offset < 0.77) {
    return { mark: mark(target, 'inside'), apply: () => place(id, rowId(target)!) }
  }
  let edge = target
  let after = !target.item || offset > 0.6 || (offset >= 0.4 && rows.indexOf(source) < targetIndex)
  let parent = target.item?.parentId ?? null
  if (parent && (isFolder(source) || point.x < bounds.left + 32)) {
    const folder = rows.find(row => rowId(row) === parent)
    if (!folder) return
    edge = folder
    parent = null
    after = true
  }
  if (edge === source) return
  const siblings = rows.filter(row => (row.item?.parentId ?? null) === parent)
  const before = siblings[siblings.indexOf(edge) + Number(after)]
  if (before === source) return
  if (after && isFolder(edge)) edge = rows.filter(row => row.item?.parentId === rowId(edge)).at(-1) ?? edge
  return { mark: mark(edge, after ? 'bottom' : 'top'), apply: () => place(id, parent, before && rowId(before)) }
}

// Keep keyboard ordering on the rows themselves, independent of popup commands.
// Moving a root item across a section marker changes which section owns it.
function step(rows: Row[], event: KeyboardEvent<HTMLElement>) {
  if (!event.shiftKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  const element = event.target
  if (!(element instanceof HTMLElement) || element.closest('[data-menu-actions]')) return
  const key = element.closest<HTMLElement>('[data-menu-slot]')?.dataset.menuSlot
  const source = rows.find(row => rowKey(row) === key)
  if (!source?.group.place || source.item?.draggable === false || (!source.item && source.group.fixed)) return
  rows = rows.filter(row => row.group.place === source.group.place && rowId(row))
  const id = rowId(source)!
  const parent = source.item?.parentId ?? null
  const roots = rows.filter(row => !row.item?.parentId)
  event.preventDefault()
  if (event.key === 'ArrowLeft') {
    if (parent) source.group.place(id, null, rowIdAfter(roots, parent))
  } else if (event.key === 'ArrowRight') {
    const folder = roots[roots.indexOf(source) - 1]
    if (source.item && !isFolder(source) && folder && isFolder(folder)) source.group.place(id, rowId(folder)!)
  } else {
    const siblings = parent ? rows.filter(row => row.item?.parentId === parent)
      : source.item ? roots : roots.filter(row => !row.item)
    const index = siblings.indexOf(source)
    const up = event.key === 'ArrowUp'
    if (up ? index <= (parent ? 0 : 1) : index === siblings.length - 1) return
    const before = siblings[index + (up ? -1 : 2)]
    source.group.place(id, parent, before && rowId(before))
  }
}

function rowIdAfter(rows: Row[], id: string) {
  const index = rows.findIndex(row => rowId(row) === id)
  const next = index >= 0 ? rows[index + 1] : undefined
  return next && rowId(next)
}

export function MenuDrag({ groups, compact, children, className, label }: {
  groups: readonly ShellMenuGroup[]; compact: boolean; children: ReactNode; className: string; label: string
}) {
  const nav = useRef<HTMLElement>(null)
  const pointer = useRef<Point | undefined>(undefined)
  const [mark, show] = useState<Mark>()
  const rows: Row[] = groups.flatMap(group => [
    ...compact ? [] : [{ group }], ...group.items.filter(item => item.checked === undefined).map(item => ({ group, item })),
  ])
  function locate(id: string, point?: Point) {
    const source = rows.find(row => rowKey(row) === id)
    if (!nav.current || !source || !point || source.item?.disabled) return
    return destination(nav.current, rows, source, point)
  }
  return <DragDropProvider plugins={plugins} sensors={sensors}
    onDragMove={({ operation, to }) => {
      if (!to) return
      pointer.current = to
      const next = locate(String(operation.source?.id), to)?.mark
      show(current => current?.key === next?.key && current?.side === next?.side ? current : next)
    }}
    onDragEnd={({ canceled, operation: { source }, nativeEvent }) => {
      const point = nativeEvent instanceof PointerEvent ? { x: nativeEvent.clientX, y: nativeEvent.clientY } : pointer.current
      pointer.current = undefined
      show(undefined)
      if (!canceled && source) locate(String(source.id), point)?.apply()
    }}>
    <Indicator.Provider value={mark}>
      <nav ref={nav} className={className} aria-label={label} onKeyDown={event => !compact && step(rows, event)}>{children}</nav>
    </Indicator.Provider>
    <DragOverlay<Preview, Draggable<Preview>> dropAnimation={null}>{source =>
      <div inert data-menu-preview="" className="pointer-events-none flex size-full items-center rounded-md
        bg-(--shell-menu-bg) text-(color:--shell-menu-text) opacity-80 shadow-sm">
        {source.data.preview}
      </div>}
    </DragOverlay>
  </DragDropProvider>
}

export function MenuSlot({ group, item, compact, className, children, preview }: Row & Preview & {
  compact: boolean; className: string; children: ReactNode
}) {
  const mark = useContext(Indicator)
  const id = rowKey({ group, item })
  const enabled = !compact && !!group.place && (item ? item.draggable !== false : !group.fixed)
  const { ref, isDragSource } = useDraggable<Preview>({ id, disabled: !enabled, data: { preview } })
  const side = mark?.key === id ? mark.side : undefined
  return <div ref={ref} data-menu-slot={id} className={`relative min-w-0 ${className}
    ${enabled ? 'touch-pan-y cursor-pointer' : ''}
    ${isDragSource ? 'opacity-35' : ''} ${side === 'inside' ? 'rounded-md ring-2 ring-record-selection' : ''}`}>
    {children}
    {side && side !== 'inside' && <span aria-hidden className={`pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-record-selection ${side === 'top' ? 'top-0' : 'bottom-0'}`} />}
  </div>
}
