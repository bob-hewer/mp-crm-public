import { z } from 'zod'
import { recordRow, type RecordRow } from './records'

const extension = recordRow.pick({ id: true, version: true, values: true, relatedValues: true }).strict()

export const pageDelta = z.object({
  items: z.array(recordRow),
  extend: z.array(extension).optional(),
  order: z.array(recordRow.shape.id).optional(),
  nextCursor: z.string(),
  total: z.int().nonnegative().optional(),
})

export type RecordPage = {
  rows: RecordRow[]
  nextCursor?: string
  total?: number
}

function extendRow(row: RecordRow | undefined, added: z.infer<typeof extension>) {
  if (!row || row.version !== added.version ||
      Object.keys(added.values).some(key => Object.hasOwn(row.values, key)) ||
      Object.keys(added.relatedValues ?? {}).some(key => Object.hasOwn(row.relatedValues ?? {}, key))) {
    throw new Error('Invalid live column extension')
  }
  return {
    ...row,
    values: { ...row.values, ...added.values },
    ...(added.relatedValues && { relatedValues: { ...row.relatedValues, ...added.relatedValues } }),
  }
}

// Only server rows are a valid basis for a delta. Neither optimistic edits nor
// HTTP acknowledgements share this projection or its column set.
export function applyPage(previous: RecordPage | undefined, delta: z.infer<typeof pageDelta>, id?: string): RecordPage {
  const { items, extend, order, nextCursor, total } = delta
  if (!previous && !order) throw new Error('Missing initial live order')
  if (previous && !items.length && !extend?.length && !order) {
    return { rows: previous.rows, nextCursor: nextCursor || undefined, total }
  }

  const rows = new Map(previous?.rows.map(row => [row.id, row]))
  const changed = new Set<string>()
  for (const row of items) {
    // A rename or permission change on a related record need not bump the root version.
    if (changed.has(row.id) || row.version < (rows.get(row.id)?.version ?? 0)) throw new Error('Invalid live replacement')
    rows.set(row.id, row)
    changed.add(row.id)
  }
  for (const added of extend ?? []) {
    if (changed.has(added.id)) throw new Error('Duplicate live change')
    rows.set(added.id, extendRow(rows.get(added.id), added))
    changed.add(added.id)
  }

  const ids = order ?? previous!.rows.map(row => row.id)
  if (id && (ids.length !== 1 || ids[0] !== id)) throw new Error('Unexpected live card')
  const result = ids.map(key => {
    const row = rows.get(key)
    if (!row) throw new Error('Unknown or duplicate live row')
    rows.delete(key)
    changed.delete(key)
    return row
  })
  if (changed.size) throw new Error('Live change outside the page')
  return { rows: result, nextCursor: nextCursor || undefined, total }
}
