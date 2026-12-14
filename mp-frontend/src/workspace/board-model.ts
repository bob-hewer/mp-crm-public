import { z } from 'zod'
import { RecordRequestError, page, recordRow, request, type RecordRow } from '../records'
import { pipeline, transitionRecord } from './pipeline'
import { scope } from './presentation'
import type { Screen } from './runtime'
import { fieldVisible, options, type FieldInfo, type Schema } from './schema'
import type { LiveQuery } from '../record-live'

export type Criteria = { search?: string; filter?: object }
type Value = string | boolean | null
export type Lane = { value: Value; label: string; color?: string; active: boolean }

export function dimensions(schema: Schema) {
  return Object.keys(schema.fields).filter(key => {
    const field = schema.fields[key]
    const [attr] = field.attributes
    return fieldVisible(field, 'list') && !field.multiple && field.attributes.length === 1 && attr.key === key &&
      attr.operators?.includes('eq') && attr.operators.includes('isNull') &&
      ['boolean', 'text', 'integer', 'decimal', 'date', 'datetime'].includes(attr.kind)
  })
}

export function boardFields(schema: Schema) {
  return dimensions(schema).filter(key => {
    const field = schema.fields[key]
    if (field.type === 'boolean') return true
    if (field.type !== 'enum' || field.settings?.allowCustomOptions) return false
    const count = options(field).length
    return count > 0 && count <= 31
  }).sort((a, b) => Number(schema.fields[a].type === 'boolean') - Number(schema.fields[b].type === 'boolean'))
}

export function lanes(field: FieldInfo, t: (key: string) => string): Lane[] {
  const values = field.type === 'boolean' ?
    [true, false].map(value => ({ value, label: t(value ? 'yes' : 'no'), active: true })) :
    options(field).map(option => ({ value: option.key, label: option.label, color: option.color, active: option.active }))
  return [...values, { value: null, label: t('emptyValue'), active: field.settings?.required !== true }]
}

export function titleKey(schema: Schema) {
  const key = schema.titleField ?? 'name'
  return Object.hasOwn(schema.fields, key) && fieldVisible(schema.fields[key], 'list') ? key : undefined
}

const boardPage = z.object({ scope, columns: page.extend({ total: z.int().nonnegative() }).array() })
export type BoardPage = z.infer<typeof boardPage>
export type BoardRequest = {
  object: string
  groupBy: string
  query: Criteria & { fields: string[]; limit: number; includeAvatar: false; sort?: LiveQuery['sort'] }
}

export async function readBoard(screen: Screen, base: BoardRequest, columns: { value: Value; cursor?: string }[], signal?: AbortSignal) {
  const response = boardPage.parse(await request('presentation/kanban', {
    method: 'POST', csrfToken: screen.csrfToken, body: { ...base, columns },
  }, signal))
  if (response.scope.revision !== screen.schema.revision || response.columns.length !== columns.length) {
    throw new RecordRequestError(409)
  }
  return response
}

export async function moveCard({ schema, csrfToken }: Screen, row: RecordRow, groupBy: string, value: Value) {
  const { object } = schema
  const { id, version } = row
  const method = 'POST'
  const idempotencyKey = crypto.randomUUID()
  // The server excludes every pipeline field from ordinary updates. A
  // read-only enum alone does not imply a pipeline or a permitted edge.
  if (schema.fields[groupBy].update) {
    const body = { object, id, version, groupBy, value }
    return recordRow.parse(await request('presentation/kanban/move', { method, csrfToken, body, idempotencyKey }))
  }
  if (typeof value !== 'string') throw new RecordRequestError(403)
  const path = 'records/' + object + '/' + id
  const state = pipeline.parse(await request(path + '/pipeline', { method: 'GET' }))
  if (state.modelRevision !== schema.revision || state.version !== version) throw new RecordRequestError(409)
  if (state.field !== groupBy || !state.transitions.some(edge => edge.from === state.stage && edge.to === value)) {
    throw new RecordRequestError(403)
  }
  const body = { modelRevision: state.modelRevision, version, to: value, values: {} }
  return transitionRecord(path, csrfToken, body, idempotencyKey)
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])
const group = z.object({
  keys: scalar.array(), values: z.array(scalar).min(1), drilldown: z.record(z.string(), z.json()),
})
export type Group = z.infer<typeof group>
export const chart = z.object({ scope, groups: group.array() })
export const details = z.object({ scope, records: page })
