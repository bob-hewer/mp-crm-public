import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'
import { queryRecords } from '../records'
import { relationCandidate } from '../relations'
import { CrmField } from '../ui/CrmField'
import { RelationCollection, RelationControl, type RelationRecord } from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import { quiet, type Screen, useSubject } from './runtime'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & { label: string; disabled?: boolean } & (
  | { multiple: true; value: RelationRecord[]; change: (next: RelationRecord[]) => void }
  | { multiple?: false; value: RelationRecord | null; change: (next: RelationRecord | null) => void }
)

// Mentions and history filters select readable users, without a relation
// candidate field on the card or a separate administrative directory.
export function People(props: Props) {
  const { dark, label, csrfToken, disabled } = props
  const subject = useSubject()
  const { t } = useInputLabels()
  const [query, search] = useState<string>()
  const [term, lookup] = useState<string>()
  const onSearch = useCallback((text: string) => search(text.trim()), [])
  useEffect(() => {
    if (!query) return lookup(query)
    const timer = setTimeout(() => lookup(query), 180)
    return () => clearTimeout(timer)
  }, [query])
  const ready = term !== undefined && term === query
  const results = useQuery({
    ...quiet, queryKey: ['crm', 'people', subject, term], enabled: ready,
    queryFn: ({ signal }) => queryRecords('User', { fields: ['name'], search: term || undefined, limit: 100 }, csrfToken, signal),
  })
  const labels = { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
    close: t('close'), apply: t('apply'), empty: results.isError ? t('candidateError') : t('empty') }
  const records = ready ? results.data?.items.map(row => relationCandidate(row, 'name', t('recordLabel'))) ?? [] : []
  const picker = { records, labels, onSearch, recordHref: () => undefined }
  return <CrmField standalone dark={dark} widthUnits="full" fieldType={props.multiple ? 'relation_many' : 'relation'}
    disabled={disabled} label={label}>
    {control => props.multiple ?
      <RelationCollection {...control} {...picker} presentation="tags" removeLabel={t('remove')} values={props.value}
        onValuesChange={next => props.change(next.filter((item): item is RelationRecord => !!item.id))} /> :
      <RelationControl {...control} {...picker} value={props.value} onValueChange={props.change} />}
  </CrmField>
}
