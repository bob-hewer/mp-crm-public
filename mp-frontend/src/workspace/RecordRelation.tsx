import { useQueries } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { queryRecords, type RecordProjection, type RecordValues } from '../records'
import { readRelation, readRelationMembers, relationBinding, relationCandidate } from '../relations'
import type { FieldControl } from '../ui/CrmField'
import { useFieldDraft } from '../ui/field-edit'
import {
  EditableRelation, EditableRelationCollection, RelationCollection, RelationControl, type RelationRecord, type RelationValue,
} from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { quiet, useSubject } from './runtime'

type Props = RecordInputProps & { control: FieldControl; editable: boolean }

type Search = { text: string; object: string }

function useCandidates({ row, revision, csrfToken, name, field, editable, candidateIds }: Props, fallback: string) {
  const subject = useSubject()
  const [query, setQuery] = useState<Search>()
  const [search, setSearch] = useState<Search>()
  const onSearch = useCallback((text: string, object: string) => {
    setQuery(previous => previous?.text === text && previous.object === object ? previous : { text, object })
  }, [])
  useEffect(() => {
    if (!query?.text) return setSearch(query)
    const timer = setTimeout(() => setSearch(query), 180)
    return () => clearTimeout(timer)
  }, [query])
  const source = { object: row.object, id: row.id, draftRevision: revision }
  const targets = !editable || !search || query !== search ? [] :
    field.targets?.filter(target => !search.object || search.object === target) ?? []
  const results = useQueries({ queries: targets.map(target => ({
    ...quiet,
    queryKey: ['crm', 'candidates', subject, target, source, name, search?.text],
    queryFn: ({ signal }: { signal: AbortSignal }) => queryRecords(target, {
      source, candidateField: name, search: search?.text.trim() || undefined, limit: 100,
    }, csrfToken, signal),
  })) })
  // Candidate queries without fields project the permitted title only.
  const records = results.flatMap(result => result.data?.items.filter(item => !candidateIds || candidateIds.has(item.id)).map(item =>
    relationCandidate(item, Object.keys(item.values)[0], fallback)) ?? [])
  return { onSearch, records, failed: results.some(result => result.isError) }
}

export function RecordRelation(props: Props) {
  const { row, name, field, control, editable, onOpen, mode } = props
  const { locale, t } = useInputLabels()
  const fallback = t('recordLabel')
  const { onSearch, records, failed } = useCandidates(props, fallback)
  const parent = field.relation === 'parent' || field.relation === 'parents'
  const multiple = field.relation === 'many' || field.relation === 'parents'
  const target = parent ? undefined : field.targets?.[0]
  const binding = relationBinding(name, { ...field, relation: parent ? 'parent' : 'one', update: editable })
  const read = (source: RecordProjection) => {
    if (multiple) return readRelationMembers(source, name, parent ? 'parents' : 'many', fallback) ?? []
    const value = readRelation(source, binding, fallback)
    return value ? [value] : []
  }
  const values = read(row)
  const option = {
    ...control, records, onSearch, readOnly: !editable || !field.targets?.length,
    labels: { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
      close: t('close'), apply: t('apply'), empty: failed ? t('candidateError') : t('empty') },
    recordHref: (record: RelationRecord) => {
      const object = record.object ?? target
      return object ? '/crm/' + object + '/record/' + record.id : undefined
    },
    polymorphic: parent ? {
      locale, objectLabel: t('objectType'), allLabel: t('allObjects'),
      objects: (field.targets ?? []).map(key => ({ key, label: key, palette: 'sky' as const })),
    } : undefined,
  }
  const collection = { ...option, presentation: props.relationView ?? 'tags' as const, removeLabel: t('remove') }
  // Existing records use the shared atomic membership delta. Draft and
  // command forms send role values with their other changes.
  const original = useRef<RelationValue[]>([])
  const [local, change] = useFieldDraft<RelationValue[]>(values, undefined, source => {
    const next = read(source)
    if (mode === 'saved') return next
    // A form immediately echoes submitted IDs but the draft may have no
    // names yet. Use a candidate only for an exact match of the submitted IDs.
    const raw = source.values[name]
    if (multiple && Array.isArray(raw)) {
      return next.map((item, index) => {
        const value = raw[index]
        if (!value || Array.isArray(value) || typeof value !== 'object' || 'canOpen' in value) return item
        return original.current.find(record => record.id === value.id && (!parent || record.object === value.parentType)) ?? item
      })
    }
    const selected = original.current[0]
    if (!multiple && !source.relationAccess?.[name] && selected?.id && binding.id && selected.id === source.values[binding.id] &&
      (!binding.type || selected.object === source.values[binding.type])) return [selected]
    return next
  }, undefined, { field: name, local: mode !== 'saved' ? { row, onChange(selected) {
    original.current = selected
    let values: RecordValues
    if (multiple) {
      if (selected.some(item => !item.id || !item.canOpen || parent && !item.object)) return
      values = { [name]: selected.map((record): RecordValues =>
        parent ? { id: record.id!, parentType: record.object! } : { id: record.id! }) }
    } else {
      if (!binding.id) return
      values = { [binding.id]: selected[0]?.id ?? null }
      if (parent && binding.type) values[binding.type] = selected[0]?.object ?? null
    }
    props.onChange?.(values)
  } } : undefined })
  let content
  if (mode === 'saved' && editable) {
    content = multiple
      ? <EditableRelationCollection {...collection} field={name} target={target} fallback={fallback} initialValues={values} />
      : <EditableRelation {...option} binding={binding} fallback={fallback} initialValue={values[0] ?? null} />
  } else {
    const selected = mode === 'saved' ? values : local
    content = multiple
      ? <RelationCollection {...collection} values={selected} onValuesChange={change}
          readOnly={option.readOnly || selected.some(item => !item.id || !item.canOpen)} />
      : <RelationControl {...option} value={selected[0] ?? null} onValueChange={item => change(item ? [item] : [])} />
  }
  return <div onClick={event => {
    if (!onOpen || event.defaultPrevented || event.button || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey ||
        !(event.target instanceof Element)) return
    const anchor = event.target.closest('a')
    if (!anchor) return
    const match = /^\/crm\/([A-Z][A-Za-z0-9]*)\/record\/([a-f0-9-]+)$/i.exec(anchor.pathname)
    if (match) { event.preventDefault(); onOpen(match[1], match[2]) }
  }}>{content}</div>
}
