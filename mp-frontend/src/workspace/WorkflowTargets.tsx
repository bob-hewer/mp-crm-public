import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { getRecord, queryRecords, type RecordProjection } from '../records'
import { relationCandidate } from '../relations'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { RelationCollection, RelationControl, type RelationValue } from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import { useTrashPage } from './useTrashPage'

export function WorkflowTargets({ dark, csrfToken, object, multiple, disabled, change, label, value, control, filter, trash = false }: Pick<Screen, 'dark' | 'csrfToken'> & {
  object: string; multiple: boolean; disabled: boolean; change: (ids: string[], version?: number) => void
  label?: string; value?: string; control?: FieldControl; trash?: boolean; filter?: object
}) {
  const { i18n, action, t: ui } = useLabels(dark)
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
  const options = useQuery({
    ...quiet, queryKey: ['crm', 'workflowTargets', subject, object, search, filter], enabled: !trash && search !== undefined,
    queryFn: ({ signal }) => {
      const criteria = { search: search || undefined, filter, limit: 200 }
      return queryRecords(object, criteria, csrfToken, signal)
    },
  })
  const saved = useQuery({
    ...quiet, queryKey: ['crm', 'workflowTarget', subject, object, value],
    enabled: !trash && !!value && selected[0]?.id !== value,
    queryFn: ({ signal }) => getRecord(object, value!, {}, signal),
  })
  const candidate = (row: RecordProjection) => {
    const key = ['name', 'title', ...Object.keys(row.values)].find(key => typeof row.values[key] === 'string' && row.values[key])
    return relationCandidate(row, key ?? '', t('recordLabel') + ' ' + row.id)
  }
  const deleted = useTrashPage(object, 0, 200, trash)
  const rows = trash ? [...new Map(deleted.data?.pages.flat().map(row => [row.id, { ...row, object }])).values()] :
    typed === search && !options.error ? options.data?.items ?? [] : []
  const records = rows.map(candidate)
  const existing = trash ? records.find(row => row.id === value) : saved.data && !saved.error ? candidate(saved.data) : undefined
  const current = value && value !== selected[0]?.id
    ? existing ?? { id: value, label: value, canOpen: false }
    : selected[0] ?? null
  function update(values: RelationValue[]) {
    select(values)
    change(values.flatMap(value => value.id ? [value.id] : []), rows.find(row => row.id === values[0]?.id)?.version)
  }
  function entry(control: FieldControl) {
    const props = { ...control, records, onSearch: trash ? undefined : (text: string) => type(text.trim()),
      recordHref: () => undefined,
      labels: { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
        close: t('close'), apply: t('apply'), empty: t((trash ? deleted.isError : options.isError) ? 'candidateError' : 'empty') } }
    return multiple
      ? <RelationCollection {...props} values={selected} onValuesChange={update} presentation="tags" removeLabel={t('remove')} />
      : <RelationControl {...props} value={current} onValueChange={value => update(value ? [value] : [])} />
  }
  if (control) return <>
    {entry(control)}
    {trash && (deleted.hasNextPage || deleted.isError) && <ButtonControl appearance={action}
      label={ui(deleted.isError ? 'retry' : 'searchMoreTrash')} disabled={deleted.isFetching}
      onClick={() => deleted.isError ? void deleted.refetch() : void deleted.fetchNextPage()} />}
  </>
  return <CrmField standalone required widthUnits="full" dark={dark} disabled={disabled}
    fieldType="relation" label={label ?? i18n._(multiple ? 'workflows.selection' : 'workflows.record')}
    issue={selected.length > 200 ? i18n._('workflows.maxTargets') : undefined}>
    {entry}
  </CrmField>
}
