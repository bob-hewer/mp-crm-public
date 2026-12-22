import { useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { request } from '../records'
import { attributes, filterPresets, list, type Preset } from './filter-model'
import { viewDisplay } from './record-view-settings'
import { quiet, useSubject } from './runtime'
import type { Schema } from './schema'

export const view = z.object({
  id: z.guid(), name: z.string(), version: z.int(), editable: z.boolean(), scope: z.enum(['personal', 'shared']),
  columns: z.array(z.object({ field: z.string(), hidden: z.boolean().optional(), width: z.int().min(40).max(4096).optional(),
    pinned: z.enum(['left', 'right']).optional() })).optional(),
  sort: z.array(z.object({ field: z.string(), desc: z.boolean().optional() })).optional(),
  filter: z.record(z.string(), z.json()).optional(),
  taskBoard: z.string().optional(),
  builtin: z.string().optional(),
  display: viewDisplay.optional(),
  smartFilter: z.boolean().optional(),
  replaceFilter: z.boolean().optional(),
})
// A stale display must not hide neighbouring tabs or broaden its own
// predicate. Keep the query intact and prevent a lossy replacement.
const readableView = view.or(view.omit({ display: true }).transform((item): Saved => ({ ...item, editable: false })))
export const views = z.object({
  unavailable: z.string().array().optional(),
  items: readableView.array(), canCreatePersonal: z.boolean(), canCreateShared: z.boolean(),
  preferences: z.object({ version: z.int(), favorites: z.guid().array(), defaultId: z.guid().optional() }),
})
export type Saved = z.infer<typeof view>
export type Views = z.infer<typeof views>

export function useSavedViews(object: string, enabled = true) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: ['crm', 'views', subject, object],
    queryFn: async ({ signal }) => views.parse(await request('records/' + object + '/views', { method: 'GET' }, signal)),
  })
}

export type ViewTarget = Pick<Saved, 'name' | 'scope' | 'sort' | 'columns' | 'display' | 'taskBoard' | 'builtin' | 'filter'> &
  ({ id: string; version: number } | { id?: undefined; version?: undefined })

// A display edit and a filter edit replace the same version. Keep the full
// definition together and accept only the newest acknowledged value.
export function useViewWrite(object: string, csrfToken: string) {
  const client = useQueryClient()
  const subject = useSubject()
  const queryKey = ['crm', 'views', subject, object]
  async function write({ id, version, name, scope, columns, sort, display, taskBoard, builtin, filter }:
    Omit<ViewTarget, 'filter'> & { filter?: object }) {
    const result = view.parse(await request('records/' + object + '/views' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST', csrfToken, body: { name, scope, version, columns, sort, display, taskBoard, builtin, filter },
    }))
    client.setQueryData<Views>(queryKey, data => data && { ...data, items: !id && !data.items.some(item => item.id === result.id)
      ? [...data.items, result]
      : data.items.map(item => item.id === result.id && item.version <= result.version ? result : item) })
    return result
  }
  return { write, reload: () => client.invalidateQueries({ queryKey }) }
}

// Saved predicates have already passed the reader's query checks. A rollup
// also needs static dependencies. Its member link leaves one fixed singular
// hop, whose terminal attribute is checked by the server at publication.
function rollupPredicate(schema: Schema) {
  const fields = attributes(schema)
  function input(path: unknown, op?: string) {
    if (typeof path !== 'string' || !/^[a-z][A-Za-z0-9]{0,127}(?:\.[a-z][A-Za-z0-9]{0,127})?$/.test(path)) return false
    const [key, linked] = path.split('.')
    const attr = fields.get(key)
    if (!attr || attr.kind === 'objectType') return false
    if (linked) return !!attr.canFollow && op !== 'has'
    if (attr.ops.includes('has')) return !!attr.canFollow && (op === 'has' || op === 'isNull')
    return op === undefined || attr.ops.includes(op)
  }
  const literal = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
  function accepts(node: unknown): boolean {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false
    const { field, op, args, value } = node as Record<string, unknown>
    const size = Object.keys(node).length
    if (op === 'and' || op === 'or' || op === 'not') {
      return size === 2 && Array.isArray(args) && args.length > 0 && (op !== 'not' || args.length === 1) && args.every(accepts)
    }
    if (typeof op !== 'string' || !op || !input(field, op)) return false
    if (op === 'isNull') return size === 2
    if (size !== 3) return false
    if (value && typeof value === 'object' && 'field' in value) return Object.keys(value).length === 1 && input(value.field)
    return list(op) ? Array.isArray(value) && value.length > 0 && value.every(literal) : literal(value)
  }
  return accepts
}

export function smartPresets(schema: Schema, items: Saved[], deterministic: boolean): Preset[] {
  const saved = items.filter(item => item.smartFilter === true)
  if (!saved.length) return []
  const presets = filterPresets(schema, saved)
  if (!deterministic) return presets
  const accepts = rollupPredicate(schema)
  return presets.filter(item => accepts(item.filter))
}
