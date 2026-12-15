import { useQueries, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { queryRecords, type RecordProjection, type RecordValues } from '../records'
import { readRelation, readRelationMembers, relationBinding, relationCandidate } from '../relations'
import { IconArrowsMaximize, IconPlus, IconUnlink, IconX } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { RecordTable, type TableWindow } from '../ui/records/RecordTable'
import { RelationObjectSelect } from '../ui/RelationObjects'
import type { FieldControl } from '../ui/CrmField'
import { useFieldDraft, useRecordEditor } from '../ui/field-edit'
import {
  EditableRelation, EditableRelationCollection, RelationCollection, RelationControl, type RelationRecord, type RelationTableSlot, type RelationValue,
} from '../ui/RelationControl'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { quiet, schemaQuery, useSubject } from './runtime'
import { useFieldDisplay } from './field-display'
import { label } from './schema'
import { useRelationColumns } from './useRelationColumns'
import { useRelationSelection } from './useRelationSelection'
import { editableColumn, useRelationCell } from './useRelationCell'
import { useTableTotals } from './useTableTotals'

type Props = RecordInputProps & { control: FieldControl; editable: boolean }

type Search = { text: string; object: string }

function useCandidates({ row, revision, csrfToken, name, field, editable, candidateIds, mode, candidateSource }: Props, fallback: string) {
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
  const source = candidateSource ?? { object: row.object, id: row.id, draftRevision: revision }
  const targets = !editable || mode === 'createMember' && !candidateSource || !search || query !== search ? [] :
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
    if (multiple) {
      const members = readRelationMembers(source, name, parent ? 'parents' : 'many', fallback) ?? []
      const raw = source.values[name]
      if (mode !== 'create' && mode !== 'createMember' || !Array.isArray(raw)) return members
      // Only a draft in this graph can give a raw child reference its identity.
      return members.map((member, index) => {
        const value = raw[index]
        if (!value || Array.isArray(value) || typeof value !== 'object' || 'canOpen' in value) return member
        const child = props.relatedDrafts?.find(item => item.id === value.id && item.object === (parent ? value.parentType : target))
        if (child) return { id: child.id, object: parent ? child.object : undefined, label: fallback, canOpen: true }
        // Unprojected draft IDs can round-trip without granting navigation.
        if (typeof value.id !== 'string' || parent && typeof value.parentType !== 'string') return member
        return { ...member, id: value.id, object: parent ? String(value.parentType) : undefined, canOpen: false }
      })
    }
    const value = readRelation(source, binding, fallback)
    return value ? [value] : []
  }
  const values = read(row)
  const option = {
    ...control, onSearch, readOnly: !editable || !field.targets?.length,
    // Preserve unprojected saved links after a draft reload. The picker
    // cannot select them a second time as new candidates.
    records: multiple && mode !== 'saved' ? records.filter(record =>
      !values.some(item => !item.canOpen && item.id === record.id && (!parent || item.object === record.object))) : records,
    labels: { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
      close: t('close'), apply: t('apply'), empty: failed ? t('candidateError') : t('empty') },
    recordHref: (record: RelationRecord) => {
      const object = record.object ?? target
      if (props.relatedDrafts?.some(child => child.id === record.id && child.object === object)) return
      return object ? '/crm/' + object + '/record/' + record.id : undefined
    },
    polymorphic: parent ? {
      locale, objectLabel: t('objectType'), allLabel: t('allObjects'),
      objects: (field.targets ?? []).map(key => ({ key, label: key, palette: 'sky' as const })),
    } : undefined,
  }
  const renderTable: RelationTableSlot | undefined = props.relationView === 'table'
    ? context => <RelationTable {...context} source={props} polymorphic={option.polymorphic} />
    : undefined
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
      if (selected.some(item => !item.id || parent && !item.object)) return
      const keys = selected.map(item => (item.object ?? target) + '/' + item.id)
      if (new Set(keys).size !== selected.length) return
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
          readOnly={collection.readOnly || selected.some(item => !item.id || parent && !item.object)} />
      : <RelationControl {...option} value={selected[0] ?? null}
          replaceDraftValue={(mode === 'createMember' || mode === 'create') && !row.relationAccess?.[name] &&
            !!binding.id && !!row.values[binding.id]}
          onValueChange={item => change(item ? [item] : [])} />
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
function RelationTable({ source: props, values, pick, remove, polymorphic }: Parameters<RelationTableSlot>[0] & {
  source: Props
  polymorphic?: Parameters<typeof RelationObjectSelect>[0]['config']
}) {
  const { field, dark, control, onOpen, createMember, csrfToken, relatedDrafts, onEditMember } = props
  const editor = useRecordEditor()
  const { t, locale } = useInputLabels()
  const subject = useSubject()
  const display = useFieldDisplay()
  const [expanded, expand] = useState(false)
  const [filter, choose] = useState('')
  const [window, show] = useState<TableWindow>()
  const object = polymorphic ? filter : field.targets?.[0] ?? ''
  const source = useQuery({ ...schemaQuery(subject, object, locale), enabled: !!object })
  const schema = !source.isError && object ? source.data : undefined
  const table = props.tables?.[object]
  const selection = useRelationColumns(schema, table, expanded)
  const drafts = new Map(relatedDrafts?.filter(row => row.object === object).map(row => [row.id, row]))
  const version = props.mode === 'saved' ? editor?.snapshot?.version : undefined
  const membersOf = version ? { object: props.row.object, id: props.row.id, version, field: props.name } : undefined
  const view = useRelationSelection({ schema, dark, csrfToken, table, membersOf, expanded, end: window?.end,
    members: polymorphic && filter ? values.filter(value => value.object === filter) : values })
  const editing = version && selection?.columns.some(key => editableColumn(selection.fields[key]))
  const projection = editing || selection?.columns.some(key => key !== schema?.titleField)
  const visible = projection && window && !selection?.loading ? view.rows.slice(window.start, window.end) : []
  const ids = visible.flatMap(item => item.canOpen && item.id && !drafts.has(item.id) ? [item.id] : [])
  const edit = useRelationCell({ schema, dark, csrfToken, visible: ids, editable: !!editing,
    members: view.rows, relatedFields: selection?.relatedFields ?? [] })
  const { records, failed } = edit
  const totals = table?.totals
  const summary = useTableTotals({ dark, csrfToken, schema, fields: selection?.columns ?? [], display,
    criteria: view.criteria, totals: version ? totals : undefined, membersOf })
  const action = { ...control.appearance, variant: 'ghost', size: 'sm', tone: 'content' } as const
  const data = view.rows.map((member, index) => ({ member, index }))
  type Row = typeof data[number]
  const columns = selection?.columns.length && schema ? selection.columns.map((id, index) => ({
    id, header: label(id, selection.fields[id]), enableSorting: !!version && !edit.active && view.sortable.has(id),
    accessorFn: ({ member }: Row) => {
      if (!member.id || !member.canOpen) return id === schema.titleField ||
        index === 0 && !selection.columns.includes(schema.titleField ?? '') ? member.label : ''
      const result = records.get(member.id)
      const row = drafts.get(member.id) ?? (!result?.isError && result?.data)
      if (row && row.ruleStates?.[id]?.visible === false) return ''
      if (id === schema.titleField && !drafts.has(member.id)) return member.label
      if (!row) return result?.isError ? '' : '…'
      return display(selection.fields[id], id.includes('.') ? row.relatedValues ?? {} : row.values, id)
    },
  })) : [{ id: 'name', header: t('recordLabel'), enableSorting: false, accessorFn: ({ member }: Row) => member.label }]
  function memberLabel(member: RelationValue) {
    const draft = member.id && drafts.get(member.id)
    const title = schema?.titleField
    if (!draft || !title || !schema.fields[title] || draft.ruleStates?.[title]?.visible === false) return member.label
    return display(schema.fields[title], draft.values, title) || member.label
  }
  const columnLayout = Object.fromEntries(Object.entries(selection?.widths ?? {}).map(([id, width]) => [id, { width }]))
  if (edit.column) columnLayout[edit.column] = { width: Math.max(columnLayout[edit.column]?.width ?? 0, 320) }
  const create = !edit.active && pick && schema && createMember?.(schema)
  const heading = <div className="flex min-w-0 items-center gap-1">
    <strong className="truncate">{control.label}</strong>
    <span className="me-auto text-sm text-muted">{view.pending ? '…' : view.count}</span>
    {!edit.active && view.commands}
    {edit.cancelButton}
    {!edit.active && polymorphic && <RelationObjectSelect config={polymorphic} value={filter} appearance={action} onChange={choose} />}
    {!edit.active && pick && <ButtonControl appearance={action} iconOnly leading={<IconPlus />} label={t('addRelationHint')} onClick={pick} />}
    {create && <ButtonControl appearance={action} label={t('create')} onClick={create} />}
    <ButtonControl appearance={action} iconOnly leading={expanded ? <IconX /> : <IconArrowsMaximize />}
      disabled={edit.active} label={expanded ? t('close') : t('expandRelation') + ' ' + control.label} onClick={() => expand(!expanded)} />
  </div>
  const content = <>
    {heading}
    {!edit.active && view.controls}
    {edit.error}
    {summary.error}
    {!version && !!Object.keys(totals ?? {}).length && <span className="text-sm text-muted">{t('draftTotals')}</span>}
    {(!!object && source.isError || selection?.failed || view.failed || failed.length > 0) && <>
      <Alert dark={dark} tone="warning" title={t('relationLoadFailed')} />
      <ButtonControl appearance={action} label={t('retryRelation')} onClick={() => {
        if (source.isError) void source.refetch()
        if (selection?.failed) selection.retry()
        if (view.failed) void view.retry()
        for (const result of failed) void result.refetch()
      }} />
    </>}
    <RecordTable label={control.label} emptyLabel={t(view.pending ? 'loading' : 'empty')} data={data} columns={columns}
      sort={view.sort} onSortChange={view.orderBy}
      footer={summary.footer}
      renderCell={({ member }, column, value) => edit.cell(member, column, value)}
      rowId={({ member, index }) => member.id ? (member.object ?? object) + '/' + member.id : String(index)}
      virtual={{ height: expanded ? Math.round(globalThis.innerHeight * 0.75) : (summary.footer ? 81 : 40) + Math.min(Math.max(1, data.length), 5) * 41,
        columnWidth: 180, columnLayout, onWindowChange: show, criteria: object }}
      onRowOpen={!edit.active && (onOpen || onEditMember) ? ({ member }) => {
        const key = member.object ?? object
        if (!member.id || !member.canOpen || !key) return
        if (relatedDrafts?.some(item => item.id === member.id && item.object === key)) {
          if (schema?.object === key) onEditMember?.(schema, member.id)
          else choose(key)
        } else onOpen?.(key, member.id)
      } : undefined}
      rowActions={!edit.active && remove ? { label: t('unlink'), render: ({ member }) => member.id && member.canOpen &&
        <ButtonControl appearance={action} label={t('unlink') + ' ' + memberLabel(member)} iconOnly leading={<IconUnlink />}
          onClick={() => remove(member)} /> } : undefined} />
  </>
  return expanded ? <Modal open onClose={() => { if (!edit.active) expand(false) }} title={control.label}>
    <div className="grid w-[94vw] min-w-0 grid-cols-1 gap-1">{content}</div>
  </Modal> : <div className="grid min-w-0 grid-cols-1 gap-1">{content}</div>
}
