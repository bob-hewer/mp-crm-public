import { z } from 'zod'
import type { FieldInfo, Schema } from './schema'
import type { RecordRow } from '../records'

// Display selections accept one singular hop. Sorts, writes and measures
// still use local keys and must never inherit this broader syntax.
export const displayPath = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}(?:\.[a-z][A-Za-z0-9]{0,127})?$/)

export function projectionKeys(keys: readonly string[], schema?: Pick<Schema, 'fields'>) {
  return [...new Set(keys.flatMap(key => {
    const schedule = schema?.fields[key]?.schedule
    return schedule ? Object.values(schedule).filter((part): part is string => !!part) : [key]
  }))]
}

export function displayProjection(keys: readonly string[], schema?: Pick<Schema, 'fields'>) {
  const fields: string[] = []
  const relatedFields: string[] = []
  for (const key of projectionKeys(keys, schema)) {
    if (key.includes('.')) relatedFields.push(key)
    else fields.push(key)
  }
  return { fields, ...relatedFields.length && { relatedFields } }
}

export function displayAttributes(key: string, field: FieldInfo) {
  if (field.schedule) return Object.values(field.schedule).filter((part): part is string => !!part)
  return field.multiple || !field.attributes.length ? [key] : field.attributes.map(attribute => attribute.key)
}

export function displayValues(row: Pick<RecordRow, 'values' | 'relatedValues' | 'ruleStates'>, key: string, field?: FieldInfo) {
  const values = key.includes('.') ? row.relatedValues ?? {} : row.values
  if (!field?.schedule || !row.ruleStates) return values
  const allowed: RecordRow['values'] = {}
  for (const part of Object.values(field.schedule)) {
    if (part && row.ruleStates[part]?.visible !== false && row.ruleStates[part.split('.')[0]]?.visible !== false) {
      allowed[part] = values[part]
    }
  }
  return allowed
}
