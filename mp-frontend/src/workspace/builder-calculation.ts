import { relation, setting, typeOf, type DraftField, type FieldSummary, type Manager, type ObjectSummary } from './builder-model'

type Context = {
  type: string
  field: FieldSummary
  object: string
  objects: ObjectSummary[]
  fieldTypes: Manager['fieldTypes']
  drafts?: DraftField[]
  local: string[]
}

const primitives = new Set(['integer', 'decimal', 'date', 'datetime', 'uuid', 'boolean', 'text'])
const collections = new Set(['multi_enum', 'multi_email', 'multi_phone', 'multi_url', 'string_array', 'multi_contact'])
const counts = ['count', 'count_distinct']

export function aggregateChoices(kind: string | undefined) {
  if (!kind || kind === 'integer' || kind === 'decimal') return ['sum', 'avg', 'min', 'max', ...counts]
  if (kind === 'date' || kind === 'datetime') return ['min', 'max', ...counts]
  return counts
}

// Follow just the selected branch. Expansion is capped at two fixed links
// and one collection across the whole path, as in metadata.resolveFieldPath.
export function calculationPaths(context: Context, path: string) {
  const { type, field, object, local, drafts = [] } = context
  const types = new Map(context.fieldTypes.map(item => [item.key, item.composition]))
  const objects = new Map(context.objects.map(item => [item.key, item]))
  const targets = new Map<string, { target: string; projected: boolean }>()
  const kinds = new Map<string, string | undefined>()
  function visit(name: string, prefix: string, depth: number, projected: boolean) {
    const fields = objects.get(name)?.fields ?? []
    function add(key: string, kind: string | undefined, collection: boolean) {
      if (projected && collection) return
      if (type === 'rollup' && !projected && !collection) return
      if (type === 'lookup' && (!depth || projected || collection)) return
      if (!kind || primitives.has(kind)) kinds.set(prefix + key, kind)
    }
    function link(key: string, target: string, many: boolean) {
      if (!target || depth >= 2 || many && (projected || type === 'lookup')) return
      if (many) add(key, 'uuid', true)
      targets.set(prefix + key, { target, projected: projected || many })
    }
    for (const f of fields) {
      if (!f.open || setting(f, 'archived')?.value || setting(f, 'deleted')?.value || name === object && f.key === field.key) continue
      const key = typeOf(f)
      const composition = types.get(key)
      const binding = relation.safeParse(f.properties?.find(p => p.path === '/relation')?.value).data
      if (binding) {
        const cardinality = composition?.relation ?? (key === 'relation' ? 'one' : key === 'relation_many' ? 'many' : '')
        if ((cardinality === 'one' || cardinality === 'many') && binding.targets.length === 1) {
          link(f.key, binding.targets[0], cardinality === 'many')
        }
        continue
      }
      const collection = composition?.collection ?? collections.has(key)
      const attributes = f.attributes ?? []
      if (collection && (composition?.attributes.length ?? attributes.length) !== 1) continue
      for (const attr of attributes) {
        if (!attr.open || attr.storage && attr.storage !== 'column' && attr.kind !== 'result') continue
        add(attr.key, attr.kind === 'result' ? f.program?.result : attr.kind, collection)
      }
    }
    if (name !== object) return
    const known = new Set(fields.map(f => f.key))
    for (const draft of drafts) {
      if (!draft.key || draft.key === field.key || known.has(draft.key)) continue
      known.add(draft.key)
      const key = draft.type
      const composition = types.get(key)
      if (key === 'relation' || key === 'relation_many') link(draft.key, draft.target, key === 'relation_many')
      else if (!key.startsWith('parent')) {
        const collection = composition?.collection ?? collections.has(key)
        if (!composition) {
          if (key !== 'multi_contact') add(draft.key, collection ? 'text' : undefined, collection)
        } else if (!collection || composition.attributes.length === 1) {
          for (const attr of composition.attributes) {
            if (attr.storage === 'column') add(draft.key + attr.suffix, attr.kind, collection)
          }
        }
      }
    }
    for (const key of local) {
      if (key && key !== field.key && !known.has(key)) add(key, undefined, false)
    }
  }

  visit(object, '', 0, false)
  let prefix = ''
  for (const key of path ? path.split('.') : []) {
    const next = prefix + key
    const target = targets.get(next)
    if (!target) break
    prefix = next + '.'
    visit(target.target, prefix, next.split('.').length, target.projected)
  }
  const paths = [...kinds.keys()].filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('.'))
  return { kinds, paths, prefix, through: [...targets.keys()] }
}
