import { z } from 'zod'
import type { RecordRow } from '../records'

// Display selections accept one singular hop. Sorts, writes and measures
// still use local keys and must never inherit this broader syntax.
export const displayPath = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}(?:\.[a-z][A-Za-z0-9]{0,127})?$/)

export function displayProjection(keys: readonly string[]) {
  const fields: string[] = []
  const relatedFields: string[] = []
  for (const key of keys) {
    if (key.includes('.')) relatedFields.push(key)
    else fields.push(key)
  }
  return { fields, ...relatedFields.length && { relatedFields } }
}

export function displayValues(row: Pick<RecordRow, 'values' | 'relatedValues'>, key: string) {
  return key.includes('.') ? row.relatedValues ?? {} : row.values
}
