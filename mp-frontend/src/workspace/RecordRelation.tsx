import { useQueries, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { getRecord, queryRecords, type RecordProjection, type RecordValues } from '../records'
import { readRelation, readRelationMembers, relationBinding, relationCandidate } from '../relations'
import { IconArrowsMaximize, IconPlus, IconUnlink, IconX } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { RecordTable, type TableWindow } from '../ui/records/RecordTable'
import { RelationObjectSelect } from '../ui/RelationObjects'
import type { FieldControl } from '../ui/CrmField'
import { useFieldDraft } from '../ui/field-edit'
import {
  EditableRelation, EditableRelationCollection, RelationCollection, RelationControl, type RelationRecord, type RelationTableSlot, type RelationValue,
} from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { quiet, schemaQuery, useSubject } from './runtime'
import { useFieldDisplay } from './field-display'
import { label, relationColumns } from './schema'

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
  const renderTable = useRelationTable(props, values, option.polymorphic)
  const collection = { ...option, presentation: props.relationView === 'table' ? 'rows' as const : props.relationView ?? 'tags' as const,
    renderTable, removeLabel: t('remove'), readOnly: option.readOnly || props.allowAdd === false }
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
          readOnly={collection.readOnly || selected.some(item => !item.id || !item.canOpen)} />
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

// Membership comes from the source card. Only visible, navigable members
// may supply more columns. Never reconstruct IDs from labels or array order.
function useRelationTable(props: Props, members: RelationValue[],
  polymorphic: Parameters<typeof RelationObjectSelect>[0]['config'] | undefined): RelationTableSlot | undefined {
  const { field, dark, control, onOpen, createMember } = props
  const { t, locale } = useInputLabels()
  const subject = useSubject()
  const display = useFieldDisplay()
  const [expanded, expand] = useState(false)
  const [filter, choose] = useState('')
  const [window, show] = useState<TableWindow>()
  const table = props.relationView === 'table'
  const object = polymorphic ? filter : field.targets?.[0] ?? ''
  const source = useQuery({ ...schemaQuery(subject, object, locale), enabled: table && !!object })
  const schema = !source.isError && object ? source.data : undefined
  const selection = schema && relationColumns(schema, props.tables?.[object])
  const filterRows = (values: readonly RelationValue[]) =>
    polymorphic && filter ? values.filter(value => value.object === filter) : values
  const projection = selection?.columns.some(key => key !== schema?.titleField)
  const visible = table && projection && window ? filterRows(members).slice(window.start, window.end) : []
  const ids = visible.flatMap(item => item.canOpen && item.id ? [item.id] : [])
  const rows = useQueries({ queries: ids.map(id => ({
    ...quiet, queryKey: ['crm', 'relation', subject, schema?.revision, object, id],
    queryFn: ({ signal }: { signal: AbortSignal }) => getRecord(object, id, { includeAvatar: false }, signal),
  })) })
  if (!table) return
  const records = new Map(ids.map((id, i) => [id, rows[i]]))
  const action = { ...control.appearance, variant: 'ghost', size: 'sm', tone: 'content' } as const
  const failed = rows.filter(row => row.isError)
  return ({ values, pick, remove }) => {
    const data = filterRows(values).map((member, index) => ({ member, index }))
    type Row = typeof data[number]
    const columns = selection?.columns.length && schema ? selection.columns.map((id, index) => ({
      id, header: label(id, schema.fields[id]), enableSorting: false,
      accessorFn: ({ member }: Row) => {
        if (id === schema.titleField) return member.label
        if (!member.id || !member.canOpen) return index === 0 && !selection.columns.includes(schema.titleField ?? '') ? member.label : ''
        const result = records.get(member.id)
        if (!result || result.isPending) return '…'
        const row = result.data
        if (!row || result.isError || row.ruleStates?.[id]?.visible === false) return ''
        return display(schema.fields[id], row.values, id)
      },
    })) : [{ id: 'name', header: t('recordLabel'), enableSorting: false, accessorFn: ({ member }: Row) => member.label }]
    const columnLayout = Object.fromEntries(Object.entries(selection?.widths ?? {}).map(([id, width]) => [id, { width }]))
    const create = pick && schema && createMember?.(schema)
    const heading = <div className="flex min-w-0 items-center gap-1">
      <strong className="truncate">{control.label}</strong>
      <span className="me-auto text-sm text-muted">{data.length}</span>
      {polymorphic && <RelationObjectSelect config={polymorphic} value={filter} appearance={action} onChange={choose} />}
      {pick && <ButtonControl appearance={action} iconOnly leading={<IconPlus />} label={t('addRelationHint')} onClick={pick} />}
      {create && <ButtonControl appearance={action} label={t('create')} onClick={create} />}
      <ButtonControl appearance={action} iconOnly leading={expanded ? <IconX /> : <IconArrowsMaximize />}
        label={expanded ? t('close') : t('expandRelation') + ' ' + control.label} onClick={() => expand(!expanded)} />
    </div>
    const content = <>
      {heading}
      {(!!object && source.isError || failed.length > 0) && <>
        <Alert dark={dark} tone="warning" title={t('relationLoadFailed')} />
        <ButtonControl appearance={action} label={t('retryRelation')} onClick={() => {
          if (source.isError) void source.refetch()
          for (const result of failed) void result.refetch()
        }} />
      </>}
      <RecordTable label={control.label} emptyLabel={t('empty')} data={data} columns={columns}
        rowId={({ member, index }) => member.id ? (member.object ?? object) + '/' + member.id : String(index)}
        virtual={{ height: expanded ? Math.round(globalThis.innerHeight * 0.75) : 40 + Math.min(Math.max(1, data.length), 5) * 41,
          columnWidth: 180, columnLayout, onWindowChange: show, criteria: object }}
        onRowOpen={onOpen && (({ member }) => {
          const key = member.object ?? object
          if (member.id && member.canOpen && key) onOpen(key, member.id)
        })}
        rowActions={remove ? { label: t('unlink'), render: ({ member }) => member.id && member.canOpen &&
          <ButtonControl appearance={action} label={t('unlink') + ' ' + member.label} iconOnly leading={<IconUnlink />}
            onClick={() => remove(member)} /> } : undefined} />
    </>
    return expanded ? <Modal open onClose={() => expand(false)} title={control.label}>
      <div className="grid w-[94vw] min-w-0 grid-cols-1 gap-1">{content}</div>
    </Modal> : <div className="grid min-w-0 grid-cols-1 gap-1">{content}</div>
  }
}
