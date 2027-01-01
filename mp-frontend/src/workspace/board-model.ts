import { z } from 'zod'
import { trackWrite } from '../record-writes'
import { getRecord, RecordRequestError, page, recordDraft, recordRow, request, type RecordRow, type RecordValues, type Rebooking } from '../records'
import { compareDecimal } from '../ui/feedback/validation'
import { canSupplyFields, missingFields, targetInputs, targetRow, pipeline, previewTransition, transitionRecord } from './pipeline'
import { scope, type Membership } from './presentation'
import type { Screen } from './runtime'
import { displayKeys, fieldVisible, label, listFields, options, totalOperation as operation, valueFields, type display as renderField, type FieldInfo, type Schema } from './schema'
import type { LiveQuery } from '../record-live'

export type Criteria = { search?: string; filter?: object }
type Value = string | null
export type Lane = { value: Value; label: string; color?: string; active: boolean }
export type ColumnSide = 'left' | 'right'

export function insertedLane(order: Value[], anchor: string, side: ColumnSide, key: string) {
  const next = order.filter(item => item !== key)
  const index = next.indexOf(anchor)
  if (index < 0) return order
  next.splice(index + Number(side === 'right'), 0, key)
  return next
}

type Operation = z.infer<typeof operation>
// Keep every displayed total in one presentation/analytics snapshot.
export { maxTableMeasures } from './dashboard-source'

export function columnTotal(field?: FieldInfo) {
  if (!field || field.type === 'schedule' || field.multiple || field.relation || !fieldVisible(field, 'list')) return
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
  return valueFields(schema).filter(key => {
    const field = schema.fields[key]
    const [attr] = field.attributes
    return !field.multiple && field.attributes.length === 1 && attr.key === key &&
      attr.operators?.includes('eq') && attr.operators.includes('isNull') &&
      ['boolean', 'text', 'integer', 'decimal', 'date', 'datetime'].includes(attr.kind)
  })
}

export function measuresFor(schema: Schema) {
  return valueFields(schema).flatMap(key => {
    const field = schema.fields[key]
    if (field.multiple || field.type === 'currency' && !field.settings?.currency) return []
    const value = field.attributes.find(attr => attr.role === 'value' && ['integer', 'decimal'].includes(attr.kind) && attr.operators?.length)
    return value ? [{ key: value.key, label: label(key, field) }] : []
  })
}

export function boardFields(schema: Schema) {
  // The catalog can be empty today or grow beyond a single board request.
  // Withheld options, in contrast, cannot describe the user's columns.
  return dimensions(schema).filter(key => {
    const field = schema.fields[key]
    return field.type === 'enum' && Array.isArray(field.settings?.options)
  })
}

export function boardPreset(schema: Schema, groupBy: string, lane: Lane, pipelineKey?: string, allowed?: string[]): RecordValues | undefined {
  const field = schema.fields[groupBy]
  if (!lane.active || !field?.create || !fieldVisible(field, 'create') || lane.value === null) return
  if (allowed?.length && !allowed.includes(lane.value)) return
  const preset: RecordValues = { [groupBy]: lane.value }
  const primary = schema.pipelines?.[0]
  if (!primary) return preset
  // Only a graph's start stage is a valid initial value. An unfiltered
  // board can show the starts of several graphs sharing the stage field.
  const graph = schema.pipelines?.find(item =>
    (!pipelineKey || item.key === pipelineKey) &&
    (item.field !== groupBy || item.start === lane.value) &&
    (item.selector !== groupBy || item.key === lane.value))
  if (!graph) return
  if (graph.selector && (pipelineKey || graph !== primary || groupBy === graph.selector)) {
    if (!schema.fields[graph.selector]?.create || !fieldVisible(schema.fields[graph.selector], 'create')) return
    preset[graph.selector] = graph.key
    if (graph.start !== primary.start) {
      if (!schema.fields[graph.field]?.create || !fieldVisible(schema.fields[graph.field], 'create')) return
      preset[graph.field] = graph.start
    }
  }
  return preset
}

export function lanes(field: FieldInfo, t: (key: string) => string, order: Value[] = []): Lane[] {
  const values = options(field).map(option => ({ value: option.key, label: option.label, color: option.color, active: option.active }))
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

export function boardLanes(schema: Schema, groupBy: string,
  settings: { groupBy?: string; boardPipeline?: string; laneOrder?: Value[] }, fixedPipeline: boolean, b: (key: string) => string) {
  const graph = fixedPipeline || settings.boardPipeline ?
    schema.pipelines?.find(item => item.key === (settings.boardPipeline ?? '')) : undefined
  const order = settings.groupBy === groupBy ? settings.laneOrder : undefined
  const groups = lanes(schema.fields[groupBy], b, order?.length ? order : graph?.field === groupBy ? graph.stages : undefined)
  if (graph?.field === groupBy) return groups.filter(group => group.value !== null && graph.stages.includes(group.value))
  return fixedPipeline ? [] : groups
}

export function titleKey(schema: Schema) {
  const key = schema.titleField ?? 'name'
  return Object.hasOwn(schema.fields, key) && fieldVisible(schema.fields[key], 'list') ? key : undefined
}

export function boardCardFields(schema: Schema, groupBy: string, extra: string[] = ['createdBy', 'updatedAt']) {
  const fixed = new Set([titleKey(schema), groupBy, ...(schema.pipelines?.map(graph => graph.field) ?? [])])
  if (schema.object === 'Task') {
    fixed.add('status')
    fixed.add('stage')
  }
  const tags = schema.tagField
  if (tags) fixed.add(tags)
  const available = listFields(schema).filter(key => !fixed.has(key) && schema.fields[key].type !== 'image')
  const allowed = new Set(available)
  const selected = displayKeys(schema, extra)
  const shown = selected.filter(key => allowed.has(key))
  if (tags && schema.fields[tags]?.type === 'multi_enum' && fieldVisible(schema.fields[tags], 'list')) shown.push(tags)
  const projection = [...shown]
  if (schema.object === 'Task' && shown.some(key => !key.includes('.') && schema.fields[key].schedule) &&
    schema.fields.milestone && fieldVisible(schema.fields.milestone, 'list')) projection.push('milestone')
  return { available, selected, shown, projection }
}

export function boardSelection(schema: Schema, criteria: Criteria, key?: string) {
  if (!key) return criteria
  const selected = schema.pipelines?.find(item => item.key === key)
  const field = selected?.selector
  if (selected && !field && schema.pipelines?.length === 1) return criteria
  if (!field || !Object.hasOwn(schema.fields, field)) return
  const match = { field, op: 'eq', value: key }
  // Records created before the selector was introduced belong to the default graph.
  const graph = selected === schema.pipelines?.[0] ? { op: 'or', args: [match, { field, op: 'isNull' }] } : match
  return { ...criteria, filter: criteria.filter ? { op: 'and', args: [criteria.filter, graph] } : graph }
}

export function boardSort(schema: Schema, saved: LiveQuery['sort'], fallback: LiveQuery['sort']) {
  if (!saved) return fallback
  const available = valueFields(schema)
  const sort = saved.filter(term => available.some(key => schema.fields[key].attributes.some(attr => attr.sortable && attr.key === term.field)))
  return sort.length ? sort : undefined
}

type BoardTerm = { key: string; attr: string; kind: string; desc?: boolean; ranks?: Record<string, number> }

export function boardTerms(schema: Schema, sort: LiveQuery['sort']): BoardTerm[] {
  const available = valueFields(schema)
  return (sort ?? []).flatMap(({ field, desc }) => {
    for (const key of available) {
      const attr = schema.fields[key].attributes.find(item => item.key === field && item.sortable)
      if (attr) return [{ key, attr: field, kind: attr.kind, desc }]
    }
    return []
  })
}

function sortValue(row: RecordRow, term: BoardTerm) {
  if (row.ruleStates?.[term.key]?.visible === false) return null
  const value = row.values[term.attr]
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null
}

export function compareTerms(a: RecordRow, b: RecordRow, terms: BoardTerm[]) {
  for (const term of terms) {
    const left = sortValue(a, term)
    const right = sortValue(b, term)
    if (left === right) continue
    // Both sort directions place missing and withheld attributes last.
    if (left === null || right === null) return left === null ? 1 : -1
    let order = left < right ? -1 : 1
    if (typeof left === 'string' && typeof right === 'string') {
      if (term.ranks) {
        const ranks = term.ranks
        const rank = (value: string) => Object.hasOwn(ranks, value) ? ranks[value] : Number.MAX_SAFE_INTEGER
        order = rank(left) - rank(right) || left.localeCompare(right)
      }
      if (term.kind === 'decimal') order = compareDecimal(left, right)
      if (term.kind === 'datetime') {
        const micros = (value: string) => Number((value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0'))
        order = Date.parse(left) - Date.parse(right) || micros(left) - micros(right)
      }
    }
    if (order) return term.desc ? -order : order
  }
  return 0
}

// Keep the authorized server order of the loaded prefix. Only the provisional
// card needs an insertion point, including when a later page is still unloaded.
export function automaticSlot(terms: BoardTerm[], row: RecordRow, records: readonly RecordRow[]) {
  const index = records.findIndex(item => {
    const order = compareTerms(row, item, terms)
    return order ? order < 0 : row.id < item.id
  })
  return index < 0 ? records.length : index
}

const boardPage = z.object({ scope, boardVersion: z.int().positive().optional(), columns: page.extend({ total: z.int().nonnegative() }).array() })
export type BoardPage = z.infer<typeof boardPage>
export type BoardRequest = {
  membersOf?: Membership
  object: string
  groupBy: string
  manual?: boolean
  query: Criteria & { fields: string[]; relatedFields?: string[]; limit: number; includeAvatar: boolean; includeCover?: boolean; sort?: LiveQuery['sort'] }
}

const maxBoardColumns = 32

export async function readBoard(screen: Screen, base: BoardRequest, columns: { value: Value; cursor?: string }[], signal?: AbortSignal) {
  // The API caps a request at 32 columns and 200 rows. Keep the same query
  // limit for continuations. A later journal update can affect an earlier
  // batch, so subscribe from the first cursor and reject mixed permissions.
  let board: BoardPage | undefined
  for (let offset = 0; offset < columns.length; offset += maxBoardColumns) {
    const batch = columns.slice(offset, offset + maxBoardColumns)
    const response = boardPage.parse(await request('presentation/kanban', {
      method: 'POST', csrfToken: screen.csrfToken, body: { ...base, columns: batch },
    }, signal))
    if (response.scope.revision !== screen.schema.revision || response.columns.length !== batch.length ||
      (base.manual === true) !== (response.boardVersion !== undefined) ||
      board && (response.scope.acl !== board.scope.acl || response.boardVersion !== board.boardVersion)) {
      throw new RecordRequestError(409)
    }
    if (!board) board = response
    else board.columns.push(...response.columns)
  }
  if (!board) throw new RecordRequestError(400)
  return board
}

export type Position = { boardVersion: number; before?: string; after?: string }

export function dropPosition(boardVersion: number, row: RecordRow, column: readonly RecordRow[], index: number): Position {
  const others = column.filter(item => item.id !== row.id)
  if (others[index]) return { boardVersion, before: others[index].id }
  // A loaded page may end before the actual end of the lane.
  const previous = others.at(-1)
  return previous ? { boardVersion, after: previous.id } : { boardVersion }
}

type CardMove = { id: string; version: number; value: Value } & (
  | { object: string; groupBy: string; position?: Position & { modelRevision?: never; values?: never }; values?: RecordValues }
  | { object: string; groupBy: string; position: Position & { modelRevision: string; values: RecordValues }; values?: never }
  | { object: 'Task'; groupBy: 'status'; position: Position & { modelRevision?: never; values?: never }
      taskOutcome?: string; values?: RecordValues; bookingBacklog?: boolean; rebook?: Rebooking }
)

export function commitCard(body: CardMove, csrfToken: string, idempotencyKey: string, signal?: AbortSignal) {
  const { object, id, version, groupBy, position, values } = body
  const taskOutcome = 'taskOutcome' in body && body.taskOutcome
  const fields = [groupBy, ...Object.keys(values ?? position?.values ?? {}), ...taskOutcome ? ['outcome'] : []]
  return trackWrite({ object, id, version }, fields, async () =>
    recordRow.parse(await request('presentation/kanban/move', { method: 'POST', csrfToken, body, idempotencyKey }, signal)))
}

// Only a saved row's pipeline describes its permitted moves. The schema's
// startActions describe drafts and cannot stand in for these row permissions.
export async function pipelineTargets(schema: Schema, row: RecordRow, field: string, signal?: AbortSignal) {
  const state = pipeline.parse(await request('records/' + schema.object + '/' + row.id + '/pipeline', { method: 'GET' }, signal))
  if (state.modelRevision !== schema.revision || state.version !== row.version) throw new RecordRequestError(409)
  if (state.field !== field) return []
  if (state.stage !== row.values[field]) throw new RecordRequestError(409)
  return state.transitions.filter(edge => edge.from === state.stage).map(edge => edge.to)
}

export async function moveCard({ schema, csrfToken }: Screen, row: RecordRow, groupBy: string, value: Value,
  position?: Position, values?: RecordValues, onValidated?: (preview?: RecordRow) => void, targets?: string[], signal?: AbortSignal) {
  const { object } = schema
  const { id, version } = row
  const idempotencyKey = crypto.randomUUID()
  const path = 'records/' + object + '/' + id
  const target = { object, id, version, groupBy, value }
  if (position && row.values[groupBy] === value) {
    onValidated?.()
    return commitCard({ ...target, position }, csrfToken, idempotencyKey, signal)
  }
  try {
    if (schema.fields[groupBy].update) {
      let preview: RecordRow | undefined
      if (schema.kanban) {
        const response = await request(path + '/validate', { method: 'POST', csrfToken, body: { version, values: { ...values, [groupBy]: value } } }, signal)
        const view = recordDraft.pick({ preview: true, ruleStates: true })
          .extend({ version: z.int(), schemaRevision: z.string() }).parse(response)
        if (view.version !== version || view.schemaRevision !== schema.revision) throw new RecordRequestError(409)
        const prepared = view.preview?.find(item => item.object === object && item.id === id)
        if (prepared || view.ruleStates) preview = { ...row, ruleStates: view.ruleStates ?? row.ruleStates,
          values: { ...row.values, ...values, [groupBy]: value, ...prepared?.values } }
      }
      onValidated?.(preview)
      return await commitCard({ ...target, position, values }, csrfToken, idempotencyKey, signal)
    }
    if (!value || !(targets ?? await pipelineTargets(schema, row, groupBy, signal)).includes(value)) return
    const body = { modelRevision: schema.revision, version, to: value, values: values ?? {} }
    if (!position) return await transitionRecord({ object, id, field: groupBy }, csrfToken, body, idempotencyKey, onValidated, signal)
    const preview = await previewTransition(path, csrfToken, body, signal)
    if (preview.row.id !== id) throw new RecordRequestError(409)
    onValidated?.(preview.row)
    return await commitCard({ ...target, position: { ...position, modelRevision: schema.revision, values: body.values } }, csrfToken, idempotencyKey, signal)
  } catch (reason) {
    const required = missingFields(reason, object, id)
    if (!required.length || values !== undefined) throw reason
    const detail = targetRow(await getRecord(object, id, { includeAvatar: false, includeCover: false }, signal), targetInputs(reason, object, id))
    if (detail.version !== version) throw new RecordRequestError(409)
    if (!canSupplyFields(schema, detail, required)) throw new RecordRequestError(403, 'TRANSITION_INPUT_UNAVAILABLE')
    return { required, detail }
  }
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
export const scopedGroups = z.object({ scope, groups: group.omit({ drilldown: true }).array() })
export const pipelineGroups = scopedGroups.extend({ historyAvailable: z.boolean(), historyComplete: z.boolean() })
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
