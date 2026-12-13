export type RecordHierarchy<T> = {
  parentId: (record: T) => string | undefined
  // Include filtered-out rows when checking the depth of a moving branch.
  allRecords?: readonly T[]
  maxDepth?: number
  canMove?: (record: T) => boolean
  canAccept?: (record: T) => boolean
  completed?: (record: T) => boolean
  countLabel: string
  toggleLabel: (record: T, expanded: boolean) => string
  expandAllLabel: string
  collapseAllLabel: string
  rootLabel: string
  onParentChange: (record: T, parent: T | undefined) => void
}

export type Branch<T> = {
  id: string
  record: T
  parent?: Branch<T>
  children: Branch<T>[]
  depth: number
  height: number
}
export type Direction = 'up' | 'down' | 'left' | 'right'
export type Placement<T> = {
  parent?: Branch<T>
  index: number
  inside?: boolean
}

export function recordOutline<T>(data: readonly T[], rowId: (record: T) => string, hierarchy: RecordHierarchy<T>) {
  const nodes = new Map<string, Branch<T>>()
  const roots: Branch<T>[] = []
  for (const record of hierarchy.allRecords ?? data) {
    const id = rowId(record)
    nodes.set(id, { id, record, children: [], depth: 0, height: 0 })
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

  // Keep the path to each search result. Hidden descendants still contribute
  // to the height used for drop validation, even in a collapsed branch.
  const matches = new Set(data.map(rowId))
  function visit(node: Branch<T>, depth: number): boolean {
    node.depth = depth
    node.children = node.children.filter(child => {
      const shown = visit(child, depth + 1)
      node.height = Math.max(node.height, child.height + 1)
      return shown
    })
    return matches.has(node.id) || node.children.length > 0
  }
  const shown = roots.filter(root => visit(root, 0))
  const siblings = (parent?: Branch<T>) => parent?.children ?? shown
  const canMove = (node: Branch<T>) => hierarchy.canMove?.(node.record) ?? true
  function accepts(source: Branch<T>, parent?: Branch<T>) {
    if (!canMove(source) || contains(source, parent)) return false
    if (!parent || source.parent === parent) return true
    if (parent.depth + 1 + source.height > (hierarchy.maxDepth ?? Infinity)) return false
    return hierarchy.canAccept?.(parent.record) ?? true
  }
  function inside(source: Branch<T>, parent: Branch<T>): Placement<T> | undefined {
    if (!accepts(source, parent)) return
    const index = source.parent === parent ? parent.children.indexOf(source) : parent.children.length
    return { parent, index, inside: true }
  }
  function beside(source: Branch<T>, anchor: Branch<T>, after: boolean): Placement<T> | undefined {
    const { parent } = anchor
    if (anchor === source || !accepts(source, parent)) return
    const index = siblings(parent).filter(row => row !== source).indexOf(anchor)
    if (index >= 0) return { parent, index: index + Number(after) }
  }
  function step(source: Branch<T>, current: Placement<T> | undefined, direction: Direction): Placement<T> | undefined {
    const parent = current ? current.parent : source.parent
    const rows = siblings(parent)
    const index = current?.index ?? rows.indexOf(source)
    const rest = rows.filter(node => node !== source)
    if (direction === 'left') return parent && beside(source, parent, true)
    if (direction === 'right') return index > 0 ? inside(source, rest[index - 1]) : undefined
    const next = index + (direction === 'up' ? -1 : 1)
    if (next >= 0 && next <= rest.length) return { parent, index: next }
  }
  return { nodes, siblings, canMove, accepts, inside, beside, step }
}
