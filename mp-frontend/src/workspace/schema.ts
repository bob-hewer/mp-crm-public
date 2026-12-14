import { z } from 'zod'
import type { RecordValues } from '../records'

export const objectKey = z.string().regex(/^[A-Z][A-Za-z0-9]{0,127}$/)
export const catalog = z.object({
  revision: z.string(),
  items: z.array(z.object({
    object: objectKey, label: z.string().optional(), navigation: z.boolean(), actions: z.string().array(),
  })),
})
export type CatalogItem = z.infer<typeof catalog>['items'][number]

const field = z.object({
  type: z.string(), component: z.string().optional(), create: z.boolean(), update: z.boolean(), multiple: z.boolean(),
  settings: z.record(z.string(), z.json()).optional(), targets: z.string().array().optional(), relation: z.string().optional(),
  attributes: z.array(z.object({
    key: z.string(), kind: z.string(), role: z.string(), sortable: z.boolean(),
    operators: z.string().array().optional(), filterTargets: z.string().array().optional(),
  })),
})
export type FieldInfo = z.infer<typeof field>
export const recordSchema = z.object({
  object: objectKey, revision: z.string(), maxHops: z.int(), titleField: z.string().optional(),
  fields: z.record(z.string(), field),
})
export type Schema = z.infer<typeof recordSchema>

export function label(name: string, field: FieldInfo) {
  return typeof field.settings?.label === 'string' && field.settings.label || name
}

export function options(field: FieldInfo): { key: string; label: string; active: boolean; color?: string }[] {
  const values = field.settings?.options
  if (!Array.isArray(values)) return []
  return values.flatMap<ReturnType<typeof options>[number]>(item => {
    if (typeof item === 'string') return [{ key: item, label: item, active: true }]
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.key !== 'string') return []
    return [{ key: item.key, label: typeof item.label === 'string' ? item.label : item.key, active: item.active !== false,
      color: typeof item.color === 'string' ? item.color : undefined }]
  })
}

function text(value: RecordValues[string]): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(', ')
  if (typeof value !== 'object') return String(value)
  if (value.text != null) return text(value.text)
  if (Array.isArray(value.content)) return value.content.map(text).join(' ')
  if (value.doc) return text(value.doc)
  return text(value.name ?? value.value ?? value.label ?? '')
}

export function display(field: FieldInfo, values: RecordValues, name?: string): string {
  const names = options(field)
  const show = (value: RecordValues[string]): string => {
    if (Array.isArray(value)) return value.map(show).filter(Boolean).join(', ')
    return names.find(option => option.key === value)?.label ?? text(value)
  }
  if (name && field.multiple && Array.isArray(values[name])) return show(values[name])
  const attrs = field.relation ? field.attributes.filter(a => a.role === 'name') : field.attributes
  return attrs.map(a => show(values[a.key])).filter(Boolean).join(' ')
}

export const group = z.strictObject({
  title: z.string(), style: z.enum(['linear', 'tile']), labelWidth: z.int().min(64).max(320),
  width: z.enum(['half', 'full']), widget: z.enum(['fields', 'comments', 'history', 'tasks', 'files']),
  rows: z.string().array().array(),
})
const document = z.array(z.strictObject({ title: z.string(), groups: group.array().min(1) })).min(1)
export type Layout = z.infer<typeof document>
export function layoutFields(layout: Layout) {
  return layout.flatMap(tab => tab.groups.flatMap(section => section.rows.flat()))
}
export function parseLayout(content: unknown, fields: string[], schema: Schema) {
  const { data } = document.safeParse(content)
  if (!data) return
  if (data.some(tab => tab.groups.some(item => item.widget !== 'fields' && item.rows.length))) return
  const actual = layoutFields(data)
  const declared = new Set(fields)
  if (new Set(actual).size !== actual.length || declared.size !== actual.length ||
    actual.some(key => !declared.has(key) || !Object.hasOwn(schema.fields, key))) return
  return data
}
export function describeLayout(schema: Schema): Layout {
  const fields = Object.keys(schema.fields).sort((a, b) => Number(b === schema.titleField) - Number(a === schema.titleField))
  const style = { title: '', style: 'linear', labelWidth: 160, width: 'full' } as const
  return [{ title: '', groups: [{ ...style, widget: 'fields', rows: fields.map(name => [name]) }] },
    ...(['comments', 'history', 'tasks', 'files'] as const).map(widget => ({ title: '', groups: [{ ...style, widget, rows: [] }] }))]

}

export function stageWindow(stages: string[], current: string, width: number) {
  const count = Math.max(1, Math.floor((width - 88) / 132))
  const start = Math.max(0, Math.min(stages.indexOf(current) - Math.floor((count - 1) / 2), stages.length - count))
  return stages.slice(start, start + count)
}
