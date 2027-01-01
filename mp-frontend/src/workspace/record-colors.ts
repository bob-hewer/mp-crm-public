import { z } from 'zod'
import type { RecordRow } from '../records'
import { compileFilter, type Attribute, type Match } from './local-filter'
import { buttonPalettes, color, shades } from '../ui/order-theme'
import { paint } from './pipeline'
import { fieldVisible, options, type Schema } from './schema'

export const colorTone = z.strictObject({ palette: z.enum(buttonPalettes), shade: z.enum(shades) })
export const colorSettings = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({ mode: z.literal('field'), field: z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/) }),
  z.strictObject({ mode: z.literal('rules'), rules: z.array(z.strictObject({ view: z.guid(), tone: colorTone })).min(1).max(16) }),
])
export type ColorSettings = z.infer<typeof colorSettings>
export type ColorView = { id: string; scope: 'personal' | 'shared'; name: string; filter?: object }
export type ColorPlan = { fields: string[]; invalid: boolean; color: (row: RecordRow) => string | undefined }
const empty: ColorPlan = { fields: [], invalid: false, color: () => undefined }
const invalid: ColorPlan = { ...empty, invalid: true }

export function enumColors(schema: Schema) {
  return Object.keys(schema.fields).filter(key => {
    const item = schema.fields[key]
    return fieldVisible(item, 'list') && item.type === 'enum' && item.attributes.some(attr => attr.key === key) &&
      options(item).some(choice => paint(choice.color))
  })
}

// Only evaluate readable scalar values from this exact row projection.
// In particular, a missing dependency cannot make a negative rule match.
export function colorPlan(schema: Schema, views: ColorView[], settings?: ColorSettings): ColorPlan {
  if (!settings || settings.mode === 'none') return empty
  if (settings.mode === 'field') {
    const key = settings.field
    if (!enumColors(schema).includes(key)) return invalid
    const colors = new Map(options(schema.fields[key]).map(item => [item.key, paint(item.color)?.backgroundColor]))
    return { fields: [key], invalid: false, color: row => {
      const value = row.values[key]
      return row.ruleStates?.[key]?.visible !== false && typeof value === 'string' ? colors.get(value) : undefined
    } }
  }
  const attrs = new Map<string, Attribute>()
  for (const [name, field] of Object.entries(schema.fields)) {
    if (!fieldVisible(field, 'list') || field.multiple || field.relation) continue
    for (const { key, kind, operators } of field.attributes) attrs.set(key, { name, kind, operators })
  }
  const fields = new Set<string>()
  const rules: { match: Match; ink: string }[] = []
  for (const rule of settings.rules) {
    const match = compileFilter(views.find(view => view.id === rule.view)?.filter, attrs, fields)
    if (!match) return invalid
    rules.push({ match, ink: color(rule.tone) })
  }
  if (fields.size > 1000) return invalid
  return { fields: [...fields], invalid: false, color: row => {
    for (const rule of rules) {
      const matches = rule.match(row)
      if (matches === undefined) return
      if (matches) return rule.ink
    }
  } }
}
