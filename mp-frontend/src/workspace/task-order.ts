import type { RecordRow } from '../records'
import { canPlanTaskField, type TaskChange, type TaskRights } from './task-model'
import type { Schema } from './schema'

// Task.position is a nullable nonnegative int32. The workspace query orders
// equal positions by UUID and places unpositioned tasks after every integer.
const end = 2147483648
const rank = (row: RecordRow) => row.values.position === null ? end : Number(row.values.position)
const compare = (a: RecordRow, b: RecordRow) => rank(a) - rank(b) || a.id.localeCompare(b.id)

export type OrderIssue = 'orderUnavailable' | 'orderMore' | 'planLimit'

export function taskOrder(schema: Schema | undefined, records: ReadonlyMap<string, RecordRow>, grants: TaskRights,
  hierarchical: boolean, partial: boolean) {
  function writable(row: RecordRow, field: string) {
    return !!schema && records.get(row.id)?.version === row.version && canPlanTaskField(schema, row, grants.get(row.id), field)
  }
  function canMove(row: RecordRow) {
    const parent = row.values.parentTaskId
    const known = parent === null || typeof parent === 'string' && records.has(parent) && row.relationAccess?.parentTask?.canOpen !== false
    return (!hierarchical || known && row.ruleStates?.parentTask?.visible !== false) &&
      Object.hasOwn(row.values, 'position') && writable(row, 'position')
  }
  function canAccept(parent: RecordRow, row: RecordRow) {
    return parent.id !== row.id && records.get(parent.id)?.version === parent.version && writable(row, 'parentTaskId') &&
      row.ruleStates?.list?.visible !== false && parent.ruleStates?.list?.visible !== false &&
      Object.hasOwn(row.values, 'listId') && parent.values.listId === row.values.listId
  }
  function change(row: RecordRow, siblings: readonly RecordRow[], index: number, parent?: RecordRow): TaskChange[] | OrderIssue {
    if (!canMove(row)) return 'orderUnavailable'
    const moving: TaskChange = { id: row.id, version: row.version, values: {} }
    const parentId = parent?.id ?? null
    if (hierarchical && parentId !== row.values.parentTaskId) {
      if (parent ? !canAccept(parent, row) : !writable(row, 'parentTaskId')) return 'orderUnavailable'
      moving.values.parentTaskId = parentId
    }
    return rankPositions(row, siblings, index, records, canMove, moving, partial)
  }
  return { canMove, canAccept, change }
}

function ordered(peers: readonly RecordRow[], records: ReadonlyMap<string, RecordRow>) {
  return peers.every((item, i) => Object.hasOwn(item.values, 'position') &&
    item.ruleStates?.position?.visible !== false && records.get(item.id)?.version === item.version &&
    (!i || compare(peers[i - 1], item) < 0))
}

export function insertionRanks(peers: readonly RecordRow[], records: ReadonlyMap<string, RecordRow>, canMove: (row: RecordRow) => boolean) {
  const valid = ordered(peers, records)
  return (index: number) => valid && index >= 0 && index <= peers.length ? rankGap(peers, index, canMove, false) : undefined
}

// Shared menu roots can contain records from two different schemas.
// Each caller supplies the authority to edit a particular row's position.
export function rankPositions(row: RecordRow, siblings: readonly RecordRow[], index: number,
  records: ReadonlyMap<string, RecordRow>, canMove: (row: RecordRow) => boolean,
  moving: TaskChange, partial: boolean): TaskChange[] | OrderIssue {
  const peers = siblings.filter(item => item.id !== row.id)
  if (index < 0 || index > peers.length || !ordered(peers, records)) return 'orderUnavailable'
  const before = peers[index - 1]
  const after = peers[index]
  if ((!before || compare(before, row) < 0) && (!after || compare(row, after) < 0)) {
    return Object.keys(moving.values).length ? [moving] : []
  }
  const result = rankGap(peers, index, canMove, partial)
  if (typeof result === 'string') return result
  if (result.position !== rank(row)) moving.values.position = result.position
  return Object.keys(moving.values).length ? [moving, ...result.neighbors] : result.neighbors
}

function rankGap(peers: readonly RecordRow[], index: number, canMove: (row: RecordRow) => boolean, partial: boolean) {
  // Prefer a gap between the neighbors. For ties or a run of nulls, find
  // the smallest writable window that fits, bounded by the command limit.
  let first = index
  let last = index
  while (first > 0 && index - first < 200 && canMove(peers[first - 1])) first--
  while (last < peers.length && last - index < 200 && canMove(peers[last])) last++
  for (let count = 1; count <= Math.min(200, last - first + 1); count++) {
    for (let start = Math.min(index, last - count + 1); start >= Math.max(first, index - count + 1); start--) {
      const lower = start ? rank(peers[start - 1]) : -1
      const next = peers[start + count - 1]
      if (!next && partial) continue
      const upper = next ? rank(next) : end
      const step = Math.min(10, Math.floor((upper - lower) / (count + 1)))
      if (step < 1) continue
      const neighbors: TaskChange[] = []
      for (let i = 0; i < count; i++) {
        // The new or moved row will occupy index. Existing peers to its
        // right still have their original zero-based offset in the input.
        if (start + i === index) continue
        const item = peers[start + i - Number(start + i > index)]
        const position = lower + step * (i + 1)
        if (position === rank(item)) continue
        neighbors.push({ id: item.id, version: item.version, values: { position } })
      }
      return { position: lower + step * (index - start + 1), neighbors }
    }
  }
  if (partial && last === peers.length) return 'orderMore'
  return last - first >= 200 ? 'planLimit' : 'orderUnavailable'
}
