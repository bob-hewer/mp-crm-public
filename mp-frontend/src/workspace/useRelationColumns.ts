import { useLingui } from '@lingui/react'
import { useQueries, useQuery } from '@tanstack/react-query'
import type { ColumnLayout } from '../ui/records/table-window'
import { schemaQuery, useSubject } from './runtime'
import { fieldVisible, label, objectKey, relationColumns, type RelationTable, type Schema } from './schema'
import { projectionKeys } from './display-path'
import { taskFieldSchema } from './task-fields'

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
  selection: { available: string[]; columns: string[]; fields?: Schema['fields'] }, fields: string[], styles?: ColumnLayout,
  measures?: RelationTable['totals']): RelationTable {
  // An inaccessible column is not an explicit removal. Keep its slot,
  // width and total even if a linked schema is temporarily unavailable.
  const visible = new Set(selection.available)
  // A legacy component name is an alias of the visible schedule. Keeping
  // it as an unavailable column would restore a schedule just removed.
  const offered = selection.fields ? new Set([...visible, ...projectionKeys(selection.available, { fields: selection.fields })]) : visible
  const previous = expanded ? settings.expandedColumns ?? settings.columns : settings.columns
  const sizes = expanded ? settings.expandedWidths ?? settings.widths : settings.widths
  const retained = [...fields]
  previous?.forEach((key, index) => { if (!offered.has(key)) retained.splice(index, 0, key) })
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
export function relatedTargets(schema?: Schema) {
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

type Resolved<S> = { schema: S; titles: Record<string, string>; loading: boolean; failed: boolean; retry: () => void }

// Only selected paths and the source opened in the picker need a schema.
// Group by destination so two links to the same object share a single read.
export function useRelatedFields(schema: Schema, paths: readonly string[], include?: string): Resolved<Schema>
export function useRelatedFields(schema: Schema | undefined, paths: readonly string[], include?: string): Resolved<Schema | undefined>
export function useRelatedFields(schema: Schema | undefined, paths: readonly string[], include?: string) {
  const subject = useSubject()
  const { i18n } = useLingui()
  const selected = new Set(paths.filter(key => key.includes('.')))
  const roots = new Set([...selected].map(key => key.split('.')[0]))
  const links = [...relatedTargets(schema)].filter(([name]) => roots.has(name) || name === include)
  const targets = [...new Set(links.map(([, target]) => target))].filter(object => object !== schema?.object)
  return useQueries({
    queries: targets.map(object => ({ ...schemaQuery(subject, object, i18n.locale), refetchOnMount: false })),
    combine(queries) {
      const failed = queries.filter(query => query.isError || query.data && query.data.revision !== schema?.revision)
      const titles: Record<string, string> = {}
      const status = {
        titles,
        loading: queries.some(query => query.isPending), failed: failed.length > 0,
        retry() { for (const query of failed) void query.refetch() },
      }
      if (!schema || !links.length) return { schema, ...status }
      // The target may be a task in a different list or board, including
      // when the root record is itself a task. Its scope is unknown here.
      const sources = new Map([[schema.object, taskFieldSchema(schema, {})]])
      for (const query of queries) {
        if (!query.isError && query.data?.revision === schema.revision) sources.set(query.data.object, taskFieldSchema(query.data, {}))
      }
      const fields = { ...schema.fields }
      for (const [name, target] of links) {
        const source = sources.get(target)
        if (!source) continue
        if (source.titleField && Object.hasOwn(source.fields, source.titleField)) titles[name] = source.titleField
        for (const key of relationColumns(source).available) {
          const path = name + '.' + key
          const field = source.fields[key]
          if (key.includes('.') || field.relation || !field.attributes.length && !field.schedule) continue
          const schedule = field.schedule && Object.fromEntries(Object.entries(field.schedule)
            .map(([role, part]) => [role, name + '.' + part]))
          if (name !== include && !selected.has(path) && !Object.values(schedule ?? {}).some(part => selected.has(part))) continue
          // The server returns prefixed attributes in relatedValues. Never
          // propagate local sort, filter or write capabilities to these paths.
          fields[path] = {
            ...field, schedule, create: false, update: false,
            settings: { ...field.settings, label: label(name, schema.fields[name]) + '.' + label(key, field) },
            attributes: field.attributes.map(({ key, role, kind }) => ({ key: name + '.' + key, role, kind, sortable: false })),
          }
        }
      }
      return { schema: { ...schema, fields }, ...status }
    },
  })
}

export function useRelationColumns(schema: Schema | undefined, settings: RelationTable | undefined, expanded: boolean) {
  const active = expanded && settings ? {
    ...settings, columns: settings.expandedColumns ?? settings.columns, widths: settings.expandedWidths ?? settings.widths,
  } : settings
  const { schema: source, ...status } = useRelatedFields(schema, active?.columns ?? [])
  if (!source) return
  const selection = relationColumns(source, active)
  return {
    ...selection, ...status, fields: source.fields, relatedFields: projectionKeys(selection.columns, source).filter(key => key.includes('.')),
  }
}
