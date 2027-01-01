import { RowActionMenu } from '../ui/ActionMenu'
import { Button } from '@base-ui/react/button'
import { skipToken, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { queryRecords, RecordRequestError, type RecordProjection, type RecordRow, type RecordValues } from '../records'
import { readRelation, readRelationMembers, relationBinding, relationCandidate } from '../relations'
import { IconArrowDown, IconArrowUp, IconUnlink, IconX } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { CardSection } from '../ui/card/CardSection'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { RecordTable, RecordTitleLink, type TableWindow } from '../ui/records/RecordTable'
import { RelationObjectSelect } from '../ui/RelationObjects'
import { creationChoice, type CandidateFilterProps } from '../ui/RelationPicker'
import type { FieldControl } from '../ui/CrmField'
import { useFieldDraft, useRecordEditor } from '../ui/field-edit'
import {
  EditableRelation, EditableRelationCollection, RelationCollection, RelationControl, RelationTableActions, RelationTableCount,
  type RelationRecord, type RelationTableSlot, type RelationValue,
} from '../ui/RelationControl'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { textClasses } from '../ui/typography'
import { useInputLabels } from './input-labels'
import { Filter, FilterTags } from './Filter'
import type { RecordInputProps } from './RecordInput'
import { catalogQuery, quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { refreshTaskViews } from './task-model'
import { useFieldDisplay } from './field-display'
import { canCreateRelated, label, personalRelationTable, relationModes, taskLinkFields, taskRequests, type RelationMode } from './schema'
import { Board } from './Boards'
import { defaultMapping } from './calendar-model'
import { boardFields, dataset, details } from './board-model'
import { publishedViewSettings } from './record-view-settings'
import { canEditMetadata, workspaceQuery } from './preferences'
import { resourceName, sectionIdOf, useResourceSections } from './useResourceSections'
import { useRelationColumns, useRelationPreference } from './useRelationColumns'
import { maxTableMeasures, tableMeasures } from './record-view-settings'
import { displayProjection, displayValues } from './display-path'
import { taskFieldSchema } from './task-fields'
import { PersonalRelationMenu, RelationTableMenu } from './LayoutTools'
import { useCardDisplay } from './useCardRelations'
import { useRelationSelection } from './useRelationSelection'
import { editableColumn, useRelationCell } from './useRelationCell'
import { useTableTotals } from './useTableTotals'

const Calendar = lazy(async () => ({ default: (await import('./Calendar')).Calendar }))

type Props = RecordInputProps & { control: FieldControl; editable: boolean }

type Search = { text: string; object: string; filter?: object }

export function useRelationSearch() {
  const [query, setQuery] = useState<Search>()
  const [search, setSearch] = useState<Search>()
  const onSearch = useCallback((text: string, object: string, filter?: object) => {
    setQuery(previous => previous?.text === text && previous.object === object && previous.filter === filter
      ? previous : { text, object, filter })
  }, [])
  useEffect(() => {
    if (!query?.text) return setSearch(query)
    const timer = setTimeout(() => setSearch(query), 180)
    return () => clearTimeout(timer)
  }, [query])
  return { onSearch, search: search === query ? search : undefined }
}

function useCandidates({ row, revision, csrfToken, name, field, editable, candidateIds, mode, candidateSource, taskPlacement }: Props,
  fields?: string[], pending = false) {
  const subject = useSubject()
  const { onSearch, search } = useRelationSearch()
  // A new record version can have a different candidate set even if the
  // search text is unchanged, for example after moving a task to a list.
  const saved = useRecordEditor()?.snapshot
  const version = mode === 'saved' && saved?.object === row.object && saved.id === row.id ? saved.version : undefined
  const source = candidateSource ?? {
    object: row.object, id: row.id, draftRevision: revision,
    taskPlacement: row.object === 'Task' && (name === 'board' || name === 'assignee') ? taskPlacement : undefined,
  }
  const targets = pending || !editable || mode === 'createMember' && !candidateSource || !search ? [] :
    field.targets?.filter(target => !search.object || search.object === target) ?? []
  const results = useQueries({ queries: targets.map(target => ({
    ...quiet,
    queryKey: ['crm', 'candidates', subject, target, source, name, search?.text, fields, version, search?.filter],
    queryFn: ({ signal }: { signal: AbortSignal }) => queryRecords(target, {
      source, candidateField: name, fields, filter: search?.filter, search: search?.text.trim() || undefined, limit: 100,
    }, csrfToken, signal),
  })) })
  const items = results.flatMap(result => result.isError ? [] :
    result.data?.items.filter(item => !candidateIds || candidateIds.has(item.id)) ?? [])
  return { onSearch, items, failed: results.some(result => result.isError) }
}

function CandidateFilter({ object, source, dark, csrfToken, cardSchema, value, editing, edit, change }:
  CandidateFilterProps & Pick<Props, 'dark' | 'csrfToken' | 'cardSchema'> & { source: string }) {
  const { i18n, action, problem, t } = useLabels(dark)
  const subject = useSubject()
  const target = useQuery(schemaQuery(subject, object, i18n.locale))
  const loadOwner = cardSchema?.object !== source && source !== object
  const owner = useQuery({ ...schemaQuery(subject, source, i18n.locale), enabled: loadOwner })
  const sourceSchema = cardSchema?.object === source ? cardSchema : source === object ? target.data : owner.data
  const failure = target.isError ? target : loadOwner && owner.isError ? owner : undefined
  if (failure || !target.data || !sourceSchema) {
    return <div className="flex items-center gap-2">
      {failure ? <>
        <Alert dark={dark} tone="warning" title={problem(failure.error)} />
        <ButtonControl label={t('reload')} appearance={action} onClick={() => void failure.refetch()} />
      </> : <ShellLoading>{t('loading')}</ShellLoading>}
      {value && <ButtonControl label={t('remove')} appearance={action} onClick={() => change()} />}
      {editing && <ButtonControl label={t('cancel')} appearance={action} onClick={() => edit(false)} />}
    </div>
  }
  const context = { dark, schema: target.data, sourceSchema, value }
  return <>
    <FilterTags {...context} active={[]} favorites={[]} edit={() => edit(true)} change={patch => change(patch.filter)} />
    {editing && <Filter {...context} csrfToken={csrfToken} onClose={() => edit(false)} onApply={change} />}
  </>
}

export function RecordRelation(props: Props) {
  return props.row.object === 'Task' && taskRequests.includes(props.name) && props.field.targets?.[0] === 'PlanningResource'
    ? <ResourceRelation {...props} /> : <DefaultRelation {...props} />
}

function DefaultRelation(props: Props) {
  const { t } = useInputLabels()
  const preview = props.candidatePreview
  const { onSearch, items, failed } = useCandidates(props, preview?.fields)
  // Candidate queries without fields project the permitted title only.
  const taskLink = props.row.object === 'Task' && taskLinkFields.some(key => key === props.name)
  const records = items.filter(item => !taskLink || item.id !== props.row.id).map(item => relationCandidate(item, preview?.title ?? Object.keys(item.values)[0], t('recordLabel'), preview?.attributes))
  return <Relation {...props} onSearch={onSearch} records={records} failed={failed} />
}

function ResourceRelation(props: Props) {
  const { row, name, csrfToken, mode, editable, dark } = props
  const { locale, t } = useInputLabels()
  const subject = useSubject()
  const snapshot = useRecordEditor()?.snapshot
  const members = mode === 'saved' && snapshot?.object === row.object && snapshot.id === row.id
    ? readRelationMembers(snapshot, name, 'many', '')?.filter(member => member.canOpen) ?? [] : []
  const source = useQuery({ ...schemaQuery(subject, 'PlanningResource', locale), enabled: editable || !!members.length })
  const schema = source.isSuccess ? source.data : undefined
  const fields = schema && ['name', 'kind', 'section'].filter(key => schema.fields[key])
  const { onSearch, items, failed } = useCandidates(props, fields, source.isPending)
  const candidates = items.filter(item => {
    if (item.bookingRestricted) return false
    // The source-specific candidate endpoint also enforces the request filter
    // when the resource type is unavailable to this user.
    if (!schema?.fields.kind || item.ruleStates?.kind?.visible === false) return true
    const kind = item.values.kind
    return name === 'requestedPerformers' ? kind === 'person' : kind === 'place' || kind === 'equipment'
  })

  // Saved references carry their own permission to open a record. Retrieve
  // categories for the current membership in pages instead of fetching each ID.
  const membership = members.length && snapshot && schema?.fields.section && schema.fields.name
    ? { object: 'Task', id: row.id, field: name, version: snapshot.version } : undefined
  const linked = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'requested', subject, schema?.revision, membership],
    queryFn: !membership || !schema ? skipToken : async ({ signal }) => {
      const openable = new Set(members.map(member => member.id))
      const byId = new Map<string, RecordRow>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const { records } = await dataset({ schema, dark, csrfToken }, details, { kind: 'records', membersOf: membership,
          query: { fields: ['name', 'section'], cursor, limit: 200, includeAvatar: false, includeCover: false } }, signal)
        for (const resource of records.items) if (openable.has(resource.id)) byId.set(resource.id, resource)
        cursor = records.nextCursor
        if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
        if (cursor) cursors.add(cursor)
      } while (cursor && byId.size < openable.size)
      return byId
    },
  })
  const saved = useCardDisplay(membership && [row.id, name, schema?.revision, members.map(member => member.id)],
    linked.isSuccess ? linked.data : undefined, linked.isPending)
  const canShowName = (item: RecordRow) => (!schema || !!schema.fields.name) && item.ruleStates?.name?.visible !== false
  const needsCategory = schema?.fields.section && (candidates.some(item => canShowName(item) && sectionIdOf(item)) ||
    members.some(member => {
      const resource = saved?.get(member.id)
      return resource && canShowName(resource) && sectionIdOf(resource)
    }))
  const sections = useResourceSections(csrfToken, !!needsCategory)
  const categories = needsCategory && sections.isSuccess ? sections.data : undefined
  function title(resource: RecordRow, fallback: string) {
    const id = sectionIdOf(resource)
    const category = id && categories?.get(id)
    if (!category || category.ruleStates?.name?.visible === false || typeof category.values.name !== 'string' ||
        !category.values.name || !canShowName(resource) || resource.values.name !== fallback) return fallback
    return resourceName(resource, categories)
  }
  const records = needsCategory && sections.isPending ? [] : candidates.map(item => {
    const candidate = relationCandidate(item, canShowName(item) ? 'name' : '', t('recordLabel'))
    return { ...candidate, label: title(item, candidate.label) }
  })
  function memberLabel(member: RelationRecord) {
    const resource = saved?.get(member.id)
    return resource ? title(resource, member.label) : member.label
  }
  return <Relation {...props} onSearch={onSearch} records={records} failed={failed} memberLabel={memberLabel} />
}

export function useReferenceOptions(targets: readonly string[], parent: boolean, failed: boolean, relatedDrafts?: Props['relatedDrafts']) {
  const { locale, t } = useInputLabels()
  const target = parent ? undefined : targets[0]
  // The workspace already owns the authorized catalog. Observe its colors
  // without starting another request for every mounted collection.
  const catalog = useQuery({ ...catalogQuery(useSubject(), locale), enabled: false })
  const objectInfo = (key?: string) => catalog.data?.items.find(item => item.object === key)
  return {
    objectInfo,
    labels: { create: t('create'), clear: t('clear'), search: t('search'), filters: t('filters'),
      close: t('close'), apply: t('apply'), empty: failed ? t('candidateError') : t('empty') },
    recordAccent: (record: RelationValue) => objectInfo(record.object ?? target)?.color ?? 'primary',
    recordHref: (record: RelationRecord) => {
      const object = record.object ?? target
      if (relatedDrafts?.some(child => child.id === record.id && child.object === object)) return
      return object ? '/crm/' + object + '/record/' + record.id : undefined
    },
    polymorphic: parent ? {
      locale, objectLabel: t('objectType'), allLabel: t('allObjects'),
      objects: targets.map(key => ({ key, label: objectInfo(key)?.label || key, palette: 'sky' as const })),
    } : undefined,
  }
}

function Relation(props: Props & {
  onSearch: (text: string, object: string, filter?: object) => void; records: RelationRecord[]; failed: boolean
  memberLabel?: (member: RelationRecord) => string
}) {
  const { row, name, field, control, editable, onOpen, mode, records, onSearch, failed, memberLabel } = props
  const client = useQueryClient()
  async function refreshLinks(version: number) {
    if (props.onTaskLinksCommitted) return props.onTaskLinksCommitted(version)
    // Card consumers surface read errors and retries on their own pages.
    // A failed read must never turn the committed delta into a failed write.
    await refreshTaskViews(client)
  }
  const { t, locale } = useInputLabels()
  const subject = useSubject()
  const display = useFieldDisplay()
  const fallback = t('recordLabel')
  const parent = field.relation === 'parent' || field.relation === 'parents'
  const multiple = field.relation === 'many' || field.relation === 'parents'
  const target = parent ? undefined : field.targets?.[0]
  const { objectInfo, ...references } = useReferenceOptions(field.targets ?? [], parent, failed, props.relatedDrafts)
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
    if (mode === 'create' || mode === 'createMember') {
      const id = binding.id && source.values[binding.id]
      const object = binding.type ? source.values[binding.type] : target
      const child = !source.relationAccess?.[name] && props.relatedDrafts?.find(item => item.id === id && item.object === object)
      if (child) return [{ id: child.id, object: parent ? child.object : undefined, label: fallback, canOpen: true }]
    }
    const value = readRelation(source, binding, fallback)
    return value ? [value] : []
  }
  const values = read(row)
  // Load creation schemas for an open chooser or a visible table command.
  // A reopened root draft also needs titles for its linked, unsaved children.
  const [requested, requestCreation] = useState(false)
  const search = useCallback((text: string, object: string, filter?: object) => {
    requestCreation(true)
    onSearch(text, object, filter)
  }, [onSearch])
  const ordinary = props.relationView !== 'table'
  const createMember = editable && props.allowAdd !== false && (!ordinary || requested) && props.createMember
  const evaluated = row.ruleStates?.[name]?.allowCreateRelation
  const targets = (field.targets ?? []).filter(key => {
    if (createMember && canCreateRelated(field, objectInfo(key), evaluated)) return true
    return props.relatedDrafts?.some(child => child.object === key && child.id !== props.pinnedMember?.id &&
      values.some(member => member.canOpen && member.id === child.id && (member.object ?? target) === key))
  })
  const results = useQueries({ queries: targets.map(object => schemaQuery(subject, object, locale)) })
  const schemas = new Map(results.flatMap(result => result.isSuccess ? [[result.data.object, taskFieldSchema(result.data, {})] as const] : []))
  // Do not open a one-type form just because its schema arrived first.
  const choices = [...schemas.values()].filter(item => canCreateRelated(field, objectInfo(item.object), evaluated))
  const creations = createMember && !results.some(result => result.isPending) ? choices.flatMap(schema => {
    const command = createMember(schema, choices)
    return command ? [{ ...command, object: schema.object }] : []
  }) : undefined
  function draftMember(member: RelationValue): RelationValue {
    if (!member.canOpen) return member
    const key = member.object ?? target
    if (props.pinnedMember?.id === member.id && props.pinnedMember.object === key) return { ...member, removable: false }
    const draft = props.relatedDrafts?.find(child => child.object === key && child.id === member.id)
    const schema = key && schemas.get(key)
    if (!draft || !schema) return member
    const title = schema.titleField
    const caption = title && schema.fields[title] && draft.ruleStates?.[title]?.visible !== false &&
      display(schema.fields[title], draft.values, title)
    return { ...member, label: caption || member.label,
      editDraft: editable && props.onEditMember ? () => props.onEditMember?.(schema, draft.id) : undefined }
  }
  const option = {
    ...control, onSearch: ordinary && props.createMember ? search : onSearch, creations,
    readOnly: !editable || !field.targets?.length || !multiple && !!props.pinnedMember,
    renderFilter: (params: CandidateFilterProps) => <CandidateFilter {...params} object={target ?? params.object}
      source={props.candidateSource?.object ?? row.object} cardSchema={props.cardSchema} dark={props.dark} csrfToken={props.csrfToken} />,
    // Preserve unprojected saved links after a draft reload. The picker
    // cannot select them a second time as new candidates.
    records: multiple && mode !== 'saved' ? records.filter(record =>
      !values.some(item => !item.canOpen && item.id === record.id && (!parent || item.object === record.object))) : records,
    ...references,
  }
  const renderTable: RelationTableSlot | undefined = props.relationView === 'table'
    ? context => <RelationTable {...context} source={props} polymorphic={option.polymorphic} />
    : undefined
  const collection = { ...option, presentation: props.relationView === 'table' ? 'rows' as const : props.relationView ?? 'tags' as const,
    moveLabels: { up: t('moveMemberUp'), down: t('moveMemberDown') },
    renderTable, memberLabel, removeLabel: t('remove'), readOnly: option.readOnly || props.allowAdd === false }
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
        if (item.canOpen || !value || Array.isArray(value) || typeof value !== 'object' || 'canOpen' in value) return item
        return original.current.find(record => record.id === value.id && (!parent || record.object === value.parentType)) ?? item
      })
    }
    const selected = original.current[0]
    if (!multiple && !next[0]?.canOpen && !source.relationAccess?.[name] && selected?.id && binding.id && selected.id === source.values[binding.id] &&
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
      if (!parent && mode === 'create') {
        const target = selected[0]
        props.onDraftPreview?.(binding.id, { field: name, values: target?.canOpen ? target.preview : undefined })
      }
    }
    props.onChange?.(values)
  } } : undefined })
  let content
  if (mode === 'saved' && editable) {
    content = multiple
      ? <EditableRelationCollection {...collection} field={name} target={target} fallback={fallback} initialValues={values}
          onCommitted={row.object === 'Task' && taskLinkFields.some(key => key === name) ? refreshLinks : undefined} />
      : <EditableRelation {...option} binding={binding} fallback={fallback} initialValue={values[0] ?? null} />
  } else {
    const selected = mode === 'saved' ? values : local.map(draftMember)
    content = multiple
      ? <RelationCollection {...collection} values={selected} onValuesChange={change}
          readOnly={collection.readOnly || selected.some(item => !item.id || parent && !item.object)} />
      : <RelationControl {...option} value={selected[0] ?? null}
          replaceDraftValue={(mode === 'createMember' || mode === 'create') && !row.relationAccess?.[name] &&
            !!binding.id && !!row.values[binding.id]}
          onValueChange={item => change(item ? [item] : [])} />
  }
  return <RelationNavigation onOpen={onOpen}>{content}</RelationNavigation>
}

export function RelationNavigation({ onOpen, children }: { onOpen?: Props['onOpen']; children: ReactNode }) {
  return <div onClick={event => {
    if (!onOpen || event.defaultPrevented || event.button || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey ||
        !(event.target instanceof Element)) return
    const anchor = event.target.closest('a')
    if (!anchor) return
    const match = /^\/crm\/([A-Z][A-Za-z0-9]*)\/record\/([a-f0-9-]+)$/i.exec(anchor.pathname)
    if (match) { event.preventDefault(); onOpen(match[1], match[2]) }
  }}>{children}</div>
}

// Membership comes from the source card. Only visible, navigable members
// may supply more columns. Never reconstruct IDs from labels or array order.
function RelationTable({ source: props, values, pick, remove, polymorphic, creations, reorder }: Parameters<RelationTableSlot>[0] & {
  source: Props
  polymorphic?: Parameters<typeof RelationObjectSelect>[0]['config']
}) {
  const { field, dark, control, onOpen, csrfToken, relatedDrafts, onEditMember } = props
  const editor = useRecordEditor()
  const { t, locale } = useInputLabels()
  const subject = useSubject()
  const display = useFieldDisplay()
  const [expanded, expand] = useState(false)
  const [selected, select] = useState<RelationMode>('table')
  const labels = useLabels(dark)
  const [filter, choose] = useState('')
  const create = creationChoice(creations, filter)
  const [window, show] = useState<TableWindow>()
  const object = polymorphic ? filter : field.targets?.[0] ?? ''
  const source = useQuery({ ...schemaQuery(subject, object, locale), enabled: !!object })
  const schema = useMemo(() => !source.isError && object && source.data ? taskFieldSchema(source.data, {}) : undefined,
    [source.isError, object, source.data])
  const table = props.tables?.[object]
  const drafts = new Map(relatedDrafts?.filter(row => row.object === object).map(row => [row.id, row]))
  const version = props.mode === 'saved' ? editor?.snapshot?.version : undefined
  const membersOf = version ? { object: props.row.object, id: props.row.id, version, field: props.name } : undefined
  const groups = expanded && schema ? boardFields(schema) : []
  const modes: RelationMode[] = expanded && membersOf && subject && schema ? relationModes(table).filter(mode =>
    mode === 'table' || (mode === 'kanban' ? groups.length > 0 : schema.views?.calendarEnabled !== false)) : ['table']
  const mode = modes.includes(selected) ? selected : modes[0]
  const showTable = mode === 'table'
  const personal = !!subject && showTable && !props.onTableChange && !props.relationSection?.edit
  const preference = useRelationPreference(personal ? props.relationScope : undefined, props.name, object, expanded,
    personal ? table?.preference : undefined)
  const workspace = useQuery({ ...workspaceQuery(subject), enabled: !!preference || !showTable })
  const catalog = useQuery({ ...catalogQuery(subject, locale), enabled: mode === 'kanban', refetchOnMount: false })
  // An unfiltered polymorphic table has no single object color. Keep the
  // resolved color out of the layout so a catalog refresh updates old cards.
  const target = filter || (field.targets?.length === 1 ? field.targets[0] : undefined)
  const catalogItem = catalog.data?.items.find(entry => entry.object === target)
  const snapshot = workspace.isError ? undefined : workspace.data
  const shared = snapshot?.workspace.values['recordViews.' + object]
  const tabs = !showTable ? publishedViewSettings.safeParse(shared).data?.tabs : undefined
  const settings = preference && snapshot
    ? personalRelationTable(table ?? {}, snapshot.personal.values[preference], expanded) : table
  const selection = useRelationColumns(showTable ? schema : undefined, settings, expanded)
  const view = useRelationSelection({ schema, dark, csrfToken, table, membersOf, expanded, showTable, end: window?.end,
    members: polymorphic && filter ? values.filter(value => value.object === filter) : values })
  const editing = version && selection?.columns.some(key => editableColumn(selection.fields[key]))
  const totals = table?.totals
  const measureCount = !version && schema ? tableMeasures(schema, selection?.columns ?? [], totals).length : 0
  const summarizeDraft = measureCount > 0 && measureCount <= maxTableMeasures
  const projection = !version && !!selection?.columns.length || editing || selection?.columns.some(key => key !== schema?.titleField)
  const visible = projection && window && !selection?.loading ? view.rows.slice(window.start, window.end) : []
  // Explicitly restricted references have no ID. Raw draft IDs grant no
  // navigation and require an independent read of the displayed fields.
  const members = summarizeDraft ? view.rows : visible
  const ids = [...new Set(members.flatMap(item => item.id && !drafts.has(item.id) ? [item.id] : []))]
  const edit = useRelationCell({ schema, dark, csrfToken, visible: ids, editable: !!editing,
    draftFields: !version && selection ? displayProjection(selection.columns, schema).fields : undefined,
    members: view.rows, relatedFields: selection?.relatedFields ?? [] })
  const { records, failed } = edit
  const memberIds = new Set(summarizeDraft ? view.rows.map(member => member.id) : [])
  const local = [...memberIds].flatMap(id => {
    if (!id) return []
    const result = records.get(id)
    const row = drafts.get(id) ?? (result?.isSuccess ? result.data : undefined)
    return row && !row.bookingRestricted ? [row] : []
  })
  const draftRows = summarizeDraft && local.length === memberIds.size ? local : undefined
  const unavailable = summarizeDraft && !draftRows && !failed.length && ![...records.values()].some(row => row.isPending)
  const summary = useTableTotals({ draftRows, dark, csrfToken, schema, fields: selection?.columns ?? [], display,
    criteria: view.criteria, totals: (version || draftRows || measureCount > maxTableMeasures) && showTable ? totals : undefined,
    membersOf, memberScope: view.memberScope })
  const action = { ...control.appearance, variant: 'ghost', size: 'sm', tone: 'content' } as const
  const data = view.rows.map((member, index) => ({ member, index }))
  type Row = typeof data[number]
  function move(member: RelationValue, offset: number) {
    const index = values.indexOf(member)
    const other = values[index + offset]
    if (!remove || !reorder || view.sort.length || !member.canOpen || member.removable === false || !other?.canOpen || other.removable === false || filter && other.object !== filter) return
    return <ButtonControl appearance={action} iconOnly leading={offset < 0 ? <IconArrowUp /> : <IconArrowDown />}
      label={labels.i18n._(offset < 0 ? 'builder.moveUp' : 'builder.moveDown') + ' ' + memberLabel(member)}
      onClick={() => {
        const next = [...values]
        next[index] = other
        next[index + offset] = member
        reorder(next)
      }} />
  }
  const titleColumn = selection?.columns.length && schema ? schema.titleField : 'name'
  const columns = selection?.columns.length && schema ? selection.columns.map((id, index) => ({
    id, header: label(id, selection.fields[id]), enableSorting: !!version && !edit.active && view.sortable.has(id),
    accessorFn: ({ member }: Row) => {
      if (!member.id || version && !member.canOpen) return id === schema.titleField ||
        index === 0 && !selection.columns.includes(schema.titleField ?? '') ? member.label : ''
      const result = records.get(member.id)
      const row = drafts.get(member.id) ?? (!result?.isError && result?.data)
      if (row && row.ruleStates?.[id]?.visible === false) return ''
      if (id === schema.titleField && member.canOpen && (!drafts.has(member.id) || props.pinnedMember?.id === member.id)) return member.label
      if (!row) return result?.isError ? '' : '…'
      return display(selection.fields[id], displayValues(row, id, selection.fields[id]), id)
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
  function close() {
    if (edit.active) return
    select('table')
    expand(false)
  }
  function open(id: string) {
    if (onOpen) {
      close()
      onOpen(object, id)
    }
  }
  function expandedView() {
    if (!schema || !membersOf) return null
    if (workspace.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
    const common = { dark, csrfToken, schema, open, membersOf, criteria: view.criteria, order: view.order }
    const group = tabs?.board?.groupBy ?? schema.views?.kanbanField ?? schema.pipelines?.[0]?.field ?? groups[0]
    if (mode === 'kanban' && groups.includes(group)) {
      return <Board {...common} editCatalog={canEditMetadata(snapshot, 'catalogs')} item={catalogItem}
        options={{ ...tabs?.board, groupBy: group, extra: table?.boardFields, boardOrder: view.order?.length ? 'automatic' : tabs?.board?.boardOrder }} />
    }
    if (mode === 'calendar' && (tabs?.calendar?.calendar || schema.views?.scheduleStartField && defaultMapping(schema))) {
      return <Calendar {...common} options={{ ...tabs?.calendar, extra: table?.calendarFields }} />
    }
    return <Alert dark={dark} tone="warning" title={t('relationLoadFailed')} />
  }
  const section = !expanded && props.relationSection?.title ? props.relationSection : undefined
  const count = view.pending ? '…' : view.count
  const counter = expanded ? count : <RelationTableCount count={count} dark={dark}
    expandLabel={t('expandRelation') + ' ' + control.label} disabled={edit.active} onExpand={() => expand(true)} />
  const heading = <div className="flex min-w-0 flex-wrap items-center gap-1 pe-1.25">
    {!section && (expanded || !props.hideLabel) && <strong data-field-caption="" className="relative truncate">{control.label}</strong>}
    {!section && <span className="me-auto text-sm text-muted">{showTable && counter}</span>}
    {!expanded && !section && props.relationSection?.edit?.menu}
    {modes.length > 1 && modes.map(key => <ButtonControl key={key} label={labels.t(key === 'kanban' ? 'board' : key)} disabled={edit.active}
      appearance={mode === key ? labels.primary : labels.action} aria-pressed={mode === key} onClick={() => select(key)} />)}
    {!edit.active && view.commands}
    {edit.cancelButton}
    {!edit.active && polymorphic && <RelationObjectSelect config={polymorphic} value={filter} appearance={action} onChange={key => { select('table'); choose(key) }} />}
    {!edit.active && pick && <RelationTableActions appearance={action} expanded={expanded} pick={pick}
      create={create && { pending: create.pending, open: () => { close(); create.open('') } }}
      attachLabel={t('attachRelation')} createLabel={t('create')} moreLabel={t('relationActions')} />}
    {!edit.active && schema && showTable && expanded && props.onTableChange &&
      <RelationTableMenu dark={dark} csrfToken={csrfToken} schema={schema} expanded settings={table}
        change={next => props.onTableChange?.(object, next)} />}
    {!edit.active && schema && preference && subject &&
      <PersonalRelationMenu key={preference} subject={subject} preference={preference} dark={dark}
        csrfToken={csrfToken} schema={schema} expanded={expanded} settings={table} />}
    {expanded && <ButtonControl appearance={action} iconOnly leading={<IconX />}
      disabled={edit.active} label={t('close')} onClick={close} />}
  </div>
  const content = <>
    {!section && heading}
    {!edit.active && view.controls}
    {edit.error}
    {summary.error}
    {unavailable && <span className="text-sm text-muted">{t('draftTotals')}</span>}
    {(!!object && source.isError || selection?.failed || view.failed || failed.length > 0) && <>
      <Alert dark={dark} tone="warning" title={t('relationLoadFailed')} />
      <ButtonControl appearance={action} label={t('retryRelation')} onClick={() => {
        if (source.isError) void source.refetch()
        if (selection?.failed) selection.retry()
        if (view.failed) void view.retry()
        for (const result of failed) void result.refetch()
      }} />
    </>}
    {!showTable && <div className="flex h-[75vh] min-h-0 min-w-0 flex-col">
      <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>{expandedView()}</Suspense>
    </div>}
    {showTable && <div data-related-table="" className="min-w-0 overflow-clip rounded-b-lg">
      <RecordTable label={control.label} emptyLabel={view.pending ? <ShellLoading>{t('loading')}</ShellLoading> : t('empty')} data={data} columns={columns}
        sort={view.sort} onSortChange={view.orderBy}
        footer={summary.footer}
        renderCell={({ member }, column, value) => {
          const key = member.object ?? object
          const id = member.id
          if (column !== titleColumn || edit.active || !key || !id || !member.canOpen ||
            records.get(id)?.data?.ruleStates?.[column]?.visible === false) return edit.cell(member, column, value)
          // A child draft belongs to this card and has no record URL yet.
          if (relatedDrafts?.some(item => item.id === id && item.object === key)) {
            if (!props.editable || !onEditMember || props.pinnedMember?.id === id || drafts.get(id)?.ruleStates?.[column]?.visible === false) return value
            return <>{move(member, -1)}{move(member, 1)}<Button className={textClasses('link', 'sm')}
              onClick={member.editDraft ?? (() => schema?.object === key ? onEditMember(schema, id) : choose(key))}>{value}</Button></>
          }
          return <>{move(member, -1)}{move(member, 1)}{edit.cell(member, column, onOpen
            ? <RecordTitleLink href={'/crm/' + key + '/record/' + id} onOpen={() => onOpen(key, id)}>{value}</RecordTitleLink>
            : value)}</>
        }}
        rowId={({ member, index }) => member.id ? (member.object ?? object) + '/' + member.id : String(index)}
        virtual={{ height: expanded ? Math.round(globalThis.innerHeight * 0.75) : (summary.footer ? 81 : 40) + Math.min(Math.max(1, data.length), 5) * 41,
          columnWidth: 180, columnLayout, onWindowChange: show, criteria: object }}
        rowActions={remove ? {
          label: t('relationActions'), floating: true,
          render: ({ member }) => !edit.active && member.id && member.canOpen && member.removable !== false &&
            <RowActionMenu label={t('relationActions') + ' · ' + memberLabel(member)} items={[
              { id: 'unlink', label: t('unlink'), icon: <IconUnlink />, onClick: () => remove(member) },
            ]} />,
        } : undefined} />
    </div>}
  </>
  if (expanded) return <Modal open onClose={close} title={control.label}>
    <div className={`@container w-[94vw] max-w-full min-w-0 gap-1 ${mode === 'kanban' ? 'flex min-h-0 flex-col' : 'grid grid-cols-1'}`}>{content}</div>
  </Modal>
  const panel = <div className="@container group/card-section grid min-w-0 grid-cols-1 gap-1">{content}</div>
  return section ? <CardSection {...section} color={section.color ?? catalogItem?.color}
    dark={dark} count={counter} actions={heading}>{panel}</CardSection> : panel
}
