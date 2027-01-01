import type { RecordRow } from '../records'
import type { BoardColumn } from '../ui/records/RecordBoard'

export const moveTimeoutMs = 10000

export function isMoveTimeout(reason: unknown) {
  return reason instanceof DOMException && reason.name === 'TimeoutError'
}

// One budget covers the network steps of a move. A shared query refresh
// can outlive our wait, but the write itself must consume the abort signal.
export async function withMoveTimeout<T>(run: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal
  signal.throwIfAborted()
  const timer = setTimeout(() => controller.abort(new DOMException('Board move timed out', 'TimeoutError')), moveTimeoutMs)
  let abort!: () => void
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([run(signal), stopped])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

type Column = BoardColumn<RecordRow>
export type BoardMove = {
  access?: string
  row: RecordRow
  from: string
  column: string
  index: number
  source?: Column['aggregate']
  destination?: Column['aggregate']
}

// A grouped query can finish before the row query. Keep the two original
// reductions with the command so a live refresh cannot subtract a card twice.
export function boardMove(columns: readonly Column[], row: RecordRow, column: string, index: number, access?: string): BoardMove | undefined {
  const source = columns.find(lane => lane.records.some(item => item.id === row.id))
  const destination = columns.find(lane => lane.id === column)
  if (!source || !destination) return
  return { row, from: source.id, column, index, access, source: source.aggregate, destination: destination.aggregate }
}

// The cached pages remain the authority for permissions, position anchors
// and versions. Removing the projection on failure restores the latest pages.
export function projectMove(columns: readonly Column[], move?: BoardMove, preview?: RecordRow, access?: string) {
  if (!move || move.access !== access || !columns.some(lane => lane.id === move.column)) return columns
  const { row, from, column, index } = move
  const current = columns.find(lane => lane.id === from)?.records.find(item => item.id === row.id)
  if (!current || current.version !== row.version) return columns
  const card = preview ?? current
  return columns.map(lane => {
    if (lane.id !== from && lane.id !== column) return lane
    const records = lane.records.filter(item => item.id !== row.id)
    if (lane.id === column) records.splice(index, 0, card)
    if (from === column) return { ...lane, records }
    const leaving = lane.id === from
    const delta = leaving ? -1 : 1
    const total = (lane.total ?? lane.records.length) + delta
    const original = leaving ? move.source : move.destination
    const value = original?.adjust?.(leaving ? current : card, delta, total)
    return { ...lane, records, total, aggregate: lane.aggregate && original && lane.aggregate.label === original.label
      ? { ...original, value: value ?? original.value } : lane.aggregate }
  })
}

// SUM is an exact SQL decimal, including amounts beyond Number.MAX_SAFE_INTEGER.
export function adjustMeasure(op: string, raw: unknown, value: unknown, delta: -1 | 1, count: number) {
  if (op !== 'sum' && op !== 'count') return
  if (!count) return '0'
  if (value == null || raw == null) return
  const current = String(raw)
  const amount = op === 'count' ? '1' : String(value)
  if (![current, amount].every(text => /^-?\d+(?:\.\d+)?$/.test(text))) return
  const scale = Math.max(...[current, amount].map(text => text.split('.')[1]?.length ?? 0))
  function units(text: string) {
    const [whole, fraction = ''] = text.split('.')
    return BigInt(whole + fraction.padEnd(scale, '0'))
  }
  const sum = units(current) + BigInt(delta) * units(amount)
  if (op === 'count' && sum < 0n) return
  const digits = (sum < 0n ? -sum : sum).toString().padStart(scale + 1, '0')
  return (sum < 0n ? '-' : '') + (scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits)
}
