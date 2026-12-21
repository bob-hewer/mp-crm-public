import {
  captionTarget, compileFields, existingFieldKeys, fieldCaption, fieldProblem, multipleRelation, newField,
  objectValue, relation, reservedFieldKey, setting, taskScopeProblem, typeOf, withFieldTranslation, withSetting, withTaskFieldScope,
  type Definition, type DraftField, type FieldSummary, type Manager, type ObjectSummary,
} from './builder-model'

export const relationKinds = {
  manyToOne: ['relation', 'relation_many'],
  oneToMany: ['relation_many', 'relation'],
  oneToOne: ['relation', 'relation'],
  manyToMany: ['relation_many', 'relation_many'],
  parent: ['parent'],
  parent_many: ['parent_many'],
} as const
export type RelationKind = keyof typeof relationKinds
export type ManualNames = { key?: boolean; label?: boolean }
export type Peer = {
  object: string
  source: Definition
  value: DraftField
  published?: FieldSummary
  manual: ManualNames
}
export type RelationEdit = { kind: RelationKind; manual: ManualNames; peer?: Peer }
export type RelationEdits = Map<string, RelationEdit>

export function related(field: FieldSummary, draft?: Definition) {
  const prop = field.properties?.find(p => p.path === '/relation')
  return relation.safeParse(draft?.relations?.[field.key] ?? prop?.value).data
}

export function pairedField(object: string, field: FieldSummary, target?: ObjectSummary) {
  const link = related(field)
  if (!link || !target || !link.targets.includes(target.key)) return
  return target.fields?.find(other => {
    const peer = related(other)
    return peer?.targets.includes(object) && (link.inverseOf ? other.key === link.inverseOf : peer.inverseOf === field.key)
  })
}

// A polymorphic parent shares one field between several target types.
// Expanding a historical blanket denial must keep the other targets denied.
export function creationFor(field: DraftField, target: string, allowed: boolean) {
  const disabled = field.settings.disabledCreateTargets
  const excluded = field.targets.filter(key => key === target ? !allowed :
    field.settings.allowCreate === false || Array.isArray(disabled) && disabled.includes(key))
  const partial = excluded.length > 0 && excluded.length < field.targets.length
  return withSetting({ ...field.settings, allowCreate: excluded.length < field.targets.length },
    'disabledCreateTargets', partial ? excluded : undefined)
}

export function kindFor(type: string, other?: string, unique = false): RelationKind {
  if (type === 'parent' || type === 'parent_many') return type
  if (type === 'relation_many') return other === 'relation' ? 'oneToMany' : 'manyToMany'
  return other === 'relation' || !other && unique ? 'oneToOne' : 'manyToOne'
}

function indexSettings(source: Definition, item?: ObjectSummary) {
  return objectValue(source.settings?.indexes ?? setting(item, 'indexes')?.value)
}

export function uniqueRelation(source: Definition, item: ObjectSummary | undefined, key: string) {
  const { fields } = indexSettings(source, item)
  return Array.isArray(fields) && fields.some(index => objectValue(index).field === key && objectValue(index).unique === true)
}

export function canCascade(object: string, field?: FieldSummary) {
  return !['User', 'Role', 'Group'].includes(object) && (!field ||
    !['createdBy', 'updatedBy'].includes(field.key) && !setting(field, 'systemManaged')?.value &&
    field.properties?.some(p => p.path === '/relation' && p.editable) === true)
}

function suffixes(type: string, types: Manager['fieldTypes']) {
  return types.find(item => item.key === type)?.composition?.attributes.map(attr => attr.suffix) ?? []
}

export function occupiedKeys(source: Definition, item: ObjectSummary | undefined, fields: DraftField[], types: Manager['fieldTypes']) {
  const keys = existingFieldKeys(source, item)
  keys.add('description')
  for (const field of item?.fields ?? []) {
    for (const attr of field.attributes ?? []) keys.add(attr.key)
  }
  for (const field of fields) {
    keys.add(field.key)
    for (const suffix of suffixes(field.type, types)) keys.add(field.key + suffix)
  }
  return keys
}

export function suggestedKey(object: string, type: string, occupied: Set<string>, types: Manager['fieldTypes']) {
  if (!object) return ''
  const [first, ...rest] = object.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ')
  const base = first.toLowerCase() + rest.join('') + (multipleRelation(type) ? 's' : '')
  if (reservedFieldKey(base)) return base // Prompt for a valid key instead of inventing a numbered variant.
  const ends = suffixes(type, types)
  // Match the old editor's 63-character suggestions. User-entered keys follow the current field contract.
  for (let n = 1; ; n++) {
    const number = n === 1 ? '' : String(n)
    const key = base.slice(0, 63 - number.length) + number
    if (!occupied.has(key) && !ends.some(end => occupied.has(key + end)) && !/(?:^parent|Parent)Types?$/.test(key)) return key
  }
}

export function relationProblem(value: DraftField, published: boolean, occupied: Set<string>, conditions: Map<string, string>,
  types: Manager['fieldTypes']) {
  if (published) return !value.label.trim() ? 'missingName' : taskScopeProblem(value.taskScope, value.settings)
  const issue = fieldProblem(value, [], occupied, conditions)
  if (issue) return issue
  const ends = suffixes(value.type, types)
  if (ends.some(end => (value.key + end).length > 128) || /(?:^parent|Parent)Types?$/.test(value.key)) return 'invalidField'
  if (ends.some(end => occupied.has(value.key + end))) return 'duplicate'
}

export function publishedSide(item: ObjectSummary, field: FieldSummary, source: Definition, locale: string): DraftField {
  const link = related(field, source)
  const type = typeOf(field)
  const scope = objectValue(source.settings?.taskFieldScopes)[field.key]
  const poly = type.startsWith('parent')
  return { ...newField(), key: field.key, type, label: fieldCaption(item, field, locale, source),
    settings: source.fields?.[field.key]?.settings ?? {}, taskScope: typeof scope === 'string' ? scope : undefined,
    target: poly ? '' : link?.targets[0] ?? '', targets: poly ? link?.targets ?? [] : [],
    cascade: link?.cascadeDelete === true, inverse: link?.inverseOf ?? '' }
}

// Preserve sparse factory overrides and unrelated settings. In particular a layout-only edit
// must not generate a metadata publication or materialize a read-only field.
export function updateSide(doc: Definition, item: ObjectSummary, field: FieldSummary, value: DraftField, locale: string) {
  const key = field.key
  const original = doc.fields?.[key]
  if (!original || !field.open) return doc
  const before = publishedSide(item, field, doc, locale)
  let next = doc
  let settings = value.settings
  if (value.label !== before.label) {
    if (captionTarget(item, locale, key, true) === 'translation') {
      next = { ...next, settings: withFieldTranslation(doc.settings ?? {}, locale, key, value.label.trim()) }
    } else settings = { ...settings, label: value.label.trim() }
  }
  if (JSON.stringify(settings) !== JSON.stringify(before.settings)) {
    next = { ...next, fields: { ...doc.fields, [key]: { ...original, settings } } }
  }
  if ((value.taskScope ?? 'all') !== (before.taskScope ?? 'all')) {
    next = { ...next, settings: withTaskFieldScope(next.settings ?? {}, key, value.taskScope) }
  }
  if (doc.relations?.[key] && (value.cascade !== before.cascade || value.targets.length !== before.targets.length ||
    value.targets.some((key, index) => key !== before.targets[index]))) {
    const link = { ...objectValue(doc.relations[key]), cascadeDelete: value.cascade }
    next = { ...next, relations: { ...doc.relations, [key]: value.targets.length ? { ...link, targets: value.targets } : link } }
  }
  return next
}

export function peerChanged(peer: Peer, item: ObjectSummary | undefined, locale: string) {
  return !peer.published || !!item && updateSide(peer.source, item, peer.published, peer.value, locale) !== peer.source
}

// Compile from the current source for each object once. Different new links can target the
// same object, and the two ends of a self relation must land in the same document.
export function relationDocuments(object: string, doc: Definition, edits: RelationEdits, data: Manager, locale: string) {
  const objects: Record<string, Definition> = { [object]: doc }
  const current = data.objects.find(item => item.key === object)
  for (const [key, { kind, peer }] of edits) {
    if (!peer) continue
    const target = data.objects.find(item => item.key === peer.object)
    const source = objects[peer.object] ?? peer.source
    if (!peer.published) {
      objects[peer.object] = compileFields(source, undefined, [peer.value])
    } else if (target && peer.object !== object && peerChanged(peer, target, locale)) {
      objects[peer.object] = updateSide(source, target, peer.published, peer.value, locale)
    }
    // A one-to-one relationship uses a unique foreign key on the new owner only.
    if (kind === 'oneToOne' && !peer.published && !current?.fields?.some(field => field.key === key)) {
      const owner = objects[object]
      const indexes = indexSettings(owner, current)
      // An explicit index list replaces Go's default contact duplicate suggestions.
      const fields = Array.isArray(indexes.fields) ? indexes.fields : current || owner.settings?.indexes ? [] :
        Object.keys(owner.fields ?? {}).sort().filter(key => {
          const field = owner.fields![key]
          return (field.type === 'email' || field.type === 'phone') && !field.settings?.archived && !field.settings?.deleted
        }).slice(0, 8).map(field => ({ field, dedup: true }))
      objects[object] = { ...owner, settings: { ...owner.settings, indexes: { ...indexes, fields: [...fields, { field: key, unique: true }] } } }
    }
  }
  return objects
}
