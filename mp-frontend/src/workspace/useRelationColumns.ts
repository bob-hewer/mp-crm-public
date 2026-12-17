import { useLingui } from '@lingui/react'
import { useQueries, useQuery } from '@tanstack/react-query'
import type { ColumnLayout } from '../ui/records/table-window'
import { schemaQuery, useSubject } from './runtime'
import { fieldVisible, label, objectKey, relationColumns, type RelationTable, type Schema } from './schema'

export type RelationPreference = `relatedTable.${string}`

export function useRelationPreference(scope: string | undefined, field: string, target: string, expanded: boolean,
  imported?: string): RelationPreference | undefined {
  // Keep the imported expanded key. New placements follow the layout scope
  // and field across reordering, independently of the current source record.
  const identity = imported ?? (scope && target ? [scope, field, target].join('.') : undefined)
  const suffix = expanded ? '' : '.embedded'
  const hash = !!identity && ('relatedTable.' + identity + '.embedded').length > 160
  // One preference key may be at most 160 ASCII characters, even when the
  // individual schema names are all valid.
  const digest = useQuery({
    queryKey: ['relation-preference', identity],
    enabled: hash,
    staleTime: Infinity,
    queryFn: async () => {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
      return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
    },
  })
  const id = hash ? digest.data : identity
  return id ? `relatedTable.${id}${suffix}` : undefined
}

export function setRelationColumns(settings: RelationTable = {}, expanded: boolean,
  selection: { available: string[]; columns: string[] }, fields: string[], styles?: ColumnLayout,
  measures?: RelationTable['totals']): RelationTable {
  // An inaccessible column is not an explicit removal. Keep its slot,
  // width and total even if a linked schema is temporarily unavailable.
  const visible = new Set(selection.available)
  const previous = expanded ? settings.expandedColumns ?? settings.columns : settings.columns
  const sizes = expanded ? settings.expandedWidths ?? settings.widths : settings.widths
  const retained = [...fields]
  previous?.forEach((key, index) => { if (!visible.has(key)) retained.splice(index, 0, key) })
  const widths = { ...sizes }
  if (styles) for (const key of fields) {
    const width = styles[key]?.width
    if (width === undefined) delete widths[key]
    else widths[key] = width
  }
  const totals = { ...settings.totals }
  if (measures) {
    for (const key of visible) delete totals[key]
    Object.assign(totals, measures)
  }
  const next = { ...settings, totals: Object.keys(totals).length ? totals : undefined }
  if (expanded) {
    next.expandedColumns = retained
    if (styles) next.expandedWidths = widths
  } else {
    // Older layouts inherit compact defaults. Keep the existing expanded
    // presentation when the user changes only the embedded one.
    if (fields.length !== selection.columns.length || fields.some((key, i) => selection.columns[i] !== key)) {
      next.expandedColumns ??= settings.columns ?? selection.columns
    }
    if (styles && fields.some(key => widths[key] !== sizes?.[key])) next.expandedWidths ??= sizes ?? {}
    next.columns = retained
    next.widths = Object.keys(widths).length ? widths : undefined
  }
  return next
}

// Resolve only single, unambiguous hops used in this view. A title-only
// relation cannot authorize a query for attributes of its target.
function relatedTargets(schema?: Schema) {
  const links = new Map<string, string>()
  if (!schema || schema.maxHops < 1) return links
  for (const [name, field] of Object.entries(schema.fields)) {
    if (field.relation !== 'one' || field.multiple || !fieldVisible(field, 'list') ||
      !field.attributes.some(attribute => attribute.role === 'id') || field.targets?.length !== 1) continue
    const target = objectKey.safeParse(field.targets[0])
    if (target.success) links.set(name, target.data)
  }
  return links
}

export function useRelationColumns(schema: Schema | undefined, settings: RelationTable | undefined, expanded: boolean,
  include?: string, initial: readonly string[] = []) {
  const subject = useSubject()
  const { i18n } = useLingui()
  const active = expanded && settings ? {
    ...settings, columns: settings.expandedColumns ?? settings.columns, widths: settings.expandedWidths ?? settings.widths,
  } : settings
  const options = relatedTargets(schema)
  // Keep the original sources discoverable while the same menu is open,
  // even when its last visible column from that source has been hidden.
  const paths = new Set([...(active?.columns ?? []), ...initial].flatMap(path => {
    const [name, leaf, extra] = path.split('.')
    return leaf && extra === undefined ? [name] : []
  }))
  // The dialog can discover another path on demand without eagerly reading
  // every destination schema just to open a card.
  const links = [...options].filter(([name]) => paths.has(name) || name === include)
  const targets = [...new Set(links.map(([, target]) => target))].filter(object => object !== schema?.object)
  const queries = useQueries({ queries: targets.map(object => schemaQuery(subject, object, i18n.locale)) })
  if (!schema) return
  const sources = new Map([[schema.object, schema]])
  const failed = queries.filter(query => query.isError || query.data && query.data.revision !== schema.revision)
  for (const query of queries) {
    if (!query.isError && query.data?.revision === schema.revision) sources.set(query.data.object, query.data)
  }

  const fields = { ...schema.fields }
  for (const [name, target] of links) {
    const source = sources.get(target)
    if (!source) continue
    for (const key of relationColumns(source).available) {
      const field = source.fields[key]
      if (field.relation || !field.attributes.length) continue
      // The record endpoint returns prefixed attribute keys in relatedValues.
      // Local sort, filter, total and write permissions do not extend to them.
      fields[name + '.' + key] = {
        ...field, create: false, update: false,
        settings: { ...field.settings, label: label(name, schema.fields[name]) + ' · ' + label(key, field) },
        attributes: field.attributes.map(({ key, role, kind }) => ({ key: name + '.' + key, role, kind, sortable: false })),
      }
    }
  }
  const selection = relationColumns({ ...schema, fields }, active)
  return {
    ...selection, fields, links: [...options.keys()], relatedFields: selection.columns.filter(key => key.includes('.')),
    loading: queries.some(query => query.isPending), failed: failed.length > 0,
    retry() { for (const query of failed) void query.refetch() },
  }
}
