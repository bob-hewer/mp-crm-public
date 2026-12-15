import { z } from 'zod'
import { RecordRequestError, page, recordRow, request, type RecordRow } from '../records'
import { pipeline, transitionRecord } from './pipeline'
import { scope } from './presentation'
import type { Screen } from './runtime'
import { fieldVisible, label, options, totalOperation as operation, type display as renderField, type FieldInfo, type Schema } from './schema'
import type { LiveQuery } from '../record-live'

export type Criteria = { search?: string; filter?: object }
type Value = string | boolean | null
export type Lane = { value: Value; label: string; color?: string; active: boolean }

type Operation = z.infer<typeof operation>
// Keep every displayed total in one presentation/analytics snapshot.
export { maxTableMeasures } from './dashboard-source'

export function columnTotal(field?: FieldInfo) {
  if (!field || field.multiple || field.relation || !fieldVisible(field, 'list')) return
  const attr = field.attributes.find(item => item.role === 'value' && item.operators?.length)
  if (!attr || !['integer', 'decimal', 'date', 'datetime', 'text', 'boolean', 'uuid'].includes(attr.kind)) return
  const currency = field.settings?.currency
  const unit = field.type === 'currency' && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : undefined
  const numeric = (attr.kind === 'integer' || attr.kind === 'decimal') && (field.type !== 'currency' || !!unit)
  const operations: Operation[] = numeric ? operation.options :
    attr.kind === 'date' || attr.kind === 'datetime' ? ['min', 'max', 'count'] : ['count']
  return { attr, operations, unit }
}

export function dimensions(schema: Schema) {
  return Object.keys(schema.fields).filter(key => {
    const field = schema.fields[key]
    const [attr] = field.attributes
    return fieldVisible(field, 'list') && !field.multiple && field.attributes.length === 1 && attr.key === key &&
      attr.operators?.includes('eq') && attr.operators.includes('isNull') &&
      ['boolean', 'text', 'integer', 'decimal', 'date', 'datetime'].includes(attr.kind)
  })
}

export function measuresFor(schema: Schema) {
  return Object.entries(schema.fields).flatMap(([key, field]) => {
    if (!fieldVisible(field, 'list') || field.multiple || field.type === 'currency' && !field.settings?.currency) return []
    const value = field.attributes.find(attr => attr.role === 'value' && ['integer', 'decimal'].includes(attr.kind) && attr.operators?.length)
    return value ? [{ key: value.key, label: label(key, field) }] : []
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

export function lanes(field: FieldInfo, t: (key: string) => string, order: Value[] = []): Lane[] {
  const values = field.type === 'boolean' ?
    [true, false].map(value => ({ value, label: t(value ? 'yes' : 'no'), active: true })) :
    options(field).map(option => ({ value: option.key, label: option.label, color: option.color, active: option.active }))
  const all: Lane[] = [...values, { value: null, label: t('emptyValue'), active: field.settings?.required !== true }]
  // An option can disappear or be added after a display preference was saved.
  const remaining = new Map(all.map(lane => [lane.value, lane]))
  const ordered: Lane[] = []
  for (const key of order) {
    const lane = remaining.get(key)
    if (lane) ordered.push(lane)
    remaining.delete(key)
  }
  return [...ordered, ...remaining.values()]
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
// SQL reductions are decimal strings. Only geometry and axis ticks use
// floating point. A label, tooltip or metric must preserve every digit.
export function quantity(value: Group['values'][number], unit: string | undefined, locale: string, empty: string) {
  if (value === null) return empty
  const raw = String(value)
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw)
  if (!parts) return raw
  const [, sign, whole, fraction] = parts
  const grouped = BigInt(whole).toLocaleString(locale)
  const decimal = fraction ? (locale === 'ru' ? ',' : '.') + fraction : ''
  return sign + grouped + decimal + (unit ? ' ' + unit : '')
}

export function formatMeasure(raw: Group['values'][number], unit: string | undefined, locale: string,
  field: FieldInfo | undefined, key: string, display: typeof renderField) {
  const kind = field?.attributes.find(attr => attr.key === key)?.kind
  if (field && raw !== null && (kind === 'date' || kind === 'datetime')) {
    return display({ ...field, type: kind }, { [key]: raw }, key)
  }
  return quantity(raw, unit, locale, '—')
}

export const chart = z.object({ scope, groups: group.array() })
// A membership metric has no valid drilldown through the ordinary list query.
export const memberMetric = z.object({ scope, groups: group.omit({ drilldown: true }).extend({ keys: z.tuple([]) }).array().length(1) })
export const details = z.object({ scope, records: page })
export const activity = z.object({ scope, activity: z.object({
  items: z.array(z.object({
    eventId: z.int().positive(), object: z.string(), id: z.guid(), version: z.int().positive(),
    action: z.enum(['create', 'update', 'delete', 'restore']), at: z.iso.datetime({ offset: true }),
  })),
  nextBefore: z.int().positive().optional(),
}) })

export async function dataset<T extends { scope: z.infer<typeof scope> }>(
  { schema, csrfToken }: Screen, parser: z.ZodType<T>, body: object, signal?: AbortSignal,
) {
  const data = parser.parse(await request('presentation/analytics', {
    method: 'POST', csrfToken, body: { ...body, object: schema.object },
  }, signal))
  if (data.scope.revision !== schema.revision) throw new RecordRequestError(409)
  return data
}
