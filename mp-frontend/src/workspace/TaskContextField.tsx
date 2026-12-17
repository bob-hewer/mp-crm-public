import { useQueries, useQueryClient } from '@tanstack/react-query'
import { queryRecords } from '../records'
import { relationCandidate } from '../relations'
import { CrmField } from '../ui/CrmField'
import { RelationControl, type RelationRecord } from '../ui/RelationControl'
import { useReferenceOptions, useRelationSearch } from './RecordRelation'
import { useInputLabels } from './input-labels'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'

// Saved tasks resolve a single protected context. Quick entry selects its
// owner before committing the draft, with the same relation picker.
export function TaskContextField({ dark, csrfToken, value, targets, change, disabled, readOnly, required }: {
  dark: boolean; csrfToken: string; value: RelationRecord | null; targets: string[]
  change: (record: RelationRecord | null) => void; disabled?: boolean; readOnly?: boolean; required?: boolean
}) {
  const { i18n } = useLabels(dark)
  const { t: input } = useInputLabels()
  const subject = useSubject()
  const client = useQueryClient()
  const { onSearch, search } = useRelationSearch()
  const results = useQueries({ queries: !search || readOnly ? [] : targets.filter(key => !search.object || key === search.object)
    .map(object => ({
      ...quiet, queryKey: ['crm', 'task-context-candidates', subject, object, search.text],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const { titleField } = await client.ensureQueryData(schemaQuery(subject, object, i18n.locale))
        const data = await queryRecords(object, { fields: titleField ? [titleField] : [],
          search: search.text.trim() || undefined, limit: 100 }, csrfToken, signal)
        return data.items.map(row => relationCandidate({ ...row, object }, titleField ?? '', input('recordLabel')))
      },
    })) })
  const options = useReferenceOptions(targets, true, results.some(result => result.isError))
  return <CrmField dark={dark} label={i18n._('tasks.crmRecord')} fieldType="relation" widthUnits="full" copy={false} required={required}>
    {control => <RelationControl {...control} {...options} presentation="tag" readOnly={readOnly}
      records={results.flatMap(result => result.isError ? [] : result.data ?? [])} onSearch={onSearch}
      value={value} disabled={disabled} onValueChange={change} />}
  </CrmField>
}
