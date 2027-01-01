export type RecordHierarchy<T> = {
  parentId: (record: T) => string | undefined
  // Include filtered-out rows when checking the depth of a moving branch.
  allRecords?: readonly T[]
  maxDepth?: number
  canMove?: (record: T) => boolean
  canAccept?: (parent: T, source: T) => boolean
  completed?: (record: T) => boolean
  countLabel?: string
  toggleLabel: (record: T, expanded: boolean) => string
  expandAllLabel?: string
  collapseAllLabel?: string
  rootLabel: string
  onParentChange?: (record: T, parent: T | undefined) => void
}

// Persistent lists can submit the position and the parent as one command.
// The destination siblings still include the source for same-parent moves.
export type RecordReorder<T> = (record: T, visible: readonly T[], index: number, parent?: T) => void

export type Branch<T> = {
  id: string
  record: T
  group?: string
  parent?: Branch<T>
  children: Branch<T>[]
  depth: number
  height: number
}
export type Direction = 'up' | 'down' | 'left' | 'right'
export type Placement<T> = {
  group?: string
  parent?: Branch<T>
  index: number
  inside?: boolean
}

// Recheck after the slot moves and again at expiry. Neither a layout
// change nor a stationary pointer is guaranteed to emit another drag event.
export function watchRowDwell(check: (elapsed: boolean) => void) {
  const frame = requestAnimationFrame(() => check(false))
  const timer = setTimeout(() => check(true), 500)
  return () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
}

type RowBounds = { top: number; height: number }
export type RowHover<T> = {
  slot?: Placement<T>
  candidate?: RowBounds & { node: Branch<T> }
}

// Measure from the edge facing the moving slot, even after its neighbour
// has shifted. In a new group without a slot, use the nearest edge.
export function insertAfter(y: number, top: number, height: number, slotTop?: number) {
  if (slotTop === undefined) return y >= top + height / 2
  return slotTop < top ? y >= top + height / 3 : y > top + height * 2 / 3
}

export function recordOutline<T>(
  data: readonly T[], rowId: (record: T) => string,
  hierarchy: Pick<RecordHierarchy<T>, 'parentId' | 'allRecords' | 'maxDepth' | 'canMove' | 'canAccept'>,
  groupBy?: (record: T) => string,
) {
  const nodes = new Map<string, Branch<T>>()
  const roots: Branch<T>[] = []
  for (const record of hierarchy.allRecords ?? data) {
    const id = rowId(record)
    nodes.set(id, { id, record, group: groupBy?.(record), children: [], depth: 0, height: 0 })
  }
  const peers = (parent?: Branch<T>) => parent?.children ?? roots
  function contains(branch: Branch<T>, target?: Branch<T>) {
    for (let node = target; node; node = node.parent) if (node === branch) return true
    return false
  }
  for (const node of nodes.values()) {
    const id = hierarchy.parentId(node.record)
    const parent = id === undefined ? undefined : nodes.get(id)
    if (!contains(node, parent)) node.parent = parent
    peers(node.parent).push(node)
  }

  // The actual parent chain and depth include other groups and hidden rows.
  // Only the displayed edges stop at a group boundary. A cross-group child
  // becomes a root in its own group, in the original record order.
  const parentOf = (node: Branch<T>) => node.parent?.group === node.group ? node.parent : undefined
  const matches = new Set(data.map(rowId))
  const visible = new Set<Branch<T>>()
  function visit(node: Branch<T>, depth: number): boolean {
    node.depth = depth
    node.children = node.children.filter(child => {
      const shown = visit(child, depth + 1)
      node.height = Math.max(node.height, child.height + 1)
      return shown && child.group === node.group
    })
    if (!matches.has(node.id) && !node.children.length) return false
    visible.add(node)
    return true
  }
  for (const root of roots) visit(root, 0)
  const groups = new Map<string | undefined, Branch<T>[]>()
  for (const node of nodes.values()) {
    if (!visible.has(node) || parentOf(node)) continue
    const rows = groups.get(node.group)
    if (rows) rows.push(node)
    else groups.set(node.group, [node])
  }
  const siblings = (parent?: Branch<T>, group?: string) => parent?.children ?? groups.get(group) ?? []
  // Promoted children keep their source order relative to the other roots.
  function remainingRoots(source: Branch<T>) {
    return [...nodes.values()].filter(node => node.group === source.group && node !== source &&
      visible.has(node) && (!parentOf(node) || node.parent === source))
  }
  function inBranch(source: Branch<T>, target: Branch<T>) {
    for (let node: Branch<T> | undefined = target; node; node = parentOf(node)) if (node === source) return true
    return false
  }
  const canMove = (node: Branch<T>) => hierarchy.canMove?.(node.record) ?? true
  function accepts(source: Branch<T>, parent?: Branch<T>) {
    if (!canMove(source) || contains(source, parent)) return false
    if (!parent || source.parent === parent) return true
    if (parent.depth + 1 + source.height > (hierarchy.maxDepth ?? Infinity)) return false
    return hierarchy.canAccept?.(parent.record, source.record) ?? true
  }
  function inside(source: Branch<T>, parent: Branch<T>): Placement<T> | undefined {
    if (!accepts(source, parent)) return
    const index = parentOf(source) === parent ? parent.children.indexOf(source) : parent.children.length
    return { group: parent.group, parent, index, inside: true }
  }
  function beside(source: Branch<T>, anchor: Branch<T>, after: boolean): Placement<T> | undefined {
    const parent = parentOf(anchor)
    if (anchor === source || !accepts(source, parent)) return
    const index = siblings(parent, anchor.group).filter(row => row !== source).indexOf(anchor)
    if (index >= 0) return { group: anchor.group, parent, index: index + Number(after) }
  }
  function hoverRow(source: Branch<T>, node: Branch<T>, bounds: RowBounds, y: number,
    slotTop: number | undefined, previous: RowHover<T>): RowHover<T> {
    const { top, height } = bounds
    const pending = previous.candidate
    if (inBranch(source, node)) return { slot: previous.slot }
    const slot = beside(source, node, insertAfter(y, top, height, slotTop))
    if (y < top || y >= top + height || !inside(source, node)) return { slot }
    const candidate = pending?.node === node && pending.top === top && pending.height === height
      ? pending : { node, top, height }
    return { slot, candidate }
  }
  function step(source: Branch<T>, current: Placement<T> | undefined, direction: Direction): Placement<T> | undefined {
    const parent = current ? current.parent : parentOf(source)
    const group = current ? current.group : source.group
    const rows = siblings(parent, group)
    const index = current?.index ?? rows.indexOf(source)
    const rest = rows.filter(node => node !== source)
    if (direction === 'left') return parent && beside(source, parent, true)
    if (direction === 'right') return index > 0 ? inside(source, rest[index - 1]) : undefined
    const next = index + (direction === 'up' ? -1 : 1)
    if (next >= 0 && next <= rest.length) return { group, parent, index: next }
  }
  return { nodes, visible, parentOf, siblings, remainingRoots, canMove, inBranch, accepts, inside, beside, hoverRow, step }
}
