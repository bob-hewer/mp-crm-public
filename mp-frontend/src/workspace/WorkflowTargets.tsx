import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { getRecord, queryRecords, type RecordProjection } from '../records'
import { relationCandidate } from '../relations'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { RelationCollection, RelationControl, type RelationValue } from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import { quiet, useLabels, useSubject, type Screen } from './runtime'

export function WorkflowTargets({ dark, csrfToken, object, multiple, disabled, change, label, value, control }: Pick<Screen, 'dark' | 'csrfToken'> & {
  object: string; multiple: boolean; disabled: boolean; change: (ids: string[]) => void
  label?: string; value?: string; control?: FieldControl
}) {
  const { i18n } = useLabels(dark)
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
    ...quiet, queryKey: ['crm', 'workflowTargets', subject, object, search], enabled: search !== undefined,
    queryFn: ({ signal }) => queryRecords(object, { search: search || undefined, limit: 200 }, csrfToken, signal),
  })
  const saved = useQuery({
    ...quiet, queryKey: ['crm', 'workflowTarget', subject, object, value],
    enabled: !!value && selected[0]?.id !== value,
    queryFn: ({ signal }) => getRecord(object, value!, {}, signal),
  })
  const candidate = (row: RecordProjection) => {
    const key = ['name', 'title', ...Object.keys(row.values)].find(key => typeof row.values[key] === 'string' && row.values[key])
    return relationCandidate(row, key ?? '', t('recordLabel') + ' ' + row.id)
  }
  const records = typed === search && !options.error ? options.data?.items.map(candidate) ?? [] : []
  const current = value && value !== selected[0]?.id
    ? saved.data && !saved.error ? candidate(saved.data) : { id: value, label: value, canOpen: false }
    : selected[0] ?? null
  function update(values: RelationValue[]) {
    select(values)
    change(values.flatMap(value => value.id ? [value.id] : []))
  }
  function entry(control: FieldControl) {
    const props = { ...control, records, onSearch: (text: string) => type(text.trim()),
      recordHref: () => undefined,
      labels: { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
        close: t('close'), apply: t('apply'), empty: t(options.isError ? 'candidateError' : 'empty') } }
    return multiple
      ? <RelationCollection {...props} values={selected} onValuesChange={update} presentation="tags" removeLabel={t('remove')} />
      : <RelationControl {...props} value={current} onValueChange={value => update(value ? [value] : [])} />
  }
  if (control) return entry(control)
  return <CrmField standalone required widthUnits="full" dark={dark} disabled={disabled}
    fieldType="relation" label={label ?? i18n._(multiple ? 'workflows.selection' : 'workflows.record')}
    issue={selected.length > 200 ? i18n._('workflows.maxTargets') : undefined}>
    {entry}
  </CrmField>
}
