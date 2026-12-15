import { useLingui } from '@lingui/react'
import { useQueries } from '@tanstack/react-query'
import { schemaQuery, useSubject } from './runtime'
import { fieldVisible, label, objectKey, relationColumns, type RelationTable, type Schema } from './schema'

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

export function useRelationColumns(schema: Schema | undefined, settings: RelationTable | undefined, expanded: boolean, include?: string) {
  const subject = useSubject()
  const { i18n } = useLingui()
  const active = expanded && settings ? {
    ...settings, columns: settings.expandedColumns ?? settings.columns, widths: settings.expandedWidths ?? settings.widths,
  } : settings
  const options = relatedTargets(schema)
  const paths = new Set(active?.columns?.flatMap(path => {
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
