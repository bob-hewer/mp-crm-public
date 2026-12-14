import { z } from 'zod'
import { request } from '../records'
import { objectKey } from './schema'

const managerField = z.object({ key: z.string(), open: z.boolean() })
const property = z.object({ path: z.string(), editable: z.boolean(), value: z.json().optional() })
const managerObject = z.object({
  key: objectKey, open: z.boolean(), addFields: z.boolean(), addRelations: z.boolean(),
  fields: managerField.array().optional(), properties: property.array().optional(),
})
const revision = z.string().regex(/^[0-9a-f]{64}$/)
export const manager = z.object({
  revision, objects: managerObject.array(), relationTargets: objectKey.array(),
  fieldTypes: z.object({ key: z.string(), instanceOpen: z.boolean() }).array(),
})
export const review = z.object({ revision, candidate: revision, objects: managerObject.array() })
export const receipt = z.object({ revision })

const values = z.record(z.string(), z.json())
const definition = z.strictObject({
  settings: values.optional(),
  fields: z.record(z.string(), z.looseObject({ type: z.string(), settings: values.optional() })).optional(),
  relations: values.optional(),
})
const exported = z.object({
  format: z.literal('mpcrm.configuration'), version: z.literal(1),
  objects: z.record(objectKey, definition), records: z.array(z.never()).length(0),
})
export type Definition = z.infer<typeof definition>
export type Manager = z.infer<typeof manager>
export type ObjectSummary = z.infer<typeof managerObject>
export type Publication = { revision: string; objects: Record<string, Definition> }

export async function sourceFor(object: string, csrfToken: string, signal: AbortSignal) {
  // The manager's properties can omit settings. Only a complete, authored
  // document is safe to extend and send back to the replacement endpoint.
  const source = exported.parse(await request('admin/configuration/export', {
    method: 'POST', csrfToken, body: { objects: [object] },
  }, signal)).objects[object]
  if (!source) throw new Error('Missing object definition')
  return source
}

export const fieldKinds = ['short_text', 'long_text', 'integer', 'decimal', 'currency', 'boolean',
  'email', 'phone', 'url', 'date', 'datetime', 'duration', 'enum', 'multi_enum', 'relation', 'relation_many',
  'rich_text', 'contact', 'multi_contact', 'string_array', 'multi_email', 'multi_phone', 'multi_url',
  'image', 'attachments'] as const

export function newField() {
  return {
    key: '', label: '', type: 'short_text', required: false, when: '', options: '',
    pipeline: false, reopen: false, moves: new Map<string, string[]>(), target: '', mode: 'none',
  }
}
export type DraftField = ReturnType<typeof newField>

export function choices(text: string) {
  return text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const delimiter = line.indexOf('=')
    return delimiter < 0 ? { key: line, label: line } :
      { key: line.slice(0, delimiter).trim(), label: line.slice(delimiter + 1).trim() }
  })
}

export function conditionChoices(source: Definition, fields: DraftField[]) {
  const result = new Map<string, string>()
  for (const [key, { type, settings }] of Object.entries(source.fields ?? {})) {
    if (type !== 'boolean' || settings?.archived || settings?.deleted) continue
    result.set(key, typeof settings?.label === 'string' ? settings.label : key)
  }
  for (const { type, key, label } of fields) {
    if (type === 'boolean' && key) result.set(key, label || key)
  }
  return result
}

export function fieldProblem(field: DraftField, fields: DraftField[], existing: Set<string>, conditions: Map<string, string>) {
  if (!/^[a-z][A-Za-z0-9]{0,127}$/.test(field.key)) return 'invalidField'
  if (existing.has(field.key) || fields.some(other => other !== field && field.key === other.key)) return 'duplicate'
  if (!field.label.trim()) return 'missingName'
  if (field.type === 'enum' || field.type === 'multi_enum') {
    const options = choices(field.options)
    if (!options.length || options.some(item => !item.key || !item.label) ||
        new Set(options.map(item => item.key)).size !== options.length) return 'invalidOptions'
    if (field.pipeline && options.length < 3) return 'shortPipeline'
    if (field.pipeline && field.moves.size) {
      const keys = options.map(option => option.key)
      const active = new Set(keys.slice(0, -2))
      const reachable = new Set([keys[0]])
      for (const [from, destinations] of field.moves) {
        if (!active.has(from) || destinations.some(key => key === from || !keys.includes(key))) return 'invalidMoves'
      }
      for (const from of reachable) {
        if (active.has(from)) for (const to of destinations(field, keys, from)) reachable.add(to)
      }
      if (reachable.size !== keys.length) return 'unreachable'
    }
  }
  if (field.type.startsWith('relation') && !field.target) return 'missingTarget'
  if (field.when && (field.when === field.key || !conditions.has(field.when))) return 'missingCondition'
}

export function destinations(field: DraftField, keys: string[], from: string) {
  return field.moves.get(from) ?? [keys[keys.indexOf(from) + 1], keys[keys.length - 1]]
}

function pipeline(field: DraftField, keys: string[]) {
  const stages = keys.map((key, index) => {
    const kind = index === 0 ? 'start' : index === keys.length - 1 ? 'failure' :
      index === keys.length - 2 ? 'success' : 'normal'
    return { key, kind }
  })
  const transitions = stages.slice(0, -2).flatMap(({ key: from }) =>
    destinations(field, keys, from).map(to => ({ from, to })))
  if (field.reopen) transitions.push(...keys.slice(-2).map(from => ({ from, to: keys[0] })))
  return { field: field.key, stages, transitions }
}

export function compileFields(source: Definition, label: string, added: DraftField[]) {
  const settings: z.infer<typeof values> = { ...source.settings, label: label.trim() }
  const fields = { ...source.fields }
  const relations = { ...source.relations }
  for (const field of added) {
    const config: z.infer<typeof values> = { label: field.label.trim() }
    if (field.type === 'image') config.mode = field.mode
    else if (field.when) config.rules = { required: [{ field: field.when, op: 'eq', value: true }] }
    else if (field.required) config.required = true
    if (field.type === 'enum' || field.type === 'multi_enum') {
      const options = choices(field.options)
      config.options = options
      if (field.pipeline) settings.pipeline = pipeline(field, options.map(option => option.key))
    }
    if (field.type.startsWith('relation')) relations[field.key] = { targets: [field.target] }
    fields[field.key] = { type: field.type, settings: config }
  }
  return { ...source, settings, fields, ...(Object.keys(relations).length && { relations }) }
}

export const policy = z.looseObject({
  revision, defaultRoleId: z.guid(), availableScopes: z.array(z.string()),
  grants: z.array(z.looseObject({ roleId: z.guid(), action: z.string(), scope: z.string() })),
})
export type Policy = z.infer<typeof policy>

// Never replace scoped field-level exceptions with a broad role grant.
export function roleScope(base: Policy, action: string) {
  const grants = base.grants.filter(g => g.action === action && g.roleId === base.defaultRoleId)
  if (grants.length === 0) return 'none'
  if (grants.length > 1 || Object.keys(grants[0]).length !== 3) return 'custom'
  return grants[0].scope
}

export function updatePolicy(base: Policy, edits: Record<string, string>) {
  const grants = base.grants.filter(g => g.roleId !== base.defaultRoleId || !Object.hasOwn(edits, g.action))
  for (const [action, scope] of Object.entries(edits)) {
    if (roleScope(base, action) === 'custom' || scope !== 'none' && !base.availableScopes.includes(scope)) {
      throw new Error('Unsupported grant')
    }
    if (scope !== 'none') grants.push({ roleId: base.defaultRoleId, action, scope })
  }
  return { ...base, grants }
}
