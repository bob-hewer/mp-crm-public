import { useQueries, useQueryClient } from '@tanstack/react-query'
import { queryRecords } from '../records'
import { relationCandidate } from '../relations'
import { CrmField } from '../ui/CrmField'
import { RelationCollection, RelationControl, type RelationRecord, type RelationValue } from '../ui/RelationControl'
import { RelationNavigation, useReferenceOptions, useRelationSearch } from './RecordRelation'
import { useInputLabels } from './input-labels'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'

type Props = {
  caption?: string
  onOpen?: (object: string, id: string) => void
  dark: boolean; csrfToken: string; targets: string[]
  disabled?: boolean; readOnly?: boolean; required?: boolean
} & (
  | { multiple: true; values: RelationRecord[]; change: (records: RelationValue[]) => void }
  | { multiple?: false; value: RelationRecord | null; change: (record: RelationRecord | null) => void }
)

// CRM tasks and quick entry use one owner. Ordinary tasks share the same
// polymorphic search and navigation with the collection of editable tags.
export function TaskContextField(props: Props) {
  const { dark, csrfToken, targets, disabled, readOnly, required, caption, onOpen } = props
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
  const options = {
    ...useReferenceOptions(targets, true, results.some(result => result.isError)),
    records: results.flatMap(result => result.isError ? [] : result.data ?? []), onSearch, readOnly, disabled,
  }
  return <CrmField dark={dark} label={caption ?? i18n._('tasks.crmRecord')} fieldType={props.multiple ? 'relation_many' : 'relation'}
    widthUnits="full" copy={false} required={required}>
    {control => <RelationNavigation onOpen={onOpen}>
      {props.multiple
        ? <RelationCollection {...control} {...options} presentation="tags" removeLabel={input('remove')}
            values={props.values} onValuesChange={props.change} />
        : <RelationControl {...control} {...options} presentation="tag" value={props.value} onValueChange={props.change} />}
    </RelationNavigation>}
  </CrmField>
}
