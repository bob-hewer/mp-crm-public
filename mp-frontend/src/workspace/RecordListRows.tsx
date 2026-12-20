import { displayAttributes, displayProjection, displayValues, projectionKeys } from './display-path'
import { hashKey, useMutation } from '@tanstack/react-query'
import { IconLayoutSidebarRight, IconTrash } from '@tabler/icons-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { z } from 'zod'
import { useWorkspaceState, useWorkspaceStorage } from './workspace-state'
import { recordAvatar } from '../record-images'
import { useLiveRecords, type LiveQuery, type LiveRecords } from '../record-live'
import { createRecordPatcher, RecordRequestError, type RecordRow } from '../records'
import { relationBinding } from '../relations'
import { moveVisibleRecord } from '../ui/records/SortableRecords'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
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
import { quiet, useCapabilities, useLabels, type Screen } from './runtime'
import { ListLine, RecordPriority } from './ListLine'
import { listGrouping } from './list-model'
import { useTaskEditor } from './TaskEditor'
import { TableSurface } from './PendingRecordList'
import { taskLineCompletion, useTaskToggle } from './task-completion'
import { taskIssueText } from './TaskPlanReview'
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
  listFields?: ViewSettings['listFields']
  listGroupBy?: ViewSettings['listGroupBy']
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

function selection(props: Props, row: RecordRow, title: string) {
  const { checked, check, dark } = props
  if (!checked && props.mode !== 'table') return
  return {
    dark, label: title, checked: checked?.all ? !checked.excluded.has(row.id) : !!checked?.items.has(row.id),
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

function ListPage({ source, rows }: { source: Props; rows: readonly RecordRow[] }) {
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
  const tagEdit = source.layout === 'twoLines' && tags && schema.fields[tags]?.update
  const needGrants = check || source.canUpdate && (schema.object === 'Task' || tagEdit)
  const grants = useCapabilities(source, needGrants ? rows.map(rowId) : [], false, rows.map(row => row.version))
  const toggle = useTaskToggle({ schema, csrfToken, show: editor.show, conflict: source.reloadRows,
    current: id => ({ row: rows.find(row => row.id === id), grant: grants.data?.find(entry => entry.id === id) }) })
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
    if (!binding?.id || !key || !check || move.isPending || grants.isError) return false
    const rule = row.ruleStates?.[key]
    // Never detach an inaccessible or off-page parent by treating it as a root.
    if (rule?.visible === false || rule?.editable === false || !Object.hasOwn(row.values, binding.id) ||
      row.values[binding.id] != null && !rows.some(item => item.id === parentId(row))) return false
    return !!grants.data?.some(item => item.id === row.id && item.version === row.version && item.actions.includes('update') && item.actions.includes('relate'))
  }
  function reorder(row: RecordRow, visible: readonly RecordRow[], index: number, parent?: RecordRow) {
    const next = moveVisibleRecord(data, row.id, visible.map(rowId), index, rowId)
    if (binding && parentId(row) !== parent?.id) {
      if (!canMove(row) || parent && !rows.includes(parent)) return
      move.mutate({ row, parent, order: next !== data ? next.map(rowId) : undefined })
    } else if (next !== data) reorderRows?.(next.map(rowId))
  }
  const hierarchy = binding && {
    parentId, countLabel: t('children'), expandAllLabel: t('expandAll'), collapseAllLabel: t('collapseAll'),
    toggleLabel: (row: RecordRow, expanded: boolean) => t(expanded ? 'collapseBranch' : 'expandBranch') + ' ' + headline(source, row).title,
  }
  const groups = listGrouping(schema, source.listGroupBy, i18n._('board.emptyValue'), t('listGroupUnavailable'))
  const open = (row: RecordRow) => source.open(row.id)
  const list = { label: source.label, flushTree: true, emptyLabel: t('empty'),
    grouping: groups && { ...groups, expandAllLabel: t('expandGroups'), collapseAllLabel: t('collapseGroups') },
    data: schema.object === 'Task' && toggle.pending.size ? data.map(toggle.project) : data,
    rowId, onVisibleOrder: source.onVisibleOrder, onRowOpen: open,
    children: (row: RecordRow, branch?: ReactNode) => {
      const title = headline(source, row).title
      const grant = grants.data?.find(item => item.id === row.id && item.version === row.version)
      const checking = grants.isFetching || schema.object === 'Task' && toggle.pending.has(row.id)
      const access = checking ? 'checking' : !grants.isError && grant?.actions.includes('update') ? 'granted' : 'denied'
      const completion = schema.object === 'Task' ? taskLineCompletion(schema, row, grant, {
        dark: source.dark, toggle: toggle.toggle, busy: editor.busy || checking, text: key => i18n._('tasks.' + key),
      }) : undefined
      return <ListLine row={row} schema={schema} csrfToken={csrfToken} access={access} fields={source.listFields} dark={source.dark} title={title} layout={source.layout}
        selection={selection(source, row, title)} completion={completion} branch={branch} onOpen={() => open(row)} />
    },
  }
  const error = move.error ?? grants.error
  return <>
    {!!error && <div className="flex items-center gap-2">
      <Alert dark={source.dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => {
        if (move.isError) source.reloadRows()
        else void grants.refetch()
      }} />
    </div>}
    {editor.content}
    {toggle.error && <Alert dark={source.dark} tone="error" title={toggle.error instanceof RecordRequestError && toggle.error.issues.length
      ? taskIssueText(toggle.error.issues, i18n) : problem(toggle.error)} />}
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
  const initialPages = useMemo(() => pageKey ? storage.read(name, pageStarts) : undefined, [storage, name, pageKey])
  function onPagesChange(starts: number[]) {
    temporary.remember(starts)
    if (pageKey) storage.write(name, starts.length > 1 ? starts : undefined)
  }
  return { initialPages: temporary.initial ?? initialPages, onPagesChange }
}

function Page(props: Props) {
  const { mode, csrfToken, schema, fields, image, imagePending, format, criteria, order, open, status, refresh } = props
  const { action, t } = useLabels(props.dark)
  const parent = mode === 'list' && props.parentField || undefined
  const preview = mode === 'gallery' ? image : undefined
  // Live visibility rules are evaluated only for projected fields. The image
  // receipt itself never appears among the text values of the gallery card.
  const extra = parent ?? preview?.field
  const query = { ...criteria, ...displayProjection(extra && !fields.includes(extra) ? [...fields, extra] : fields, schema),
    sort: order, limit: 50, includeAvatar: preview?.mode === 'avatar', includeCover: preview?.mode === 'cover' }
  const { initialPages, onPagesChange } = usePageMemory(props)
  // Keep the list subscription until the gallery's image projection is known.
  // A fresh tab waits for the layout before opening its first live window.
  const [history, setHistory] = useState({ key: imagePending ? null : query, offsets: initialPages ?? [0] })
  const key = imagePending ? history.key : query
  const signature = hashKey([key])
  const changed = signature !== hashKey([history.key])
  const offsets = history.key && changed ? [0] : history.offsets
  if (changed) setHistory({ key, offsets })
  const offset = offsets.at(-1)!
  const request = key && { ...key, offset }
  const live = useLiveRecords(request && { object: schema.object, csrfToken, query: request,
    onReset: reason => { if (reason !== 'invalid') refresh() } })
  // A new query can leave the old live snapshot available until its replacement arrives.
  const current = imagePending || live.status === 'ready' && hashKey([live.query]) !== hashKey([request]) ? 'connecting' : live.status
  useLayoutEffect(() => {
    if (current !== 'ready') return
    if (offset && !live.rows.length) setHistory({ key, offsets: [0] })
    else onPagesChange(offsets)
  }, [signature, current, offsets, live.rows.length, props.pageKey])
  useEffect(() => { status(current) }, [current, status, mode])
  useLayoutEffect(() => {
    if (current !== 'ready' || !live.rows.length) props.onVisibleOrder?.([])
    else if (mode === 'gallery') props.onVisibleOrder?.(live.rows.map(row => row.id))
  }, [current, mode, props.onVisibleOrder, live.rows])
  if (current !== 'ready') return current === 'connecting' ? <ShellLoading>{t('loading')}</ShellLoading> : null
  return <>
    <div key={offset} className="min-h-0 flex-1 overflow-auto">
      {!live.rows.length ? <p role="status" className="py-6 text-center text-muted">{t('empty')}</p> :
        mode === 'list' ? <ListPage source={props} rows={live.rows} /> : <RecordGrid label={props.label} panel={props.galleryPanel}>
          {live.rows.map(row => {
            const { key, title } = headline(props, row)
            const avatar = preview && row.ruleStates?.[preview.field]?.visible !== false
              ? recordAvatar(title, row[preview.mode]) : undefined
            // Reserve the same title width in both modes. Center the full checkbox
            // hit target on the first line without letting it stretch the heading.
            const selectionSlot = <div className="flex h-control-xs w-control-md shrink-0 items-center">
              {checkbox(props, row, title)}
            </div>
            return <GalleryCard key={row.id} title={title} mode={preview?.mode} coverFormat={format}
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
        onClick={() => setHistory({ key, offsets: offsets.slice(0, -1) })} />
      <ButtonControl label={t('forward')} appearance={action} disabled={!live.nextCursor || !live.rows.length}
        onClick={() => setHistory({ key, offsets: [...offsets, offset + live.rows.length] })} />
    </div>}
  </>
}

type MenuTarget = { id: string; ids: string[] }

// Keep closed menus stable across route changes, including docking a card.
const RowMenu = memo(function RowMenu({ dark, name, disabled, commands, id, page, inspect }: {
  dark: boolean; name: string; disabled: boolean; commands?: Command[]; id: string; page: RecordRow[]
  inspect: React.Dispatch<React.SetStateAction<MenuTarget | undefined>>
}) {
  const { t, action } = useLabels(dark)
  return <ActionMenu label={name} items={commands ?? []} appearance={action} pendingLabel={commands ? undefined : t('loading')}
    placement={{ side: 'right', align: 'start' }}
    trigger={<MoreButton aria-label={name} disabled={disabled} />}
    onOpenChange={open => inspect(current => open ? { id, ids: page.map(item => item.id) } :
      current?.id === id ? undefined : current)} />
})

function useRowActions(props: Props) {
  const { i18n, t, problem } = useLabels(props.dark)
  const [menu, inspect] = useState<MenuTarget>()
  const [remove, confirm] = useState<RecordRow>()
  // Capture a single authorized window at menu open. Scrolling and mounting
  // virtual rows do not subscribe to per-row permission queries.
  const rights = useCapabilities(props, menu?.ids ?? [])
  const label = t('recordActions')
  const rowActions: RowActions<RecordRow> | undefined = props.directory || props.canDelete || props.rowCommands ? {
    label,
    render(row, page) {
      const { id, version } = row
      const name = label + ' · ' + headline(props, row).title
      const loading = menu?.id !== id || rights.isFetching
      const grant = !loading && !rights.isError && rights.data?.find(entry => entry.id === id)
      const allowed = grant && grant.version === version && grant.actions.includes('read') ? grant.actions : []
      const commands = allowed.length ? props.rowCommands?.(id) ?? [] : []
      if (props.directory && allowed.length) {
        commands.unshift({ id: 'open', label: i18n._('board.open'), icon: <IconLayoutSidebarRight />,
          onClick: () => props.open(id) }, ...props.directory(row))
      }
      if (props.canDelete && allowed.includes('delete')) {
        commands.push({ id: 'delete', label: t('delete'), icon: <IconTrash />, onClick: () => confirm(row) })
      }
      if (!loading && !commands.length) {
        const info = rights.isError ? problem(rights.error) :
          grant && grant.version !== version ? t('conflict') : t('noRowActions')
        commands.push({ id: 'empty', label: info, disabled: true, onClick: () => {} })
      }
      return <RowMenu dark={props.dark} name={name} disabled={!!remove} commands={loading ? undefined : commands}
        id={id} page={page} inspect={inspect} />
    },
  } : undefined
  return { rowActions, dialog: remove ? <Lifecycle {...props} row={remove} operation="delete" onDismiss={() => confirm(undefined)}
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
  const { rowActions, dialog } = useRowActions(props)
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
        onStatusChange={status} onVisibleOrder={props.onVisibleOrder}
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
