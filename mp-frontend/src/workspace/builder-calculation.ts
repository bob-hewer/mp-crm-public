import type { ExpressionItem } from '../ui/expression'
import { englishOptionName } from '../ui/catalog-model'
import { caption, pluralCaption, relation, setting, typeOf, type DraftField, type FieldSummary, type Manager, type ObjectSummary } from './builder-model'

type Context = {
  maxHops?: number
  expanded?: readonly string[]
  onExpand?: (key: string) => void
  emptyLabel?: string
  type: string
  field: FieldSummary
  object: string
  objects: ObjectSummary[]
  fieldTypes: Manager['fieldTypes']
  drafts?: DraftField[]
  local: string[]
}

const primitives = new Set(['integer', 'decimal', 'date', 'datetime', 'uuid', 'boolean', 'text'])
const compoundCollections = new Set(['multi_contact', 'checklist'])
const collections = new Set(['multi_enum', 'multi_email', 'multi_phone', 'multi_url', 'string_array', ...compoundCollections])
const counts = ['count', 'count_distinct']

export function aggregateChoices(kind: string | undefined) {
  if (!kind || kind === 'integer' || kind === 'decimal') return ['sum', 'avg', 'min', 'max', ...counts]
  if (kind === 'date' || kind === 'datetime') return ['min', 'max', ...counts]
  return counts
}

// Build the expression menu and calculation selectors from the same authorized
// attributes. A branch is selectable only if it leads to a valid terminal
// value within the hop limit and one collection allowed by resolveFieldPath.
export function calculationPaths(context: Context, path: string, partLabel?: (role: string) => string, indexLabel = '[0]') {
  const { type, field, object, local, drafts = [], maxHops = 2 } = context
  const selected = [path, ...(context.expanded ?? [])]
  const types = new Map(context.fieldTypes.map(item => [item.key, item.composition]))
  const objects = new Map(context.objects.map(item => [item.key, item]))
  const targets = new Map<string, { label: string; member?: { object: string; maxHops: number } }>()
  const labels = new Map<string, string>()
  const branches = new Map<string, string[]>()
  function label(name: string, role?: string) {
    return role && ['currency', 'kind', 'label'].includes(role) && partLabel ? name + ' · ' + partLabel(role) : name
  }
  const kinds = new Map<string, string | undefined>()
  const entries: ExpressionItem[] = []
  function visit(name: string, prefix: string, depth: number, projected: boolean, menu?: ExpressionItem[], qualifiedPrefix = '') {
    const fields = objects.get(name)?.fields ?? []
    function add(key: string, kind: string | undefined, collection: boolean, label = key, branch = prefix.slice(0, -1) || '$here') {
      if (projected && collection) return
      if (type === 'rollup' && !projected && !collection) return
      if (type === 'lookup' && (!depth || projected || collection)) return
      if (kind && !primitives.has(kind) || kinds.has(prefix + key)) return
      kinds.set(prefix + key, kind)
      if (type === 'lookup' || type === 'rollup') {
        labels.set(prefix + key, label === key ? englishOptionName(key) : label)
        const options = branches.get(branch) ?? []
        options.push(prefix + key)
        branches.set(branch, options)
      }
      menu?.push({ kind: 'field', key: prefix + key, label, palette: 'sky',
        ...qualifiedPrefix && { qualifiedLabel: qualifiedPrefix + '.' + label } })
    }
    function link(key: string, target: string, many: boolean, label: string) {
      if (!target || depth >= maxHops || many && (projected || type === 'lookup')) return
      // The unprojected path counts members, including those with no value.
      if (many) add(key, 'uuid', true, label, prefix + key)
      const parent = targets.get(prefix.slice(0, -1))
      const related = objects.get(target)
      const title = label !== key ? label : !related ? englishOptionName(key) : many ? pluralCaption(related) : caption(related)
      targets.set(prefix + key, {
        label: parent ? parent.label + '.' + title : title,
        member: many ? { object: target, maxHops: maxHops - depth - 1 } : parent?.member,
      })
      // Keep the default two-hop menu. Deeper branches expand only on demand
      // or to restore a saved path, including a selected collection index.
      const linkPath = prefix + key
      const open = depth < 2 || selected.some(value => value === linkPath || value.startsWith(linkPath + '.'))
      if (menu) {
        if (!open) {
          menu.push({ kind: 'group', key: linkPath + '.', label, items: [], emptyLabel: context.emptyLabel,
            onOpen: () => context.onExpand?.(linkPath) })
          return
        }
        const items: ExpressionItem[] = []
        const path = qualifiedPrefix ? qualifiedPrefix + '.' : ''
        visit(target, prefix + key + '.', depth + 1, projected || many, items, path + (related ? caption(related) : title))
        if (many && items.length) {
          const indexed: ExpressionItem[] = []
          const start = prefix + key + '.0.'
          visit(target, start, depth + 1, true, indexed, path + title + '.0')
          if (indexed.length) items.push({ kind: 'group', key: start, label: indexLabel, items: indexed })
        }
        if (items.length || depth >= 2) menu.push({ kind: 'group', key: linkPath + '.', label, items, emptyLabel: context.emptyLabel })
      } else if (type === 'rollup' || type === 'lookup') {
        if (open) {
          visit(target, linkPath + '.', depth + 1, projected || many)
        } else if (!branches.has(linkPath)) {
          branches.set(linkPath, [])
        }
      }
    }
    for (const f of fields) {
      if (setting(f, 'archived')?.value || setting(f, 'deleted')?.value || setting(f, 'workflowService')?.value ||
          name === object && f.key === field.key) continue
      if (!f.open) {
        if (f.calculationKind) add(f.key, f.calculationKind, false, caption(f))
        continue
      }
      const key = typeOf(f)
      const composition = types.get(key)
      const raw = f.properties?.find(p => p.path === '/relation')?.value
      const binding = raw && relation.safeParse(raw).data
      if (binding) {
        const cardinality = composition?.relation ?? (key === 'relation' ? 'one' : key === 'relation_many' ? 'many' : '')
        if ((cardinality === 'one' || cardinality === 'many') && binding.targets.length === 1) {
          link(f.key, binding.targets[0], cardinality === 'many', caption(f))
        }
        continue
      }
      const collection = composition?.collection ?? collections.has(key)
      // Attribute.open governs editing the storage descriptor. Most shipped
      // fields hide it. The published type declares the usable value roles
      // for an open field, just as it does for a field in a new draft.
      const attributes = composition?.attributes.map(attr => ({ ...attr, key: f.key + attr.suffix }))
        ?? f.attributes?.filter(attr => attr.open) ?? []
      if (collection && attributes.length !== 1) continue
      for (const attr of attributes) {
        if (attr.storage && attr.storage !== 'column' && attr.kind !== 'result') continue
        if (attr.kind === 'result' && !f.program?.result) continue
        add(attr.key, attr.kind === 'result' ? f.program?.result : attr.kind, collection, label(caption(f), attr.role))
      }
    }
    if (name !== object) return
    const known = new Set(fields.map(f => f.key))
    for (const draft of drafts) {
      if (!draft.key || draft.key === field.key || known.has(draft.key)) continue
      known.add(draft.key)
      const key = draft.type
      const composition = types.get(key)
      const title = draft.label || draft.key
      if (key === 'relation' || key === 'relation_many') link(draft.key, draft.target, key === 'relation_many', title)
      else if (!key.startsWith('parent')) {
        const collection = composition?.collection ?? collections.has(key)
        if (!composition) {
          if (!compoundCollections.has(key)) add(draft.key, collection ? 'text' : undefined, collection, title)
        } else if (!collection || composition.attributes.length === 1) {
          for (const attr of composition.attributes) {
            if (attr.storage === 'column') add(draft.key + attr.suffix, attr.kind, collection, label(title, attr.role))
          }
        }
      }
    }
    for (const key of local) {
      if (key && key !== field.key && !known.has(key)) add(key, undefined, false)
    }
  }

  visit(object, '', 0, false, type === 'expression' ? entries : undefined)
  function branchFor(key: string) {
    if (targets.has(key)) return key
    const dot = key.lastIndexOf('.')
    return dot < 0 ? '$here' : key.slice(0, dot)
  }
  const branch = path ? branchFor(path) : undefined
  const prefix = branch && branch !== '$here' ? branch + '.' : ''
  const paths = [...kinds.keys()].filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('.'))
  // The member remains the object at the plural hop even when a projection
  // continues through a single-record link.
  const memberFor = (key: string) => targets.get(branchFor(key))?.member
  return { kinds, paths, through: [...targets.keys()], fields: entries, member: memberFor(path), memberFor, branches, branch, targets, labels }
}
