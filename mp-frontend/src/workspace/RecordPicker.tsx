import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'
import { queryRecords } from '../records'
import { relationCandidate } from '../relations'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { RelationCollection, RelationControl, type RelationRecord } from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import { quiet, schemaQuery, type Screen, useLabels, useSubject } from './runtime'

export type PickerProps = Pick<Screen, 'dark' | 'csrfToken'> & { label: string; disabled?: boolean } & (
  | { multiple: true; value: RelationRecord[]; change: (next: RelationRecord[]) => void }
  | { multiple?: false; value: RelationRecord | null; change: (next: RelationRecord | null) => void }
)

export function RecordPicker(props: PickerProps & {
  object: string; titleField?: string; showId?: boolean; excluded?: ReadonlySet<string>; candidateIds?: ReadonlySet<string>
  candidate?: { source: { object: string; id: string }; candidateField: string }
}) {
  const { dark, label, csrfToken, disabled, object, showId, excluded, candidateIds } = props
  const { i18n, t: message, action } = useLabels(dark)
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
  const schema = useQuery({ ...schemaQuery(subject, object, i18n.locale), enabled: ready && !props.titleField })
  const title = props.titleField ?? schema.data?.titleField
  const results = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'picker', subject, object, title, showId, term, props.candidate],
    enabled: ready && (!!props.titleField || !!schema.data),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords(object, {
      ...props.candidate, fields: title ? [title] : [], search: term || undefined, limit: 100, cursor: pageParam,
      ...(showId && { includeAvatar: false, includeCover: false }),
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const failed = results.isError || !props.titleField && schema.isError
  const labels = { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
    close: t('close'), apply: t('apply'), empty: failed ? t('candidateError') : t('empty') }
  const rows = ready ? results.data?.pages.flatMap(page => page.items) ?? [] : []
  const records = rows.filter(row => !excluded?.has(row.id) && (!candidateIds || candidateIds.has(row.id))).map(row => {
    const candidate = relationCandidate(row, title ?? '', t('recordLabel'))
    return showId ? { ...candidate, label: candidate.label + ' · ' + row.id } : candidate
  })
  const picker = { records, labels, onSearch, recordHref: () => undefined }
  return <>
    <CrmField standalone dark={dark} widthUnits="full" fieldType={props.multiple ? 'relation_many' : 'relation'}
      disabled={disabled} label={label}>
      {control => props.multiple ?
        <RelationCollection {...control} {...picker} presentation="tags" removeLabel={t('remove')} values={props.value}
          onValuesChange={next => props.change(next.filter((item): item is RelationRecord => !!item.id))} /> :
        <RelationControl {...control} {...picker} value={props.value} onValueChange={props.change} />}
    </CrmField>
    {ready && (failed || results.hasNextPage) && <ButtonControl label={message(failed ? 'retry' : 'more')}
      appearance={{ ...action, size: 'md' }} disabled={disabled || results.isFetching || schema.isFetching}
      onClick={() => {
        if (!props.titleField && schema.isError) void schema.refetch()
        else if (results.hasNextPage) void results.fetchNextPage()
        else void results.refetch()
      }} />}
  </>
}
