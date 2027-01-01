import { displayAttributes, displayProjection, displayValues, projectionKeys } from './display-path'
import { hashKey, useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { IconLayoutSidebarRight, IconTrash } from '@tabler/icons-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { z } from 'zod'
import { useWorkspaceState, useWorkspaceStorage } from './workspace-state'
import { recordAvatar } from '../record-images'
import { useLiveRecords, type LiveQuery, type LiveRecords } from '../record-live'
import { createRecordPatcher, page as recordPage, RecordRequestError, request, type RecordRow } from '../records'
import { relationBinding } from '../relations'
import { moveVisibleRecord } from '../ui/records/SortableRecords'
import { ButtonControl } from '../ui/ActionControls'
import { RowActionMenu, type Command } from '../ui/ActionMenu'
import { ControlAvatar } from '../ui/ControlAvatar'
import { Alert } from '../ui/feedback/Feedback'
import { defaultAppearance } from '../ui/control-appearance'
import { CheckboxControl } from '../ui/ValueControls'
import { GalleryCard, RecordGrid } from '../ui/records/RecordCard'
import type { LineLayout } from '../ui/records/RecordLine'
import { RecordList as List } from '../ui/records/RecordList'
import { LiveRecordTable } from '../ui/records/LiveRecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { maxPageOffset, tablePageSize, tablePageSizes } from '../ui/records/TablePagination'
import { RecordTitleLink, type RowActions } from '../ui/records/RecordTable'
import type { ColumnLayout } from '../ui/records/table-window'
import type { ListPosition } from './local-search'
import { type Criteria, titleKey } from './board-model'
import { useTableCell } from './useTableCell'
import { useTableTotals } from './useTableTotals'
import type { galleryImage, ViewSettings } from './record-view-settings'
import { quiet, useCapabilityQueries, useLabels, type Screen } from './runtime'
import { listAccessLost, ListViewport } from './ListViewport'
import { usePageRights } from './page-rights'
import { CompactTags, ListLine, RecordPriority, useListGrouping } from './ListLine'
import { useTaskEditor } from './TaskEditor'
import { ViewError } from './ViewError'
import { TableSurface } from './PendingRecordList'
import { taskLineCompletion, useTaskToggle } from './task-completion'
import { TaskTransitionAlert } from './TaskTransitionAlert'
import { Lifecycle } from './Trash'
import type { useIdentityActions } from './Identity'
import { useFieldDisplay } from './field-display'
import { label, priorityKey } from './schema'
import type { ColorPlan } from './record-colors'

export type RowMode = 'table' | 'list' | 'gallery'
// An explicit selection keeps the versions reviewed by the user. Across
// live windows the server freezes the filtered set when a bulk action opens.
export type CheckedRows = { all?: false; items: Map<string, number> } | { all: true; excluded: Set<string> }
export type Appearance = {
  layout: LineLayout
  image?: ReturnType<typeof galleryImage>
  imagePending?: boolean
  format: 'portrait' | 'square'
  lines: 'oneLine' | 'twoLines' | 'fourLines'
}
export const initialAppearance: Appearance = { layout: 'twoLines', format: 'portrait', lines: 'oneLine' }

type Source = Screen & Appearance & {
  viewKey: string
  scroll?: ListPosition
  galleryPanel?: { open: boolean; width: number }
  openRecordId?: string
  listPane?: RefObject<HTMLElement | null>
  pageKey?: string
  onVisibleOrder?: (ids: string[], versions?: number[]) => void
  mode: RowMode
  fields: string[]
  columnLayout: ColumnLayout
  totals?: ViewSettings['totals']
  directory?: ReturnType<typeof useIdentityActions>['commands']
  rowCommands?: (id: string) => Command[]
  canDelete?: boolean
  canUpdate?: boolean
  listGroupBy?: ViewSettings['listGroupBy']
  listGroupSum?: ViewSettings['listGroupSum']
  rowOrder?: string[]
  reorderRows?: (ids: string[]) => void
  reloadRows: () => void
  decoration?: ColorPlan
  locked?: boolean
  applyColumns: (fields: string[], styles: ColumnLayout) => void
  parentField?: string
  label: string
  criteria: Criteria
  order: LiveQuery['sort']
  sort: (order: LiveQuery['sort']) => void
  open: (id: string) => void
  checked?: CheckedRows
  check: (next: CheckedRows) => void
  status: (value: LiveRecords['status']) => void
  refresh: () => void
}

type Props = Source & { display: ReturnType<typeof useFieldDisplay> }

function value({ schema, display }: Props, row: RecordRow, field: string) {
  return row.ruleStates?.[field]?.visible === false ? '' : display(schema.fields[field], displayValues(row, field, schema.fields[field]), field)
}

function headline(props: Props, row: RecordRow) {
  const { schema, fields } = props
  const title = titleKey(schema)
  if (props.mode === 'list') return { key: title ?? '', title: title && value(props, row, title) || row.id }
  const key = title && fields.includes(title) ? title : fields[0]
  return { key, title: key && value(props, row, key) || row.id }
}

function isSelected({ checked }: Props, row: RecordRow) {
  return checked?.all ? !checked.excluded.has(row.id) : !!checked?.items.has(row.id)
}

function selection(props: Props, row: RecordRow, title: string) {
  const { checked, check, dark } = props
  if (!checked && props.mode !== 'table') return
  return {
    dark, label: title, checked: isSelected(props, row),
    disabled: checked?.all && checked.excluded.size >= 200 && !checked.excluded.has(row.id),
    onChange: (enabled: boolean) => {
      if (checked?.all) {
        const excluded = new Set(checked.excluded)
        if (enabled) excluded.delete(row.id)
        else excluded.add(row.id)
        check({ all: true, excluded })
        return
      }
      const next = new Map(checked?.items)
      if (enabled) next.set(row.id, row.version)
      else next.delete(row.id)
      check({ items: next })
    },
  }
}

function checkbox(props: Props, row: RecordRow, title: string, pending = false) {
  const pick = selection(props, row, title)
  if (!pick) return
  return <div className="relative z-1 flex w-control-md max-w-full shrink-0 justify-center">
    <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark: props.dark }} label={title} checked={pick.checked} disabled={pending || pick.disabled}
      onCheckedChange={pick.onChange}>{false}</CheckboxControl>
  </div>
}

function selectAll({ checked, check, dark }: Props, label: string, rows: RecordRow[], total: number, pending: boolean) {
  const complete = rows.length === total
  const all = checked?.all ? !checked.excluded.size : !!total && complete && rows.every(row => checked?.items.has(row.id))
  const some = checked?.all || !!checked?.items.size
  return <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark }} label={label}
    disabled={pending || !total} checked={all} indeterminate={!all && some}
    onCheckedChange={enabled => {
      if (enabled && !complete) return check({ all: true, excluded: new Set() })
      const items = new Map<string, number>()
      if (enabled) {
        const previous = checked?.all ? undefined : checked?.items
        for (const row of rows) items.set(row.id, previous?.get(row.id) ?? row.version)
      }
      check({ items })
    }}>{false}</CheckboxControl>
}

const rowId = (row: RecordRow) => row.id

type ListPart = z.infer<typeof recordPage>

function ContinuousList({ source, live, query }: { source: Props; live: LiveRecords; query: LiveQuery }) {
  const { schema, csrfToken } = source
  const first = useMemo<ListPart>(() => ({ items: live.rows, nextCursor: live.nextCursor }), [live])
  // The socket supplies the first page. On a live update rebuild the loaded
  // chain from that snapshot and commit it together, even if its boundary moved.
  const instance = useId()
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'list', schema.object, instance, query], initialPageParam: '',
    initialData: { pages: [first], pageParams: [''] }, refetchOnMount: false,
    queryFn: async ({ pageParam: cursor, signal }): Promise<ListPart> => {
      if (!cursor) return first
      const body = { ...query, cursor, includeRuleStates: true }
      const page = recordPage.parse(await request('records/' + schema.object + '/query', { method: 'POST', body, csrfToken }, signal))
      if (page.nextCursor === cursor) throw new RecordRequestError(409)
      return page
    },
    getNextPageParam: (page, _, _cursor, cursors) =>
      page.nextCursor && !cursors.includes(page.nextCursor) ? page.nextCursor : undefined,
  })
  const denied = listAccessLost(result.error)
  const previous = useRef(live)
  useEffect(() => {
    if (denied) {
      source.status('revoked')
      source.onVisibleOrder?.([])
      return
    }
    if (previous.current === live) return
    previous.current = live
    void result.refetch()
  }, [live, result.refetch, denied, source.status, source.onVisibleOrder])
  // Apply a standalone live page synchronously, including visibility changes.
  const pages = useMemo(() => result.data.pages.length > 1 && first.nextCursor ? result.data.pages : [first],
    [result.data.pages, first])
  const rows = useMemo(() => {
    const byId = new Map<string, RecordRow>()
    for (const page of pages) for (const row of page.items) byId.set(row.id, row)
    return [...byId.values()]
  }, [pages])
  if (denied) return <ViewError dark={source.dark} error={result.error} retry={source.reloadRows} />
  const more = result.isRefetchError ? () => void result.refetch()
    : result.hasNextPage ? () => void result.fetchNextPage({ cancelRefetch: false }) : undefined
  return <ListViewport dark={source.dark} pages={pages.length} loading={result.isFetching} more={more} error={result.error}
    scroll={source.scroll} criteria={hashKey(['list', query])}>
    <LoadedList source={source} rows={rows} pages={pages} />
  </ListViewport>
}

function LoadedList({ source, rows, pages }: { source: Props; rows: readonly RecordRow[]; pages: ListPart[] }) {
  const { action, t, problem, i18n } = useLabels(source.dark)
  const editor = useTaskEditor(source)
  const { schema, parentField: key, rowOrder, reorderRows, csrfToken } = source
  const field = key && schema.fields[key]
  const binding = key && field && (field.relation === 'one' || field.relation === 'parent')
    ? relationBinding(key, { ...field, relation: field.relation }) : undefined
  const data = useMemo(() => {
    if (!rowOrder) return rows
    const rank = new Map(rowOrder.map((id, index) => [id, index]))
    return [...rows].sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size))
  }, [rows, rowOrder])
  const check = !!(reorderRows && binding?.editable && source.canUpdate)
  const tags = schema.tagField
  const tagEdit = tags && source.fields.includes(tags) && schema.fields[tags]?.update
  const needGrants = check || source.canUpdate && (schema.object === 'Task' || tagEdit)
  const { rights, grants, access: rowAccess } = usePageRights(needGrants ? schema : undefined, pages, csrfToken)
  const failed = rights.find(page => page.isError)
  const toggle = useTaskToggle({ schema, csrfToken, show: editor.show, conflict: source.reloadRows,
    current: id => ({ row: rows.find(row => row.id === id), grant: grants.get(id) }) })
  const move = useMutation({
    ...quiet,
    mutationFn: async ({ row, parent }: { row: RecordRow; parent?: RecordRow; order?: string[] }) => {
      if (!binding?.id) throw new Error()
      const patch = createRecordPatcher({ object: schema.object, id: row.id, version: row.version, csrfToken })
      await patch({ [binding.id]: parent?.id ?? null,
        ...(binding.parent && binding.type && { [binding.type]: parent ? schema.object : null }) })
    },
    onSuccess: (_, { order }) => { if (order) reorderRows?.(order) },
  })
  function parentId(row: RecordRow) {
    if (!binding?.id || !key || !row.relationAccess?.[key]?.canOpen || row.ruleStates?.[key]?.visible === false) return
    if (binding.parent && (!binding.type || row.values[binding.type] !== schema.object)) return
    const value = row.values[binding.id]
    return typeof value === 'string' ? value : undefined
  }
  function canMove(row: RecordRow) {
    if (!binding?.id || !key || !check || move.isPending || failed) return false
    const rule = row.ruleStates?.[key]
    // Never detach an inaccessible or unloaded parent by treating it as a root.
    if (rule?.visible === false || rule?.editable === false || !Object.hasOwn(row.values, binding.id) ||
      row.values[binding.id] != null && !rows.some(item => item.id === parentId(row))) return false
    const grant = grants.get(row.id)
    return grant?.version === row.version && grant.actions.includes('update') && grant.actions.includes('relate')
  }
  function reorder(row: RecordRow, visible: readonly RecordRow[], index: number, parent?: RecordRow) {
    const next = moveVisibleRecord(data, row.id, visible.map(rowId), index, rowId)
    if (binding && parentId(row) !== parent?.id) {
      if (!canMove(row) || parent && !rows.includes(parent)) return
      move.mutate({ row, parent, order: next !== data ? next.map(rowId) : undefined })
    } else if (next !== data) reorderRows?.(next.map(rowId))
  }
  const grouping = useListGrouping(source.dark, schema, source, !!pages.at(-1)?.nextCursor)
  const hierarchy = binding && {
    parentId, countLabel: t('children'), expandAllLabel: t(grouping ? 'expandBranches' : 'expandAll'),
    collapseAllLabel: t(grouping ? 'collapseBranches' : 'collapseAll'),
    toggleLabel: (row: RecordRow, expanded: boolean) => t(expanded ? 'collapseBranch' : 'expandBranch') + ' ' + headline(source, row).title,
  }
  const open = (row: RecordRow) => source.open(row.id)
  const list = { label: source.label, workspace: true, emptyLabel: t('empty'),
    grouping,
    data: schema.object === 'Task' && toggle.pending.size ? data.map(toggle.project) : data,
    rowId, onVisibleOrder: source.onVisibleOrder, onRowOpen: open,
    children: (row: RecordRow, branch?: ReactNode) => {
      const title = headline(source, row).title
      const grant = grants.get(row.id)?.version === row.version ? grants.get(row.id) : undefined
      const access = schema.object === 'Task' && toggle.pending.has(row.id) ? 'checking' : rowAccess(row)
      const completion = schema.object === 'Task' ? taskLineCompletion(schema, row, grant, {
        dark: source.dark, toggle: toggle.toggle, pending: toggle.pending.has(row.id), busy: editor.busy || access === 'checking', text: key => i18n._('tasks.' + key),
      }) : undefined
      return <ListLine row={row} schema={schema} csrfToken={csrfToken} access={access}
        dark={source.dark} title={title} layout="twoLines"
        selection={selection(source, row, title)} completion={completion} branch={branch} onOpen={() => open(row)} />
    },
  }
  const error = move.error ?? failed?.error
  return <>
    {!!error && <Alert dark={source.dark} tone="error" title={problem(error)} dismiss={false}
      description={<ButtonControl label={t('reload')} appearance={action} onClick={() => {
        if (move.isError) source.reloadRows()
        else for (const page of rights) if (page.isError) void page.refetch()
      }} />} />}
    {editor.content}
    {toggle.failure && <TaskTransitionAlert {...toggle.failure} dark={source.dark} csrfToken={csrfToken} open={source.open} />}
    {!reorderRows || hierarchy && !check ? <List {...list} readOnly hierarchy={hierarchy} /> :
      <List {...list} moveLabel={row => t('moveRecord') + ' ' + headline(source, row).title} onReorder={reorder}
        hierarchy={hierarchy && { ...hierarchy, canMove, rootLabel: t('moveToRoot') }} />}
  </>
}

const pageStarts = z.array(z.int().nonnegative().max(maxPageOffset)).min(1)
  .refine(starts => starts.every((n, i) => i ? n > starts[i - 1] : n === 0))

// A temporary result can end before the requested page size. Keep its
// actual boundaries beside the viewport in memory, never in storage.
function temporaryPages({ mode, criteria, order, scroll, pageKey }: Props, size?: number) {
  const signature = hashKey([mode, criteria, order, size])
  return {
    initial: !pageKey && scroll?.pages?.criteria === signature ? scroll.pages.starts : undefined,
    remember(starts: number[]) {
      if (scroll) scroll.pages = !pageKey && starts.length > 1 ? { criteria: signature, starts } : undefined
    },
  }
}

function usePageMemory(props: Props) {
  const { mode, schema, pageKey } = props
  const temporary = temporaryPages(props)
  const storage = useWorkspaceStorage()
  const name = 'pages.' + schema.object + '.' + mode + '.' + pageKey
  const initialPages = useMemo(() => mode === 'gallery' && pageKey ? storage.read(name, pageStarts) : undefined,
    [mode, storage, name, pageKey])
  function onPagesChange(starts: number[]) {
    temporary.remember(starts)
    if (pageKey) storage.write(name, starts.length > 1 ? starts : undefined)
  }
  return { initialPages: temporary.initial ?? initialPages, onPagesChange }
}

function liveFailure({ dark, reloadRows }: Props, live: LiveRecords) {
  if (live.status === 'revoked' || live.status === 'invalid' || live.status === 'resync' || live.error !== undefined) {
    return <ViewError dark={dark} error={live.error} denied={live.status === 'revoked' && !live.error}
      retry={live.retry ?? reloadRows} busy={live.status === 'reconnecting' && !live.retry} />
  }
}

function Page(props: Props) {
  const { mode, csrfToken, schema, fields, image, imagePending, format, criteria, order, open, status, refresh } = props
  const { action, t } = useLabels(props.dark)
  const parent = mode === 'list' && props.parentField || undefined
  // Live visibility rules are evaluated only for projected fields. Both the
  // parent link and the image can be needed without being visible text.
  const projection = [...fields, ...parent ? [parent] : [], ...image ? [image.field] : []]
  const query = { ...criteria, ...displayProjection(projection, schema),
    sort: order, limit: 50, includeAvatar: image?.mode === 'avatar', includeCover: image?.mode === 'cover' }
  const { initialPages, onPagesChange } = usePageMemory(props)
  // Keep the list subscription until the gallery's image projection is known.
  // A fresh tab waits for the layout before opening its first live window.
  const [history, setHistory] = useState({ key: imagePending ? null : query, watch: mode === 'list',
    offsets: mode === 'gallery' ? initialPages ?? [0] : [0] })
  const key = imagePending ? history.key : query
  const signature = hashKey([key])
  const changed = signature !== hashKey([history.key])
  // Gallery can reuse an identical first page, including its subscription.
  // Its offset navigation is independent from List's cursor chain.
  const watch = mode === 'list' || !changed && history.watch
  const offsets = history.key && changed || mode === 'list' && history.offsets.length > 1 ? [0] : history.offsets
  if (changed || watch !== history.watch || offsets !== history.offsets) setHistory({ key, offsets, watch })
  const offset = offsets.at(-1)!
  const request: LiveQuery | null = key && { ...key, offset, watchContinuation: watch && !offset || undefined }
  const live = useLiveRecords(request && { object: schema.object, csrfToken, query: request,
    onReset: reason => { if (reason !== 'invalid') refresh() } })
  // A new query can leave the old live snapshot available until its replacement arrives.
  const current = imagePending || live.status === 'ready' && hashKey([live.query]) !== hashKey([request]) ? 'connecting' : live.status
  useLayoutEffect(() => {
    if (current !== 'ready' || mode === 'list') return
    if (offset && !live.rows.length) setHistory({ key, watch: false, offsets: [0] })
    else onPagesChange(offsets)
  }, [signature, current, offsets, live.rows.length, props.pageKey])
  useEffect(() => { status(current) }, [current, status, mode])
  useLayoutEffect(() => {
    if (current !== 'ready' || !live.rows.length) props.onVisibleOrder?.([])
    else if (mode === 'gallery') props.onVisibleOrder?.(live.rows.map(row => row.id))
  }, [current, mode, props.onVisibleOrder, live.rows])
  if (current !== 'ready') return liveFailure(props, live) ?? <ShellLoading foreground>{t('loading')}</ShellLoading>
  if (mode === 'list') return <ContinuousList key={signature} source={props} live={live} query={query} />
  return <>
    <div key={offset} className="min-h-0 flex-1 overflow-auto">
      {!live.rows.length ? <p role="status" className="py-6 text-center text-muted">{t('empty')}</p> :
        <RecordGrid label={props.label} panel={props.galleryPanel}>
          {live.rows.map(row => {
            const { key, title } = headline(props, row)
            const avatar = image && row.ruleStates?.[image.field]?.visible !== false
              ? recordAvatar(title, row[image.mode]) : undefined
            // Reserve the same title width in both modes. Center the full checkbox
            // hit target on the first line without letting it stretch the heading.
            const selectionSlot = <div className="flex h-control-xs w-control-md shrink-0 items-center">
              {checkbox(props, row, title)}
            </div>
            return <GalleryCard key={row.id} title={title} mode={image?.mode} coverFormat={format}
              current={row.id === props.openRecordId} onOpen={() => open(row.id)} action={selectionSlot}
              image={avatar && <ControlAvatar className="size-full aspect-auto! rounded-none! text-(color:--shell-avatar)" avatar={avatar} />}
              fields={fields.filter(name => name !== key && row.ruleStates?.[name]?.visible !== false).map(name => ({
                key: name, label: label(name, schema.fields[name]), value: value(props, row, name),
              }))} />
          })}
        </RecordGrid>}
    </div>
    {(offset > 0 || live.nextCursor) && <div className="flex items-center justify-between gap-2">
      <ButtonControl label={t('back')} appearance={action} disabled={!offset}
        onClick={() => setHistory({ key, watch: false, offsets: offsets.slice(0, -1) })} />
      <ButtonControl label={t('forward')} appearance={action} disabled={!live.nextCursor || !live.rows.length}
        onClick={() => setHistory({ key, watch: false, offsets: [...offsets, offset + live.rows.length] })} />
    </div>}
  </>
}

type MenuTarget = { id: string; version: number }

function useRowActions(props: Props) {
  const { i18n, t, problem } = useLabels(props.dark)
  const [visible, setVisible] = useState<MenuTarget[]>([])
  const [remove, confirm] = useState<RecordRow>()
  const { onVisibleOrder } = props
  const enabled = !!(props.directory || props.canDelete || props.rowCommands)
  const observe = useCallback((ids: string[], versions?: number[]) => {
    onVisibleOrder?.(ids, versions)
    if (!enabled) return
    setVisible(previous => {
      if (previous.length === ids.length && previous.every((row, i) => row.id === ids[i] && row.version === versions?.[i])) return previous
      return versions ? ids.map((id, i) => ({ id, version: versions[i] })) : []
    })
  }, [enabled, onVisibleOrder])
  // The server resolves actions for the visible page in batches. Never reuse
  // an earlier row version while the next batch is loading.
  const queries = useCapabilityQueries(enabled ? props.schema : undefined, visible, props.csrfToken)
  const results = new Map(visible.map((row, i) => [row.id, { version: row.version, query: queries[i] }]))
  const label = t('recordActions')
  const rowActions: RowActions<RecordRow> | undefined = enabled ? {
    label, floating: true,
    render(row) {
      const { id, version } = row
      const name = label + ' · ' + headline(props, row).title
      const result = results.get(id)
      const rights = result?.version === version ? result.query : undefined
      const loading = !rights || rights.isFetching || rights.isPending
      const grant = !loading && !rights.isError && rights.data?.find(entry => entry.id === id)
      const allowed = grant && grant.version === version && grant.actions.includes('read') ? grant.actions : []
      const commands = allowed.length ? props.rowCommands?.(id) ?? [] : []
      if (props.directory && allowed.length) {
        commands.unshift({ id: 'open', label: i18n._('board.open'), icon: <IconLayoutSidebarRight />,
          onClick: () => props.open(id) }, ...props.directory(row))
      }
      if (props.canDelete && allowed.includes('delete')) {
        commands.push({ id: 'delete', label: t('delete'), tone: 'danger', icon: <IconTrash />, onClick: () => confirm(row) })
      }
      if (!loading && !commands.length) {
        const info = rights.isError ? problem(rights.error) :
          grant && grant.version !== version ? t('conflict') : t('noRowActions')
        commands.push({ id: 'empty', label: info, disabled: true, onClick: () => {} })
      }
      return <RowActionMenu label={name} disabled={!!remove} items={commands} pendingLabel={loading ? t('loading') : undefined} />
    },
  } : undefined
  return { rowActions, observe, dialog: remove ? <Lifecycle {...props} row={remove} operation="delete" onDismiss={() => confirm(undefined)}
    done={() => {
      confirm(undefined)
      if (props.checked?.all || !props.checked?.items.has(remove.id)) return
      const remaining = new Map(props.checked.items)
      remaining.delete(remove.id)
      props.check({ items: remaining })
    }} /> : null }
}

const pageSize = z.literal(tablePageSizes)
const tablePosition = z.object({ size: pageSize, starts: pageStarts, order: z.string() })

function Table(props: Props) {
  const { fields, columnLayout, csrfToken, schema, criteria, order, lines, status, refresh, open, sort } = props
  const sortKey = hashKey([order])
  const [position, savePosition] = useWorkspaceState('table.' + schema.object + '.' + props.viewKey, tablePosition,
    () => ({ size: tablePageSize, starts: [0], order: sortKey }))
  const [size, setSize] = useState(position.size)
  const temporary = temporaryPages(props, size)
  // Only persist confirmed pages. Temporary searches and filters share the
  // chosen size, but their offsets are meaningless in the unfiltered view.
  function remember(starts: number[]) {
    temporary.remember(starts)
    if (!props.pageKey) {
      if (size !== position.size) savePosition({ size, starts: [0], order: sortKey })
      return
    }
    if (size !== position.size || position.order !== sortKey ||
      starts.length !== position.starts.length || starts.some((n, i) => n !== position.starts[i])) {
      savePosition({ size, starts, order: sortKey })
    }
  }
  const { t } = useLabels(props.dark)
  const { footer, error } = useTableTotals(props)
  const { rowActions, observe, dialog } = useRowActions(props)
  const cell = useTableCell(props)
  const [height, resize] = useState(0)
  const area = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = area.current!
    // Mount the header before the first paint. ResizeObserver handles subsequent changes.
    resize(element.clientHeight)
    const observer = new ResizeObserver(([entry]) => resize(Math.floor(entry.contentRect.height)))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const title = titleKey(schema)
  const priority = priorityKey(schema)
  const columns = useMemo(() => fields.map(id => {
    const field = schema.fields[id]
    return { id, projection: projectionKeys([id], schema), header: label(id, field), accessorFn: (row: RecordRow) => value(props, row, id),
      attributes: displayAttributes(id, field), sortAttribute: field.attributes.find(attr => attr.sortable)?.key }
  }).sort((a, b) => pinOrder(columnLayout, a.id) - pinOrder(columnLayout, b.id)), [fields, schema, props.display, columnLayout])
  return <TableSurface>
    {error}
    {dialog}
    {cell.error}
    <div className="flex min-h-0 flex-1 flex-col" ref={area}>
      {height > 0 && <LiveRecordTable dark={props.dark} key={JSON.stringify([...fields].sort())} object={schema.object} csrfToken={csrfToken} label={props.label}
        emptyLabel={t('empty')} query={criteria} columns={columns} initialSort={order} onOrderChange={sort} decoration={props.decoration}
        footer={footer} rowActions={rowActions} pageSize={size}
        onPageSizeChange={value => {
          const option = pageSize.safeParse(value)
          if (option.success) setSize(option.data)
        }}
        initialPages={props.pageKey && position.order === sortKey && size === position.size ? position.starts : temporary.initial}
        onPagesChange={remember}
        editCell={props.canUpdate ? (row, id) => id !== title && id !== priority ? cell.activate(row, id) : undefined : undefined}
        renderCell={(row, id, content) => row.ruleStates?.[id]?.visible === false ? content :
          id === schema.tagField ? <CompactTags schema={schema} name={id} row={row} access="denied"
            csrfToken={props.csrfToken} dark={props.dark} /> :
          id === priority ? <RecordPriority raw={row.values[id]} dark={props.dark} field={schema.fields[id]} /> :
          id !== title ? cell.render(row, id, content) :
          <RecordTitleLink href={'/crm/' + schema.object + '/record/' + row.id} onOpen={() => open(row.id)}>
            {value(props, row, id) || row.id}
          </RecordTitleLink>}
        editColumns={{
          resizeLabel: id => t('columnWidth') + ' · ' + label(id, schema.fields[id]),
          resize: props.locked ? undefined : (id, width) => props.applyColumns(fields, {
            ...columnLayout, [id]: { ...columnLayout[id], width },
          }),
          move: (id, target, after) => {
            if (id === target || !fields.includes(id) || !fields.includes(target) ||
              pinOrder(columnLayout, id) !== pinOrder(columnLayout, target)) return
            const next = fields.filter(key => key !== id)
            next.splice(next.indexOf(target) + Number(after), 0, id)
            props.applyColumns(next, columnLayout)
          },
        }}
        lineCount={({ oneLine: 1, twoLines: 2, fourLines: 4 } as const)[lines]}
        viewport={{ height, scroll: props.scroll, columnPane: props.listPane, columnWidth: 320, columnLayout, rowHeight: { oneLine: 41, twoLines: 61, fourLines: 101 }[lines] }}
        onStatusChange={status} onVisibleOrder={observe} renderFailure={live => liveFailure(props, live)}
        isSelected={row => isSelected(props, row)}
        selectRow={(row, pending) => checkbox(props, row, headline(props, row).title, pending)}
        selectAll={(rows, total, pending) => selectAll(props, t('selectAll'), rows, total, pending)}
        onReset={reason => { if (reason !== 'invalid') refresh() }} />}
    </div>
  </TableSurface>
}

function pinOrder(layout: ColumnLayout, id: string) {
  const side = layout[id]?.pinned
  return side === 'left' ? -1 : side === 'right' ? 1 : 0
}

export function RecordListRows(source: Source) {
  useLayoutEffect(() => () => source.onVisibleOrder?.([]), [source.onVisibleOrder])
  const fields = source.mode === 'gallery' ? source.fields.filter(key => source.schema.fields[key].type !== 'image') : source.fields
  const props = { ...source, fields, display: useFieldDisplay() }
  return props.mode === 'table' ? <Table {...props} /> : <Page {...props} />
}
