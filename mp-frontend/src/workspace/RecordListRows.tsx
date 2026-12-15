import { hashKey, useMutation } from '@tanstack/react-query'
import { IconTrash } from '@tabler/icons-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { avatarInitials } from '../record-images'
import { useLiveRecords, type LiveQuery, type LiveRecords } from '../record-live'
import { createRecordPatcher, type RecordRow } from '../records'
import { relationBinding } from '../relations'
import { moveVisibleRecord } from '../ui/records/SortableRecords'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { ControlAvatar } from '../ui/ControlAvatar'
import { Tag } from '../ui/Tag'
import { Alert } from '../ui/feedback/Feedback'
import { defaultAppearance } from '../ui/control-appearance'
import { CheckboxControl } from '../ui/ValueControls'
import { GalleryCard, RecordGrid } from '../ui/records/RecordCard'
import { RecordLine, type LineLayout } from '../ui/records/RecordLine'
import { RecordList as List } from '../ui/records/RecordList'
import { LiveRecordTable } from '../ui/records/LiveRecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { RowActions } from '../ui/records/RecordTable'
import type { ColumnLayout } from '../ui/records/table-window'
import { type Criteria, quantity, titleKey } from './board-model'
import { LoadError, useGroups } from './Boards'
import { usePresentationUpdates } from './presentation'
import { maxTableMeasures, tableMeasures, type ViewSettings } from './record-view-settings'
import { quiet, useCapabilities, useLabels, type Screen } from './runtime'
import { Lifecycle } from './Trash'
import { useFieldDisplay } from './field-display'
import { label } from './schema'
import type { ColorPlan } from './record-colors'

export type RowMode = 'table' | 'list' | 'gallery'
export type Appearance = {
  layout: LineLayout
  image: 'avatar' | 'cover'
  format: 'portrait' | 'square'
  lines: 'oneLine' | 'twoLines' | 'fourLines'
}
export const initialAppearance: Appearance = { layout: 'twoLines', image: 'avatar', format: 'portrait', lines: 'oneLine' }

type Source = Screen & Appearance & {
  onVisibleOrder?: (ids: string[]) => void
  mode: RowMode
  fields: string[]
  columnLayout: ColumnLayout
  totals?: ViewSettings['totals']
  rowCommands?: (id: string) => Command[]
  canDelete?: boolean
  canUpdate?: boolean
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
  checked?: Map<string, number>
  check: (next: Map<string, number>) => void
  status: (value: LiveRecords['status']) => void
  refresh: () => void
}

type Props = Source & { display: ReturnType<typeof useFieldDisplay> }

function value({ schema, display }: Props, row: RecordRow, field: string) {
  return row.ruleStates?.[field]?.visible === false ? '' : display(schema.fields[field], row.values, field)
}

function headline(props: Props, row: RecordRow) {
  const { schema, fields } = props
  const title = titleKey(schema)
  const key = title && fields.includes(title) ? title : fields[0]
  return { key, title: value(props, row, key) || row.id }
}

function selection(props: Props, row: RecordRow, title: string) {
  const { checked, check, dark } = props
  if (!checked) return
  return {
    dark, label: title, checked: checked.has(row.id),
    onChange: (enabled: boolean) => {
      const next = new Map(checked)
      if (enabled) next.set(row.id, row.version)
      else next.delete(row.id)
      check(next)
    },
  }
}

function checkbox(props: Props, row: RecordRow, title: string) {
  const pick = selection(props, row, title)
  if (!pick) return
  return <div className="relative z-1 w-control-md shrink-0">
    <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark: props.dark }} label={title} checked={pick.checked}
      onCheckedChange={pick.onChange}>{false}</CheckboxControl>
  </div>
}

function Line({ row, source, branch }: { row: RecordRow; source: Props; branch?: ReactNode }) {
  const { schema, fields, layout, open, dark } = source
  const { key, title } = headline(source, row)
  const other = fields.filter(name => name !== key && row.ruleStates?.[name]?.visible !== false)
  const take = (matches: (name: string) => boolean) => {
    const index = other.findIndex(matches)
    return index === -1 ? '' : value(source, row, other.splice(index, 1)[0])
  }
  const status = take(key => schema.fields[key].type === 'enum')
  const person = take(key => !!schema.fields[key].relation)
  const amount = take(key => ['currency', 'integer', 'decimal'].includes(schema.fields[key].type))
  const date = take(key => ['date', 'datetime'].includes(schema.fields[key].type))
  const detail = other.map(key => value(source, row, key)).filter(Boolean).join(' · ')
  return <RecordLine title={title} reference={row.id.slice(0, 8)} layout={layout} selection={selection(source, row, title)} branch={branch}
    onOpen={() => open(row.id)} detail={detail} person={person && <span className="truncate">{person}</span>}
    status={status && <Tag shape="badge" label={status} appearance={{ dark, variant: 'soft', tone: 'accent', border: defaultAppearance.border }} />}
    amount={amount} date={date} />
}

const rowId = (row: RecordRow) => row.id

function ListPage({ source, rows }: { source: Props; rows: readonly RecordRow[] }) {
  const { action, t, problem } = useLabels(source.dark)
  const { schema, parentField: key, rowOrder, reorderRows, csrfToken } = source
  const field = key && schema.fields[key]
  const binding = key && field && (field.relation === 'one' || field.relation === 'parent')
    ? relationBinding(key, { ...field, relation: field.relation }) : undefined
  const data = useMemo(() => {
    if (!rowOrder || source.order?.length) return rows
    const rank = new Map(rowOrder.map((id, index) => [id, index]))
    return [...rows].sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size))
  }, [rows, rowOrder, source.order])
  const check = !!(reorderRows && binding?.editable && source.canUpdate)
  const grants = useCapabilities(source, check ? rows.map(rowId) : [], false, rows.map(row => row.version))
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
  const list = { label: source.label, emptyLabel: t('empty'), data, rowId, onVisibleOrder: source.onVisibleOrder,
    children: (row: RecordRow, branch?: ReactNode) => <Line row={row} source={source} branch={branch} /> }
  const error = move.error ?? grants.error
  return <>
    {!!error && <div className="flex items-center gap-2">
      <Alert dark={source.dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => {
        if (move.isError) source.reloadRows()
        else void grants.refetch()
      }} />
    </div>}
    {!reorderRows || hierarchy && !check ? <List {...list} readOnly hierarchy={hierarchy} /> :
      <List {...list} moveLabel={row => t('moveRecord') + ' ' + headline(source, row).title} onReorder={reorder}
        hierarchy={hierarchy && { ...hierarchy, canMove, rootLabel: t('moveToRoot') }} />}
  </>
}

function Page(props: Props) {
  const { mode, csrfToken, schema, fields, image, format, criteria, order, open, status, refresh } = props
  const { action, t } = useLabels(props.dark)
  const parent = mode === 'list' && props.parentField || undefined
  const query = { ...criteria, fields: parent && !fields.includes(parent) ? [...fields, parent] : fields,
    sort: order, limit: 50,
    includeAvatar: mode === 'gallery' && image === 'avatar', includeCover: mode === 'gallery' && image === 'cover' }
  const key = hashKey([query])
  const [history, setHistory] = useState({ key, offsets: [0] })
  const offsets = history.key === key ? history.offsets : [0]
  if (history.key !== key) setHistory({ key, offsets })
  const offset = offsets.at(-1)!
  const request = { ...query, offset }
  const live = useLiveRecords({ object: schema.object, csrfToken, query: request,
    onReset: reason => { if (reason !== 'invalid') refresh() } })
  // A new query can leave the old live snapshot available until its replacement arrives.
  const current = live.status === 'ready' && hashKey([live.query]) !== hashKey([request]) ? 'connecting' : live.status
  useEffect(() => { status(current) }, [current, status, mode])
  useLayoutEffect(() => {
    if (current !== 'ready' || !live.rows.length) props.onVisibleOrder?.([])
    else if (mode === 'gallery') props.onVisibleOrder?.(live.rows.map(row => row.id))
  }, [current, mode, props.onVisibleOrder, live.rows])
  if (current !== 'ready') return current === 'connecting' ? <ShellLoading>{t('loading')}</ShellLoading> : null
  return <>
    <div key={offset} className="min-h-0 flex-1 overflow-auto p-(--shell-gutter)">
      {!live.rows.length ? <p role="status" className="py-6 text-center text-muted">{t('empty')}</p> :
        mode === 'list' ? <ListPage source={props} rows={live.rows} /> : <RecordGrid label={props.label}>
          {live.rows.map(row => {
            const { key, title } = headline(props, row)
            return <GalleryCard key={row.id} title={title} mode={image} coverFormat={format} reference={row.id.slice(0, 8)}
              onOpen={() => open(row.id)} action={checkbox(props, row, title)}
              image={<ControlAvatar className="size-full aspect-auto! rounded-none! text-(color:--shell-avatar)"
                avatar={{ src: row[image], initials: avatarInitials(title) }} />}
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

function useTableTotals(props: Props) {
  const { schema, fields, totals, criteria, dark, csrfToken, display } = props
  const { i18n, t } = useLabels(dark)
  const plan = useMemo(() => tableMeasures(schema, fields, totals), [schema, fields, totals])
  const overLimit = plan.length > maxTableMeasures
  const result = useGroups(props, criteria, undefined, overLimit ? [] : plan.map(({ field, op }) => ({ field, op })))
  const reload = () => void result.refetch()
  usePresentationUpdates(result.isError ? undefined : result.data?.scope, csrfToken, reload)
  if (!plan.length) return {}
  const groups = result.data?.groups
  if (overLimit) return { error: <Alert dark={dark} tone="warning" title={t('totalLimit')} /> }
  if (result.isError || groups && (groups.length !== 1 || groups[0].values.length !== plan.length)) {
    return { error: <LoadError error={result.error} dark={dark} reload={reload} /> }
  }
  const cells = new Map<string, string>()
  for (const [index, { column, field, kind, op, unit }] of plan.entries()) {
    const raw = groups?.[0].values[index]
    const value = raw === undefined ? t('loading') : raw === null ? '—' :
      op !== 'count' && (kind === 'date' || kind === 'datetime')
        ? display({ ...schema.fields[column], type: kind }, { [field]: raw }, column)
        : quantity(raw, unit, i18n.locale, '—')
    cells.set(column, t('total.' + op) + ' · ' + value)
  }
  return { footer: { label: t('tableTotals'), cells } }
}

function useRowActions(props: Props) {
  const { t, action, problem } = useLabels(props.dark)
  const [menu, inspect] = useState<{ id: string; ids: string[] }>()
  const [remove, confirm] = useState<RecordRow>()
  // Capture a single authorized window at menu open. Scrolling and mounting
  // virtual rows do not subscribe to per-row permission queries.
  const rights = useCapabilities(props, menu?.ids ?? [])
  const label = t('recordActions')
  const rowActions: RowActions<RecordRow> | undefined = props.canDelete || props.rowCommands ? {
    label,
    render(row, page) {
      const { id, version } = row
      const name = label + ' · ' + headline(props, row).title
      const loading = menu?.id !== id || rights.isFetching
      const grant = !loading && !rights.isError && rights.data?.find(entry => entry.id === id)
      const allowed = grant && grant.version === version && grant.actions.includes('read') ? grant.actions : []
      const commands = allowed.length ? props.rowCommands?.(id) ?? [] : []
      if (props.canDelete && allowed.includes('delete')) {
        commands.push({ id: 'delete', label: t('delete'), icon: <IconTrash />, onClick: () => confirm(row) })
      }
      if (!commands.length) {
        const info = loading ? t('loading') : rights.isError ? problem(rights.error) :
          grant && grant.version !== version ? t('conflict') : t('noRowActions')
        commands.push({ id: 'empty', label: info, disabled: true, onClick: () => {} })
      }
      return <ActionMenu label={name} items={commands} appearance={action}
        trigger={<MoreButton aria-label={name} disabled={!!remove} />}
        onOpenChange={open => inspect(current => open ? { id, ids: page.map(item => item.id) } :
          current?.id === id ? undefined : current)} />
    },
  } : undefined
  return { rowActions, dialog: remove && <Lifecycle {...props} row={remove} operation="delete" onDismiss={() => confirm(undefined)}
    done={() => {
      confirm(undefined)
      if (!props.checked?.has(remove.id)) return
      const remaining = new Map(props.checked)
      remaining.delete(remove.id)
      props.check(remaining)
    }} /> }
}

function Table(props: Props) {
  const { fields, columnLayout, csrfToken, schema, criteria, order, lines, status, refresh, open, sort } = props
  const { t } = useLabels(props.dark)
  const { footer, error } = useTableTotals(props)
  const { rowActions, dialog } = useRowActions(props)
  const [height, resize] = useState(0)
  const area = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize(Math.floor(entry.contentRect.height)))
    observer.observe(area.current!)
    return () => observer.disconnect()
  }, [])
  const columns = useMemo(() => fields.map(id => {
    const field = schema.fields[id]
    return { id, header: label(id, field), accessorFn: (row: RecordRow) => value(props, row, id),
      sortAttribute: field.attributes.find(attr => attr.sortable)?.key }
  }).sort((a, b) => pinOrder(columnLayout, a.id) - pinOrder(columnLayout, b.id)), [fields, schema, props.display, columnLayout])
  return <div className="flex min-h-0 flex-1 flex-col p-(--shell-gutter)">
    {error}
    {dialog}
    <div className="flex min-h-0 flex-1 flex-col" ref={area}>
      {height > 0 && <LiveRecordTable dark={props.dark} key={JSON.stringify([...fields].sort())} object={schema.object} csrfToken={csrfToken} label={props.label}
        emptyLabel={t('empty')} query={criteria} columns={columns} initialSort={order} onOrderChange={sort} decoration={props.decoration}
        footer={footer} rowActions={rowActions}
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
        viewport={{ height, columnWidth: 216, columnLayout, rowHeight: { oneLine: 41, twoLines: 61, fourLines: 101 }[lines] }}
        onRowOpen={row => open(row.id)} onStatusChange={status} onVisibleOrder={props.onVisibleOrder}
        selectRow={props.checked ? row => checkbox(props, row, headline(props, row).title) : undefined}
        onReset={reason => { if (reason !== 'invalid') refresh() }} />}
    </div>
  </div>
}

function pinOrder(layout: ColumnLayout, id: string) {
  const side = layout[id]?.pinned
  return side === 'left' ? -1 : side === 'right' ? 1 : 0
}

export function RecordListRows(source: Source) {
  useLayoutEffect(() => () => source.onVisibleOrder?.([]), [source.onVisibleOrder])
  const props = { ...source, display: useFieldDisplay() }
  return props.mode === 'table' ? <Table {...props} /> : <Page {...props} />
}
