import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'
import { getRecordFields, queryRecords, RecordRequestError, type RecordProjection } from '../records'
import { relationCandidate } from '../relations'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { RelationCollection, RelationControl, type RelationValue } from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import { quiet, schemaQuery, useLabels, useSubject, type Screen } from './runtime'
import { useTrashPage } from './useTrashPage'

// A binding may point beyond the current search page. Load its readable title
// without bringing every field of every selected record into the editor.
async function savedTargets(object: string, ids: string[], title: string, csrfToken: string, signal: AbortSignal) {
  const rows: RecordProjection[] = []
  for (let start = 0; start < ids.length; start += 5) {
    await Promise.all(ids.slice(start, start + 5).map(async id => {
      try {
        rows.push(await getRecordFields(object, id, [title], csrfToken, signal))
      } catch (error) {
        if (!(error instanceof RecordRequestError && [403, 404].includes(error.status))) throw error
      }
    }))
  }
  return rows
}

// Filters and workflow bindings share the same record titles and paged search.
export function useTargetRecords({ dark, csrfToken, object, ids, filter, trash = false }: Pick<Screen, 'dark' | 'csrfToken'> & {
  object: string; ids?: string[]; filter?: object; trash?: boolean
}) {
  const { i18n, t: ui } = useLabels(dark)
  const { t } = useInputLabels()
  const subject = useSubject()
  const [selected, select] = useState<RelationValue[]>([])
  const [typed, type] = useState<string>()
  const [search, settle] = useState<string>()
  useEffect(() => {
    if (!typed) return settle(typed)
    const timer = setTimeout(() => settle(typed), 180)
    return () => clearTimeout(timer)
  }, [typed])
  const schema = useQuery({ ...schemaQuery(subject, object, i18n.locale),
    enabled: trash || !!ids?.length || typed !== undefined })
  const title = schema.data?.titleField || ['name', 'title'].find(key => schema.data?.fields[key])
  const options = useQuery({
    ...quiet, queryKey: ['crm', 'workflowTargets', subject, object, title, search, filter],
    enabled: !trash && !!title && typed === search && search !== undefined,
    queryFn: ({ signal }) => {
      const criteria = { fields: [title!], search: search || undefined, filter, limit: 200 }
      return queryRecords(object, criteria, csrfToken, signal)
    },
  })
  const picked = new Map(selected.filter(item => item.object === object && item.canOpen).map(item => [item.id, item]))
  const missing = ids?.filter(id => !picked.has(id)) ?? []
  const saved = useQuery({
    ...quiet, queryKey: ['crm', 'workflowTarget', subject, object, title, missing],
    enabled: !trash && !!title && !!missing.length,
    queryFn: ({ signal }) => savedTargets(object, missing, title!, csrfToken, signal),
  })
  const unavailable = i18n._('workflows.targetUnavailable')
  const candidate = (row: RecordProjection) => {
    if (!title || row.ruleStates?.[title]?.visible === false) return relationCandidate(row, '', unavailable)
    return relationCandidate(row, title, i18n._('workflows.targetUntitled'))
  }
  const deleted = useTrashPage(object, 0, 200, trash)
  const rows = !title ? [] : trash ? [...new Map(deleted.data?.pages.flat().map(row => [row.id, { ...row, object }])).values()] :
    typed === search && !options.error ? options.data?.items ?? [] : []
  const records = rows.map(candidate)
  if (!saved.error) for (const row of saved.data ?? []) picked.set(row.id, candidate(row))
  for (const item of records) picked.set(item.id, item)
  const loading = schema.isPending || (trash ? deleted.isFetching : saved.isFetching)
  const current = ids?.map(id => picked.get(id) ?? { id, object, label: loading ? ui('loading') : unavailable, canOpen: false }) ?? selected
  const empty = schema.isError || (schema.data && !title) || (trash ? deleted.isError : options.isError) ? t('candidateError') :
    schema.isPending || (trash ? deleted.isFetching : typed !== search || options.isFetching) ? ui('loading') : t('empty')
  const onSearch = useCallback((text: string) => type(text.trim()), [])
  return { current, records, select, deleted, rows, empty, search: onSearch }
}

export function WorkflowTargets({ dark, csrfToken, object, multiple, disabled, change, label, value, values, control, filter, candidateIds, trash = false }: Pick<Screen, 'dark' | 'csrfToken'> & {
  object: string; multiple: boolean; disabled: boolean; change: (ids: string[], version?: number) => void
  label?: string; value?: string; values?: string[]; control?: FieldControl; trash?: boolean; filter?: object; candidateIds?: ReadonlySet<string>
}) {
  const { i18n, action, t: ui } = useLabels(dark)
  const { t } = useInputLabels()
  const ids = multiple ? values : value ? [value] : control ? [] : undefined
  const { current, records, select, deleted, rows, empty, search } = useTargetRecords({ dark, csrfToken, object, ids, filter, trash })
  function update(values: RelationValue[]) {
    select(values)
    change(values.flatMap(value => value.id ? [value.id] : []), rows.find(row => row.id === values[0]?.id)?.version)
  }
  function entry(control: FieldControl) {
    const props = { ...control, records: candidateIds ? records.filter((row, index) => candidateIds.has(row.id) && !rows[index]?.bookingRestricted) : records,
      onSearch: trash ? undefined : search,
      recordHref: () => undefined,
      labels: { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
        close: t('close'), apply: t('apply'), empty } }
    return multiple
      ? <RelationCollection {...props} values={current} onValuesChange={update} presentation="tags" removeLabel={t('remove')} />
      : <RelationControl {...props} replaceDraftValue value={current[0] ?? null} onValueChange={value => update(value ? [value] : [])} />
  }
  if (control) return <>
    {entry(control)}
    {trash && (deleted.hasNextPage || deleted.isError) && <ButtonControl appearance={action}
      label={ui(deleted.isError ? 'retry' : 'searchMoreTrash')} disabled={deleted.isFetching}
      onClick={() => deleted.isError ? void deleted.refetch() : void deleted.fetchNextPage()} />}
  </>
  return <CrmField standalone required widthUnits="full" dark={dark} disabled={disabled}
    fieldType="relation" label={label ?? i18n._(multiple ? 'workflows.selection' : 'workflows.record')}
    issue={current.length > 200 ? i18n._('workflows.maxTargets') : undefined}>
    {entry}
  </CrmField>
}
