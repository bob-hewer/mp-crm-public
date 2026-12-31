import { z } from 'zod'
import { recordRow } from '../records'
import { catalogLabels, exported } from './builder-model'
import { objectKey } from './schema'

export const selectionLimit = 200
export const packageLimit = 16 * 1024 * 1024
export class InvalidSystem extends Error {}
export class SystemLimit extends Error {}
export class InvalidPackage extends Error {}
export class TransferLimit extends Error {}

const id = recordRow.shape.id
const properties = z.record(z.string(), z.unknown())
// Let the server report invalid catalog properties with the same paths and
// reasons as apply. Catalog labels are optional for building selectors.
const bundle = exported.loose().extend({
  catalogs: z.unknown().optional(),
  messages: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  roles: z.record(z.guid(), z.object({
    name: z.string(), key: z.string(), permissions: z.record(z.string(), z.unknown()),
  })).default({}),
  objects: z.record(objectKey, properties),
  records: z.strictObject({ object: objectKey, id, values: properties }).array().max(selectionLimit),
})

// Parse only to build the selectors. Values are never serialized back from
// JS numbers, including values inside definitions and unselected records.
export function parsePackage(source: string) {
  const data = bundle.parse(JSON.parse(source))
  const objects = Object.keys(data.objects)
  const hasMessages = !!data.messages && !!Object.keys(data.messages).length
  const records = data.records.map(row => row.id)
  if (objects.length > selectionLimit || !objects.length && !records.length && !Object.keys(data.roles).length && !hasMessages ||
    new Set(records).size !== records.length) throw new InvalidPackage()

  const titles = new Map(objects.map(key => {
    const settings = properties.safeParse(data.objects[key].settings).data
    return [key, typeof settings?.titleField === 'string' ? settings.titleField : 'name']
  }))
  const labels = Object.fromEntries(data.records.map(({ object, id, values }) => {
    const title = values[titles.get(object) ?? 'name']
    return [id, [object, typeof title === 'string' && title.slice(0, 100), id].filter(Boolean).join(' · ')]
  }))
  const owners = Object.fromEntries(data.records.map(row => [row.id, row.object]))
  const lists = exported.shape.catalogs.safeParse(data.catalogs)
  const catalogs = Object.fromEntries(catalogLabels(lists.data ?? {}))
  return { source: source.trim(), objects, records, labels, owners, catalogs, roles: data.roles, hasMessages }
}

export type Package = ReturnType<typeof parsePackage>
const match = z.object({
  id, version: z.int().nonnegative(), fields: z.string().array(), unique: z.boolean(), groupId: z.int().optional(),
})
const difference = z.object({
  path: z.string().startsWith('/'), label: z.string(),
  kind: z.enum(['object', 'role', 'setting', 'field', 'record', 'catalog']),
  get children(): z.ZodOptional<z.ZodArray<typeof difference>> { return z.array(difference).optional() },
})
export type Difference = z.infer<typeof difference>
export type Choices = Record<string, 'keep' | 'replace'>

export const review = z.object({
  differences: difference.array().optional(),
  losses: z.object({
    objects: z.string().array(), fields: z.string().array(), records: z.record(z.string(), z.string().array()),
  }).optional(),
  revision: z.string().regex(/^[0-9a-f]{64}$/), digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  objects: objectKey.array(), catalogs: z.guid().array().optional(), records: z.int().nonnegative(),
  settings: z.string().array().optional(),
  creationChanges: z.array(z.object({ object: objectKey, field: z.string(), targets: objectKey.array() })).optional(),
  dependencies: z.record(objectKey, objectKey.array()), external: z.record(id, objectKey),
  matches: z.record(id, match.array()),
  conflicts: z.array(z.object({ object: z.string(), path: z.string().optional(), code: z.string() })),
})

export type Review = z.infer<typeof review>
export type Decisions = Record<string, string>
export type RoleScope = { permissions?: string[]; fields?: Record<string, string[]> }
export type RolePlan = Record<string, ({ action: 'create'; name: string; key: string } |
  { action: 'merge'; target: string }) & RoleScope | { action: 'skip' }>
export type Selection = {
  includeMessages?: boolean
  roles?: RolePlan
  objects: string[]; records: string[]; choices: Choices; decisions: Decisions; replacements: Record<string, string>
}

// A version-zero match points at a package row. Reusing that row is valid
// only while it is still created. A live target with the same ID wins.
export function canReuse(hits: Review['matches'][string], decisions: Decisions, target: string) {
  return !decisions[target] || decisions[target] === 'create' || hits.some(hit => hit.id === target && hit.version > 0)
}

export function changeDecision(current: Decisions, matches: Review['matches'], source: string, target: string) {
  const next = { ...current }
  if (target) next[source] = target
  else delete next[source]
  for (const [id, choice] of Object.entries(next)) {
    if (choice === source && !canReuse(matches[id] ?? [], next, choice)) delete next[id]
  }
  return next
}

export function envelope(source: string, selection: Selection, digest?: string) {
  const options = JSON.stringify({ ...selection, digest })
  const prefix = '{"package":'
  const suffix = ',' + options.slice(1)
  if (new TextEncoder().encode(prefix + suffix).length > 1024 * 1024) throw new TransferLimit()
  return prefix + source + suffix
}

// Check the exported envelope in bounded pieces before splicing the file into
// the request Blob. An extra JSON property must never become a command option.
export async function systemPackage(file: File, header: string) {
  if (!/^\s*\{\s*"format"\s*:\s*"mpcrm\.system"/.test(header)) return false
  if (file.size > 300 * 1024 * 1024) throw new SystemLimit()
  const prefix = /^\s*\{\s*"format"\s*:\s*"mpcrm\.system"\s*,\s*"version"\s*:\s*1\s*,\s*"archive"\s*:\s*"/.exec(header)
  const suffix = /"\s*\}\s*$/.exec(await file.slice(-512).text())
  if (!prefix || !suffix) throw new InvalidSystem()
  const start = prefix[0].length
  const end = file.size - suffix[0].length
  if (end <= start) throw new InvalidSystem()
  const size = 1024 * 1024
  for (let at = start; at < end; at += size) {
    if (/[^A-Za-z0-9+/=]/.test(await file.slice(at, Math.min(end, at + size)).text())) throw new InvalidSystem()
  }
  return true
}
