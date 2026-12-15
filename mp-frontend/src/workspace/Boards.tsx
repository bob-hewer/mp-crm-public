import { Button } from '@base-ui/react/button'
import { useInfiniteQuery, useMutation, useQueries, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { LiveQuery } from '../record-live'
import { RecordRequestError, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { defaultAppearance } from '../ui/control-appearance'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { color, type ThemeTokens } from '../ui/order-theme'
import { Tag } from '../ui/Tag'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { CrmField } from '../ui/CrmField'
import { CheckboxControl } from '../ui/ValueControls'
import { RecordBoard } from '../ui/records/RecordBoard'
import { RecordCard } from '../ui/records/RecordCard'
import { RecordTable } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice } from './BuilderFields'
import {
  boardFields, chart, dataset, details, dimensions, lanes, measuresFor, moveCard, readBoard, titleKey,
  type BoardRequest, type Criteria, type Group,
} from './board-model'
import { paint } from './pipeline'
import { usePresentationUpdates } from './presentation'
import { useDatasetPages } from './DashboardSubscriptions'
import { quiet, type Screen, useLabels } from './runtime'
import { useFieldDisplay } from './field-display'
import { fieldVisible, label, type CatalogItem, type Schema } from './schema'
import type { ViewSettings } from './record-view-settings'
import type { ColorPlan } from './record-colors'

type Props = Screen & {
  open: (id: string) => void
  criteria: Criteria
  settingsOpen?: boolean
  onCloseSettings?: () => void
  kanbanWidth?: number
  item?: CatalogItem
  order?: LiveQuery['sort']
  options?: ViewSettings
  updateSettings?: (patch: ViewSettings) => void
  openLimit?: (stage?: string) => void
  decoration?: ColorPlan
}

export function useBoardLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, action: { ...ui.action, size: 'md' } as const,
    b: (key: string) => ui.i18n._('board.' + key),
  }
}

export function canBoard(schema: Schema) {
  return boardFields(schema).length > 0
}

export function Board(props: Props) {
  const { dark, schema } = props
  const { i18n, b, t, input } = useBoardLabels(dark)
  const fields = boardFields(schema)
  const [draft, setDraft] = useState<ViewSettings>()
  const settings = { ...props.options, ...draft }
  const groupBy = settings.groupBy && fields.includes(settings.groupBy) ? settings.groupBy : fields[0]
  if (!groupBy) return <p className="m-auto">{t('noFields')}</p>
  const groups = lanes(schema.fields[groupBy], b)
  // An option's position may change when the object is republished.
  const omitted = !settings.groupBy || settings.groupBy === groupBy ? settings.hidden ?? [] : []
  const hidden = groups.flatMap((group, index) => omitted.includes(group.value) ? [index] : [])
  if (hidden.length === groups.length) hidden.length = 0
  const items = Object.keys(schema.fields).filter(key => fieldVisible(schema.fields[key], 'list') && key !== groupBy && key !== titleKey(schema))
  const shown = (settings.extra ?? ['createdBy', 'updatedAt']).filter(key => items.includes(key))
  function close() {
    if (draft && props.updateSettings) {
      props.updateSettings({ groupBy, hidden: hidden.map(index => groups[index].value), extra: shown,
        ...props.options?.groupBy !== groupBy && { laneColors: [] } })
      setDraft(undefined)
    }
    props.onCloseSettings?.()
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    {props.settingsOpen && props.onCloseSettings && <Modal open onClose={close} title={t('viewSettings')}>
      <div className="grid w-[30rem] max-w-full grid-cols-1 gap-3 p-3">
        <Choice dark={dark} label={b('group')} items={fields} display={key => label(key, schema.fields[key])}
          value={groupBy} change={value => setDraft({ ...draft, groupBy: value, hidden: [], laneColors: [] })} />
        {!!items.length && <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={t('fields')}>
          {control => <MultiChoiceControl {...control} items={items} value={shown} onValueChange={extra => setDraft({ ...draft, extra })}
            itemLabels={Object.fromEntries(items.map(key => [key, label(key, schema.fields[key])]))}
            emptyLabel={t('empty')} removeLabel={t('remove')} />}
        </CrmField>}
        <h2 className="font-semibold">{t('visibleLanes')}</h2>
        <div className="grid max-h-[35dvh] grid-cols-1 justify-items-start overflow-auto">
          {groups.map((group, index) => <CheckboxControl key={index} appearance={{ ...input, variant: 'none' }}
            label={group.label} checked={!hidden.includes(index)} disabled={hidden.length + 1 === groups.length && !hidden.includes(index)}
            onCheckedChange={value => {
              const next = value ? hidden.filter(column => column !== index) : [...hidden, index]
              setDraft({ ...draft, groupBy, hidden: next.map(column => groups[column].value) })
            }} />)}
        </div>
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />
      </div>
    </Modal>}
    <Columns {...props} key={JSON.stringify([schema.object, schema.revision, groupBy, props.criteria, props.order, hidden, shown, props.decoration?.fields])}
      groupBy={groupBy} hidden={hidden} extra={shown} />
  </FieldSet>
}

export function LoadError({ error, dark, reload }: { error: unknown; dark: boolean; reload: () => void }) {
  const { t, b, action, problem } = useBoardLabels(dark)
  return <div className="flex flex-wrap items-center gap-2">
    <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.status === 413 ? b('narrow') : problem(error)} />
    <ButtonControl label={t('reload')} appearance={action} onClick={reload} />
  </div>
}

function Columns(props: Props & { groupBy: string; hidden: number[]; extra: string[] }) {
  const { schema, groupBy, open, dark, csrfToken, criteria } = props
  const { b, t, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const field = schema.fields[groupBy]
  const groups = lanes(field, b).filter((_, index) => !props.hidden.includes(index))
  const width = Math.min(480, Math.max(240, Math.round((props.kanbanWidth ?? 300) / 20) * 20))
  const canMove = !!props.item?.actions.includes('update')
  const title = titleKey(schema)
  const included = [title, groupBy, ...props.extra].filter((key): key is string => !!key && !!schema.fields[key])
  const projection = [...new Set([...included, ...(props.decoration?.fields ?? [])])]
  const fits = projection.length <= 1000
  const base: BoardRequest = {
    object: schema.object, groupBy,
    query: { ...criteria, sort: props.order, fields: fits ? projection : [...new Set(included)],
      includeAvatar: false, limit: Math.min(20, Math.floor(200 / groups.length)) },
  }
  const queryKey = ['crm', 'kanban', schema.revision, base, groups.map(group => group.value)]
  const result = useQuery({
    ...quiet, queryKey,
    queryFn: ({ signal }) => readBoard(props, base, groups.map(({ value }) => ({ value })), signal),
  })
  const current = result.data
  const [more, append] = useState<{ index: number; cursor: string }[]>([])
  // A continuation is valid for one column and its exact original selection.
  // Never join through a missing cursor or across policy revisions.
  const pages = useQueries({ queries: more.map(({ index, cursor }) => ({
    ...quiet, enabled: !!current, queryKey: [...queryKey, current?.scope, index, cursor],
    queryFn: ({ signal }: { signal: AbortSignal }) => readBoard(props, base, [{ value: groups[index].value, cursor }], signal),
  })) })
  const reload = () => {
    void result.refetch()
    for (const page of pages) void page.refetch()
  }
  usePresentationUpdates(current?.scope, csrfToken, reload)
  const move = useMutation({
    ...quiet,
    mutationFn: ({ row, index }: { row: RecordRow; index: number }) => {
      if (!canMove || !groups[index].active) throw new RecordRequestError(403)
      return moveCard(props, row, groupBy, groups[index].value)
    },
    onSettled: reload,
  })
  if (result.isError) return <LoadError error={result.error} dark={dark} reload={reload} />
  if (!current) return <ShellLoading>{t('loading')}</ShellLoading>
  const columns = groups.map((group, index) => {
    const first = current.columns[index]
    const records = [...first.items]
    let cursor = first.nextCursor
    let error: unknown
    let pending = false
    for (const [position, request] of more.entries()) {
      if (request.index !== index || request.cursor !== cursor) continue
      const next = pages[position]
      if (next.isError) { error = next.error; break }
      if (!next.data) { pending = true; break }
      if (next.data.scope.acl !== current.scope.acl) { error = new RecordRequestError(409); break }
      const column = next.data.columns[0]
      records.push(...column.items)
      cursor = column.nextCursor
    }
    const next = cursor
    const stage = group.value
    const tone = props.options?.groupBy === groupBy ? props.options.laneColors?.find(item => item.key === stage)?.tone : undefined
    const colored = props.options?.colorColumns !== false
    const stageColor = colored && !tone ? paint(group.color) : undefined
    // Imported RGB colors use the control accent. Choose the solid recipe
    // by the ink contrast on that color, independently of the page theme.
    const accent: ThemeTokens | undefined = stageColor && { '--color-control-accent': stageColor.backgroundColor }
    const { border } = defaultAppearance
    const command = t('columnSettings') + ' · ' + group.label
    return {
      id: 'column-' + index, label: group.label, total: first.total, records,
      color: colored && tone ? color(tone) : stageColor?.backgroundColor,
      heading: stageColor ? <span style={accent}>
        <Tag label={group.label} shape="badge" appearance={{ border, dark: stageColor.color === '#000', variant: 'solid', state: 'normal' }} />
      </span> : <Tag label={group.label} shape="badge" appearance={{ dark, border, variant: 'soft', tone: colored && tone || 'content' }} />,
      summary: props.openLimit && typeof stage === 'string' && group.active && <ActionMenu
        label={command} trigger={<MoreButton aria-label={command} />} appearance={{ ...action, size: 'xs' }}
        items={[{ id: 'wip', label: t('laneLimit'), onClick: () => props.openLimit?.(stage) }]} />,
      footer: error ? <LoadError error={error} dark={dark} reload={() => { append([]); reload() }} /> :
        next ? <ButtonControl appearance={action} className="mt-2 w-full" label={b('more')} disabled={pending}
          onClick={() => append([...more, { index, cursor: next }])} /> : null,
    }
  })
  const value = (row: RecordRow, key: string) => row.ruleStates?.[key]?.visible === false ? '' : display(schema.fields[key], row.values, key)
  const name = (row: RecordRow) => title && value(row, title) || row.id
  return <>
    {move.isError && <div className="flex flex-wrap items-center gap-2 px-3">
      <Alert dark={dark} tone="error" title={move.error instanceof RecordRequestError && move.error.code === 'PIPELINE_CAPACITY'
        ? t('capacity') : b('moveFailed')} />
      {move.variables && <ButtonControl appearance={action} label={b('open')} onClick={() => open(move.variables.row.id)} />}
    </div>}
    <div className="min-h-0 flex-1 overflow-auto p-(--shell-gutter)">
      <RecordBoard<RecordRow> columns={columns} label={b('board')} emptyLabel={t('empty')} columnWidth={width} readOnly={!canMove}
        moveLabel={row => t('move') + ' · ' + name(row)} rowId={row => row.id}
        onMove={(row, column) => {
          if (move.isPending || column.records.some(item => item.id === row.id)) return
          move.mutate({ row, index: columns.findIndex(item => item.id === column.id) })
        }}>
        {row => <RecordCard title={name(row)} color={fits ? props.decoration?.color(row) : undefined} onOpen={() => open(row.id)}
          reference={row.id.slice(0, 8)} subtitle={props.extra[0] && value(row, props.extra[0])}
          summary={value(row, groupBy)}
          footer={props.extra.slice(1).map(key => value(row, key)).filter(Boolean).join(' · ')} />}
      </RecordBoard>
    </div>
  </>
}

export function Analytics(props: Props) {
  const { dark, schema } = props
  const { i18n, b, t } = useBoardLabels(dark)
  const fields = dimensions(schema)
  const measures = measuresFor(schema)
  const [draft, setDraft] = useState<ViewSettings>()
  const settings = { ...props.options, ...draft }
  const by = settings.analyticsBy && (settings.analyticsBy === '$all' || fields.includes(settings.analyticsBy))
    ? settings.analyticsBy : boardFields(schema)[0] ?? '$all'
  const measure = measures.find(item => item.key === settings.measure)?.key ?? '$count'
  function close() {
    if (draft && props.updateSettings) {
      props.updateSettings({ analyticsBy: by, measure })
      setDraft(undefined)
    }
    props.onCloseSettings?.()
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 overflow-auto p-(--shell-gutter)">
      {props.settingsOpen && props.onCloseSettings && <Modal open onClose={close} title={t('viewSettings')}>
        <div className="grid w-96 max-w-full grid-cols-1 gap-3 p-3">
          <Choice dark={dark} label={b('group')} items={['$all', ...fields]} value={by} change={analyticsBy => setDraft({ ...draft, analyticsBy })}
            display={key => key === '$all' ? b('all') : label(key, schema.fields[key])} />
          <Choice dark={dark} label={b('measure')} items={['$count', ...measures.map(item => item.key)]}
            display={key => measures.find(item => item.key === key)?.label ?? b('count')} value={measure}
            change={measure => setDraft({ ...draft, measure })} />
          <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />
        </div>
      </Modal>}
      <Chart {...props} key={JSON.stringify([schema.object, schema.revision, props.criteria, by, measure])}
        by={by === '$all' ? undefined : by} measure={measure === '$count' ? undefined : measure} />
    </section>
  </FieldSet>
}

export function useGroups(screen: Screen, criteria: Criteria, by: string | undefined, measures: { op: string; field?: string }[]) {
  const body = {
    query: criteria, kind: by ? 'chart' : 'metric', groupBy: by ? [by] : undefined, measures,
  }
  return useQuery({
    ...quiet, enabled: measures.length > 0, queryKey: ['crm', 'analytics', screen.schema.object, screen.schema.revision, body],
    queryFn: ({ signal }) => dataset(screen, chart, body, signal),
  })
}

function Chart(props: Props & { by?: string; measure?: string }) {
  const { criteria, dark, schema, csrfToken, by, measure } = props
  const { b, t } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const [detail, show] = useState<Group>()
  const result = useGroups(props, criteria, by, [
    { op: 'count' }, ...(measure ? [{ op: 'sum', field: measure }, { op: 'avg', field: measure }] : []),
  ])
  const reload = () => void result.refetch()
  usePresentationUpdates(result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError error={result.error} dark={dark} reload={reload} />
  if (!result.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const groups = result.data.groups
  const max = Math.max(1, ...groups.map(group => Number(group.values[0])))
  function caption(group: Group) {
    if (!by) return b('all')
    const key = group.keys[0]
    if (key === null) return b('emptyValue')
    if (typeof key === 'boolean') return b(key ? 'yes' : 'no')
    return display(schema.fields[by], { [by]: key }, by) || String(key)
  }
  return <div className="grid gap-2 rounded-lg border border-divider bg-surface p-3">
    <h2 className="font-semibold">{b('count')}</h2>
    {!groups.length && <p>{t('empty')}</p>}
    {groups.map(group => <Button key={JSON.stringify(group.keys)} type="button" onClick={() => show(group)}
      className="grid cursor-pointer gap-2 rounded-md p-2 text-start hover:bg-elevated focus-visible:outline-accent">
      <span className="flex flex-wrap items-baseline gap-2">
        <span className="me-auto font-medium wrap-anywhere">{caption(group)}</span>
        {measure && <span className="text-sm text-muted tabular-nums">{b('sum')} {group.values[1] ?? '—'} · {b('avg')} {group.values[2] ?? '—'}</span>}
        <strong className="text-lg tabular-nums">{group.values[0]}</strong>
      </span>
      <span className="h-2 overflow-hidden rounded bg-elevated" aria-hidden>
        <span className="block h-full rounded bg-record-selection" style={{ width: Number(group.values[0]) / max * 100 + '%' }} />
      </span>
    </Button>)}
    {detail && <Drilldown {...props} group={detail} title={caption(detail)} close={() => show(undefined)} />}
  </div>
}

export function useDatasetRecords(screen: Screen, criteria: object, fields: string[]) {
  const query = { ...criteria, fields, includeAvatar: false, limit: 50 }
  return useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'analytics', screen.schema.object, screen.schema.revision, 'records', query], initialPageParam: '',
    queryFn: ({ signal, pageParam }) => dataset(screen, details,
      { kind: 'records', query: { ...query, cursor: pageParam || undefined } }, signal),
    getNextPageParam: page => page.records.nextCursor || undefined,
  })
}

export function Drilldown({ schema, open, csrfToken, dark, group, title, close }: Screen & {
  open: (id: string) => void; group: Group; title: string; close: () => void
}) {
  const { b, t } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const key = titleKey(schema)
  const result = useDatasetRecords({ schema, dark, csrfToken }, group.drilldown, key ? [key] : [])
  const { reload, error } = useDatasetPages(result, csrfToken)
  return <Modal title={title} open onClose={close}>
    <section className="grid max-h-[75dvh] w-xl max-w-full gap-3 overflow-auto p-3">
      <h2 className="font-semibold">{title}</h2>
      {error ? <LoadError dark={dark} error={error} reload={reload} /> :
        !result.data ? <ShellLoading>{t('loading')}</ShellLoading> :
          <RecordTable<RecordRow> label={title} emptyLabel={t('empty')} data={result.data.pages.flatMap(p => p.records.items)}
            rowId={row => row.id} onRowOpen={row => { close(); open(row.id) }}
            columns={[{ id: 'title', header: key ? label(key, schema.fields[key]) : t('record'),
              accessorFn: row => key && row.ruleStates?.[key]?.visible !== false && display(schema.fields[key], row.values, key) || row.id }]} />}
      <footer className="flex justify-end gap-2">
        {!error && result.hasNextPage && <ButtonControl appearance={dialogSecondary(dark)} label={b('more')} disabled={result.isFetching}
          onClick={() => void result.fetchNextPage()} />}
        <ButtonControl appearance={dialogSecondary(dark)} label={t('close')} onClick={close} />
      </footer>
    </section>
  </Modal>
}
