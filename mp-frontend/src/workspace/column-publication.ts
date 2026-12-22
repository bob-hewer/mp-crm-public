import { useMutation, useQuery, type QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { manager, objectValue, receipt, review, setting, sourceFor, withSetting, type Definition, type Publication } from './builder-model'
import { canConfigureColumns, columnRules, type ColumnRules } from './ColumnRules'
import { quiet, useSubject, type Screen } from './runtime'

export type ColumnPublication = { body: Publication; candidate: string }

function readColumns(definition: Definition) {
  return z.array(z.record(z.string(), z.json())).parse(definition.settings?.kanbanColumns ?? [])
}

// The grouping value belongs to a field on one object. A shared catalog
// label can change for several fields, while their conditions remain separate.
function withRules(definition: Definition, field: string, key: string, rules: ColumnRules): Definition {
  const columns = readColumns(definition)
  const index = columns.findIndex(item => item.field === field && item.key === key)
  let column = columns[index] ?? { field, key }
  for (const side of ['entry', 'exit', 'required', 'exitRequired', 'entryAutomations', 'exitAutomations', 'disabledTargets'] as const) {
    if (!Object.hasOwn(rules, side)) continue
    column = withSetting(column, side, rules[side])
  }
  if (Object.keys(column).length > 2) columns[index < 0 ? columns.length : index] = column
  else if (index >= 0) columns.splice(index, 1)
  return { ...definition, settings: withSetting(definition.settings ?? {}, 'kanbanColumns', columns.length ? columns : undefined) }
}

export function invalidateColumnQueries(client: QueryClient, subject?: string) {
  // Avoid fetching the old revision while refreshing model consumers.
  return Promise.all([
    client.invalidateQueries({ queryKey: ['crm', 'builder'], refetchType: 'none' }),
    client.invalidateQueries({ queryKey: ['crm', 'schema', subject] }),
    client.invalidateQueries({ queryKey: ['crm', 'catalog', subject] }),
  ])
}

export async function previewColumn(csrfToken: string, object: string, body: Publication) {
  const result = review.parse(await request('admin/metadata/preview', { method: 'POST', csrfToken, body }))
  if (result.revision !== body.revision || !result.objects.some(item => item.key === object)) throw new RecordRequestError(409)
  return { body, candidate: result.candidate }
}

export async function publishColumn(csrfToken: string, revision: string, { body, candidate }: ColumnPublication) {
  if (body.revision !== revision) throw new RecordRequestError(409)
  const result = receipt.parse(await request('admin/metadata', { method: 'POST', csrfToken, body }))
  if (result.revision !== candidate) throw new RecordRequestError(409)
  return result
}

export function useColumnPublication({ schema, csrfToken, field, catalogId, enabled = true }: Pick<Screen, 'schema' | 'csrfToken'> & {
  field: string; catalogId?: string; enabled?: boolean
}) {
  const subject = useSubject()
  const { revision, object } = schema
  const source = useQuery({
    ...quiet, enabled: enabled && canConfigureColumns(schema), staleTime: Infinity,
    queryKey: ['crm', 'builder', 'column-rules', subject, object, field, catalogId, revision],
    queryFn: async ({ signal }) => {
      const current = manager.parse(await request('admin/metadata', { method: 'GET' }, signal))
      if (current.revision !== revision) throw new RecordRequestError(409)
      const item = current.objects.find(item => item.key === object)
      if (!item?.open || !setting(item, 'kanbanColumns')?.editable) return null
      // A factory object accepts only the installation's override document.
      const definition = item.instance === false ? item.overrideSource : await sourceFor(object, csrfToken, signal)
      if (!definition) return null
      if (item.instance !== false && objectValue(definition.fields?.[field]?.settings?.optionSource).catalogId !== catalogId) {
        throw new RecordRequestError(409)
      }
      return { definition, columns: readColumns(definition) }
    },
  })
  const preview = useMutation({
    ...quiet,
    mutationFn: async ({ key, rules, catalogOptions }: { key: string; rules: ColumnRules; catalogOptions?: Publication['catalogOptions'] }) => {
      if (!source.data) throw new RecordRequestError(409)
      const body: Publication = { revision, objects: {
        [object]: withRules(source.data.definition, field, key, rules),
      }, catalogOptions }
      return previewColumn(csrfToken, object, body)
    },
  })
  function configured(key: string) {
    return columnRules.parse(source.data?.columns.find(item => item.field === field && item.key === key) ?? {})
  }
  return { source, preview, configured }
}
