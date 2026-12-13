import { z } from 'zod'
import { recordAvatar, recordImages } from './record-images'
import type { RecordProjection, RecordValues } from './records'

// A candidate query returns readable records. Saved links carry their own,
// independent navigation decision after the edit.
export function relationCandidate(row: RecordProjection, titleKey: string, fallback: string, previewKeys: readonly string[] = []) {
  const title = row.values[titleKey]
  const label = typeof title === 'string' && title ? title : fallback
  // Copy only the display attributes explicitly requested by the host.
  const available = { ...row.values, ...row.relatedValues }
  const preview = Object.fromEntries(previewKeys.filter(key => Object.hasOwn(available, key)).map(key => [key, available[key]]))
  return { id: row.id, object: row.object, label, avatar: recordAvatar(label, row.avatar), canOpen: true,
    preview: previewKeys.length ? preview : undefined }
}

export type RelationPreview = { field: string; object?: string; values?: RecordValues }

export function previewRelatedValues(saved: RecordValues | undefined, changes: readonly RelationPreview[]) {
  // A qualified path such as parent:Company.office.city belongs to parent
  // even when a different object type was selected with the same UUID.
  const fields = new Set(changes.map(item => item.field))
  const visible = Object.entries(saved ?? {}).filter(([path]) => !fields.has(path.split(/[.:]/, 1)[0]))
  for (const { field, object, values } of changes) {
    const prefix = object ? field + ':' + object : field
    for (const [key, value] of Object.entries(values ?? {})) visible.push([prefix + '.' + key, value])
  }
  return Object.fromEntries(visible)
}

type SingleSchema = {
  relation: 'one' | 'parent'
  attributes: readonly { key: string; role: string }[]
  targets?: readonly string[]
  update: boolean
}

// The keys for reading and writing are the attribute roles published for this user.
export function relationBinding(key: string, field: SingleSchema) {
  const role = (name: string) => field.attributes.find(attribute => attribute.role === name)?.key
  const id = role('id')
  const type = role('type')
  const parent = field.relation === 'parent'
  const editable = field.update && !!field.targets?.length && !!id && (!parent || !!type)
  return { key, id, type, name: role('name'), parent, editable }
}

export type RelationBinding = ReturnType<typeof relationBinding>

const reference = recordImages.extend({
  id: z.guid().nullish(),
  name: z.string().nullish(),
  parentType: z.string().nullish(),
  canOpen: z.boolean().optional(),
})

function project(item: z.infer<typeof reference>, parent: boolean, fallback: string, row: RecordProjection, field: string) {
  const label = item.name || fallback
  if (item.canOpen !== true || !item.id || (parent && !item.parentType)) {
    // Only the source reference authorizes this thumbnail. Never try the
    // target record or the original file, even if the image request fails.
    const source = { object: row.object, id: row.id, field }
    const avatar = recordAvatar(label, item.avatar && { ...item.avatar, source })
    return { label, canOpen: false, avatar } as const
  }
  return {
    label, canOpen: true, id: item.id, object: parent ? item.parentType ?? undefined : undefined,
    avatar: recordAvatar(label, item.avatar), cover: item.cover,
  } as const
}

// Distinguish an omitted field (undefined), an empty link (null) and a label
// whose target identity is withheld. Only the logical key indexes the hint.
export function readRelation(row: RecordProjection, field: RelationBinding, fallback: string) {
  const get = (attribute?: string) => attribute ? row.values[attribute] : undefined
  const id = get(field.id)
  const name = get(field.name)
  const parentType = get(field.type)
  const access = row.relationAccess?.[field.key]
  if (!access && id == null && name == null && parentType == null) {
    return id === null || name === null || parentType === null ? null : undefined
  }
  return project(reference.parse({ ...access, id, name, parentType }), field.parent, fallback, row, field.key)
}

export function readRelationMembers(row: RecordProjection, key: string, kind: 'many' | 'parents', fallback: string) {
  const members = row.values[key]
  if (members === undefined) return undefined
  return z.array(reference).parse(members).map(member => project(member, kind === 'parents', fallback, row, key))
}
