import { Button } from '@base-ui/react/button'
import { keepPreviousData, skipToken, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import { IconColumnInsertLeft, IconColumnInsertRight, IconGitBranch, IconPlus, IconSettings } from '@tabler/icons-react'
import { lazy, Suspense, useContext, useEffect, useState, type ComponentProps, type ReactNode } from 'react'
import type { z } from 'zod'
import type { LiveQuery } from '../record-live'
import { RecordRequestError, UnconfirmedWrite, type RecordProjection, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { Alert } from '../ui/feedback/Feedback'
import { colorAccent } from '../ui/catalog-colors'
import { adjustMeasure, boardMove, isMoveTimeout, projectMove, withMoveTimeout, type BoardMove } from './board-move'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { BoardHeaders, RecordBoard, type BoardColumn } from '../ui/records/RecordBoard'
import { BoardCard } from './BoardCard'
import { useFieldTransitions } from './ColumnTransitions'
import { RecordTable, RecordTitleLink } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { SettingsDialog } from '../ui/SettingsDialog'
import { allowsQuickEntry, BoardSettings, boardTotal, hiddenLanes, reorderedLanes } from './BoardSettings'
import { Choice, Toggle } from './BuilderFields'
import { SummarySettings, SummaryTable } from './DashboardSummary'
import { summaryRequest, validSummary, type Summary } from './dashboard-model'
import {
  automaticSlot, boardCardFields, boardFields, boardLanes, boardPreset, boardSelection, boardTerms, chart, dataset, details, dimensions, dropPosition, formatMeasure,
  insertedLane, measuresFor, moveCard, pipelineTargets, scopedGroups, titleKey, type BoardRequest, type ColumnSide, type Criteria, type Group, type Lane, type Position,
} from './board-model'
import { PreferencesContext } from './preferences'
import { useViewData } from './useViewData'
import { useBoardPages } from './useBoardPages'
import { useBoardRights } from './page-rights'
import { laneAppearance, useColumnColors, type ColumnColorEditor } from './RecordColors'
import { BoardVisibleFields, VisibleColumns } from './RecordListDialogs'
import { canSupplyFields, missingFields, targetInputs, targetRow } from './pipeline'
import { TransitionDialog, TransitionFailure } from './TransitionDialog'
import { usePresentationUpdates } from './presentation'
import { DatasetSubscriptions, useDatasetPages, useDatasetUpdates } from './DatasetSubscriptions'
import { quiet, type Screen, useLabels } from './runtime'
import { useFieldDisplay } from './field-display'
import { displayProjection, displayValues } from './display-path'
import { useRelatedFields } from './useRelationColumns'
import { displayKeys, label, listFields, options, type CatalogItem, type Schema } from './schema'
import { tableMeasures, useRecordImage, type galleryImage, type ViewSettings } from './record-view-settings'
import { TaskStatusBoard } from './TaskStatusBoard'
import { ViewError } from './ViewError'
import type { ColorPlan, ColorView } from './record-colors'

export { BoardVisibleFields } from './RecordListDialogs'

const PipelineTransitions = lazy(async () => ({ default: (await import('./BoardWip')).PipelineTransitions }))

export type PipelineColumn = {
  route?: { to: string; allowed: boolean }
  stage: string
  editStage?: boolean
  side?: ColumnSide
  inserted?: (key: string) => void
}

type Props = Screen & {
  open: (id: string) => void
  quickEntry?: (preset: RecordValues, required?: string[]) => ReactNode
  createInLane?: (preset: RecordValues) => void
  criteria: Criteria
  membersOf?: BoardRequest['membersOf']
  settingsOpen?: boolean
  viewFilter?: ReactNode
  onCloseSettings?: () => void
  kanbanWidth?: number
  item?: CatalogItem
  order?: LiveQuery['sort']
  options?: ViewSettings
  fixedGroup?: string
  fixedPipeline?: boolean
  editCatalog?: boolean
  updateSettings?: (patch: ViewSettings) => void
  openLimit?: (column?: PipelineColumn) => void
  colorViews?: ColorView[]
  displayError?: unknown
  boardSource?: ReactNode
  groupingControl?: ReactNode
  decoration?: ColorPlan
}

export function useBoardLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, action: { ...ui.action, size: 'md' } as const,
    b: (key: string) => ui.i18n._('board.' + key),
  }
}

function CreateInColumn({ dark, label, preset, create }: {
  dark: boolean; label: string; preset?: RecordValues; create: (values: RecordValues) => void
}) {
  const { t, action } = useBoardLabels(dark)
  return <ButtonControl label={t('new') + ' · ' + label}
    iconOnly leading={<IconPlus />} disabled={!preset} appearance={{ ...action, size: 'sm' }} className="heading-action"
    onClick={() => { if (preset) create(preset) }} />
}

export function insertColumnCommands(b: (key: string) => string, add: (side: ColumnSide) => void,
  allowed: (side: ColumnSide) => boolean = () => true): Command[] {
  return (['left', 'right'] as const).filter(allowed).map((side, i) => ({
    id: side, label: b(side === 'left' ? 'addLeft' : 'addRight'), separatorBefore: i === 0,
    icon: side === 'left' ? <IconColumnInsertLeft size={16} /> : <IconColumnInsertRight size={16} />, onClick: () => add(side),
  }))
}

export function ColumnMenu({ dark, label, commands }: {
  dark: boolean; label: string; commands: ActionMenuEntry[]
}) {
  const { action, b } = useBoardLabels(dark)
  const title = b('columnSettings') + ' · ' + label
  return commands.length ? <ActionMenu label={title} ellipsis trigger={<MoreButton compact aria-label={title} className="heading-action" />}
    appearance={{ ...action, size: 'sm' }} items={commands} /> : null
}

function creationColumns(schema: Schema, groupBy: string, settings?: ViewSettings) {
  const selected = settings?.groupBy === groupBy ? settings.createInOptions : undefined
  return selected ?? (groupBy === schema.views?.kanbanField ? schema.views.kanbanCreateInOptions : undefined)
}

export function Board(input: Props) {
  const { dark, schema } = input
  const options = { ...input.options, boardTotal: boardTotal(schema, input.options?.boardTotal) }
  const props = { ...input, options }
  const { i18n, b, t } = useBoardLabels(dark)
  const fields = boardFields(schema)
  const groupBy = input.fixedGroup ?? (options?.groupBy && fields.includes(options.groupBy) ? options.groupBy : fields[0])
  const colors = useColumnColors(input, input.editCatalog ? groupBy : undefined)
  const related = useRelatedFields(schema, options.extra ?? [])
  const image = useRecordImage(schema, true)
  if (!groupBy) return <p className="m-auto">{t('noFields')}</p>
  const criteria = boardSelection(schema, props.criteria, options?.boardPipeline)
  const all = boardLanes(schema, groupBy, options, !!input.fixedPipeline, b).filter(group => !input.fixedGroup || group.value !== null)
  const hidden = hiddenLanes(all, groupBy, options)
  const groups = all.filter(group => !hidden.has(group.value))
  const moveColumn = input.updateSettings && ((from: number, to: number) =>
    input.updateSettings?.({ groupBy, laneOrder: reorderedLanes(all, hidden, from, to) }))
  const pipelines = schema.pipelines?.filter(graph => graph.selector && graph.key) ?? []
  const grouping = !input.fixedPipeline && !input.fixedGroup && <>
    <Choice dark={dark} label={b('group')} items={fields} display={key => label(key, schema.fields[key])}
      value={groupBy} change={value => input.updateSettings?.({ groupBy: value, hidden: [], laneOrder: [],
        createInOptions: [], ...(options.boardPipeline && { boardPipeline: '' }) })} />
    {!!options.boardPipeline && <Choice dark={dark} label={b('pipeline')}
      items={['$all', ...pipelines.map(graph => graph.key)]} value={options.boardPipeline}
      display={key => key === '$all' ? b('allPipelines') : pipelines.find(graph => graph.key === key)?.label ?? key}
      change={value => input.updateSettings?.({ boardPipeline: value === '$all' ? '' : value })} />}
  </>
  const { shown: extra, projection } = boardCardFields(related.schema, groupBy, options.extra)
  const identity = [schema.object, schema.revision, groupBy, props.membersOf, criteria, options?.boardOrder, props.order, groups.map(g => g.value), extra, props.decoration?.fields]
  return <FieldSet usage="admin" locale={i18n.locale}>
    {colors.error && <LoadError dark={dark} error={colors.error} reload={colors.reload} />}
    {colors.dialog}
    {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
    {props.settingsOpen && props.onCloseSettings && <BoardSettings key={schema.revision} viewFilter={props.viewFilter} dark={dark} schema={schema}
      groupBy={groupBy} groups={all} grouping={input.groupingControl ?? grouping} order source={input.boardSource} colorViews={input.colorViews} displayError={input.displayError}
      quickEntry={!!props.quickEntry} options={{ ...options, createInOptions: creationColumns(schema, groupBy, options) }}
      creation={all.flatMap(group => group.value !== null && boardPreset(schema, groupBy, group, options.boardPipeline) ? [group.value] : [])}
      close={props.onCloseSettings} updateSettings={patch => input.updateSettings?.(patch)}
      fields={<BoardVisibleFields inMenu={false} dark={dark} schema={related.schema} groupBy={groupBy}
        extra={options.extra} change={extra => input.updateSettings?.({ extra })} />} />}
    {!criteria || !groups.length ? <Alert dark={dark} tone="error" title={b('pipelineMissing')} /> :
      related.loading || image.pending ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
      <DatasetSubscriptions csrfToken={props.csrfToken} mode={props.membersOf ? 'changes' : 'periodic'}>
        <Columns {...props} all={all} image={image.available} displaySchema={related.schema} colorEditor={colors.editor} moveColumn={moveColumn} criteria={criteria}
          key={JSON.stringify(identity)} groupBy={groupBy} groups={groups} extra={extra} projection={projection} />
      </DatasetSubscriptions>}
  </FieldSet>
}

type LoadErrorProps = { error?: unknown; dark: boolean; reload: () => void } &
  ({ view: true; busy: boolean; board?: Omit<ComponentProps<typeof BoardHeaders>, 'label'> } | { view?: false; inline?: boolean })

export function LoadError(props: LoadErrorProps) {
  const { error, dark, reload } = props
  const { t, b, problem } = useBoardLabels(dark)
  const title = error instanceof RecordRequestError && error.status === 413 ? b('narrow') : undefined
  if (props.view) {
    const denied = error instanceof RecordRequestError && (error.status === 401 || error.status === 403)
    return <>
      {!denied && !!props.board?.columns.length && <BoardHeaders {...props.board} label={b('board')} />}
      <ViewError dark={dark} error={error} title={title} retry={reload} busy={props.busy} retryLabel={t('reload')} />
    </>
  }
  return <Alert inline={props.inline} dark={dark} tone="error" title={(title ?? problem(error)) + ' · ' + t('reload')} onClick={reload} />
}

type Drop = { row: RecordRow; targets?: string[]; readError?: Error; index: number; placement?: BoardMove; acl: number; position?: Position; values?: RecordValues }

export function useBoardTotal(schema: Schema, selected: ViewSettings['boardTotal'], dark: boolean) {
  const { t, i18n } = useLabels(dark)
  const display = useFieldDisplay()
  const setting = boardTotal(schema, selected)
  const total = setting && tableMeasures(schema, [setting.field], { [setting.field]: setting.op })[0]
  if (!total) return
  const { field, op, unit, column } = total
  const model = schema.fields[column]
  const title = label(column, model)
  const operation = t('total.' + op)
  return {
    column: op === 'sum' || op === 'count' ? column : undefined, measure: { field, op },
    format(count: number, value?: Group['values'][number]) {
      // An empty lane can have no group. Do not turn an unavailable measure
      // on a populated lane into a zero.
      const empty = !count && (op === 'sum' || op === 'count') ? 0 : null
      return {
        label: title === operation ? title : title + ' · ' + operation,
        value: formatMeasure(value ?? empty, unit, i18n.locale, op === 'count' ? undefined : model, field, display),
        adjust(row: RecordRow, delta: -1 | 1, next: number) {
          if (!next && op !== 'sum' && op !== 'count') return formatMeasure(null, unit, i18n.locale, model, field, display)
          if (row.ruleStates?.[column]?.visible === false) return
          const result = adjustMeasure(op, value ?? empty, row.values[field], delta, next)
          if (result !== undefined) return formatMeasure(result, unit, i18n.locale, op === 'count' ? undefined : model, field, display)
        },
      }
    },
  }
}

function Columns(props: Props & {
  groupBy: string; groups: Lane[]; all: Lane[]; extra: string[]; moveColumn?: (from: number, to: number) => void
  displaySchema: Schema
  projection: string[]
  image?: ReturnType<typeof galleryImage>
  colorEditor?: ColumnColorEditor
}) {
  const { schema, groupBy, open, dark, csrfToken, criteria } = props
  const { b, t } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const { groups } = props
  const total = useBoardTotal(schema, props.options?.boardTotal, dark)
  const routes = useFieldTransitions(props, groupBy)
  // One grouped request covers the complete selection, including unloaded cards.
  const totals = useGroupDataset(props, criteria, groupBy, total ? [total.measure] : [],
    props.membersOf ? scopedGroups : chart, props.membersOf)
  const { kanbanColumnWidth } = useContext(PreferencesContext)
  const width = props.kanbanWidth ?? kanbanColumnWidth
  const canMove = !!props.item?.actions.includes('update')
  const title = titleKey(schema)
  const manual = props.options?.boardOrder === 'manual'
  const terms = manual || !canMove ? [] : boardTerms(schema, props.order)
  const included = [title, groupBy, props.image?.field, total?.column, ...props.projection, ...terms.map(term => term.key)]
    .filter((key): key is string => !!key && !!props.displaySchema.fields[key])
  const projection = displayProjection([...new Set([...included, ...(props.decoration?.fields ?? [])])], props.displaySchema)
  const fits = projection.fields.length + (projection.relatedFields?.length ?? 0) <= 1000
  const base: BoardRequest = {
    object: schema.object, groupBy, manual: manual || undefined, membersOf: props.membersOf,
    query: { ...criteria, sort: manual ? undefined : props.order, ...(fits ? projection : displayProjection([...new Set(included)], props.displaySchema)),
      includeAvatar: props.image?.mode === 'avatar', includeCover: props.image?.mode === 'cover',
      limit: Math.max(1, Math.min(30, Math.floor(200 / groups.length))) },
  }
  const { result, pages } = useBoardPages(props, base, groups)
  const current = useViewData(result)
  const taskStatus = schema.object === 'Task' && groupBy === 'status'
  const tagEdit = schema.tagField && props.extra.includes(schema.tagField) && schema.fields[schema.tagField].update
  const dates = props.extra.some(key => schema.fields[key]?.schedule)
  const { grants, rights, access } = useBoardRights(canMove && (taskStatus || tagEdit || dates) ? schema : undefined,
    current?.columns.flatMap(column => column.items) ?? [], csrfToken, current?.scope.acl)
  const rightsFailure = rights.find(page => page.isError)
  const reload = () => void result.refetch()
  const refreshTotals = () => { if (total) void totals.refetch() }
  useDatasetUpdates(current?.scope, csrfToken, reload)
  useDatasetUpdates(totals.data?.scope, csrfToken, refreshTotals)
  const [prompt, ask] = useState<{ required: string[]; detail: RecordProjection; drop: Drop }>()
  const [drop, project] = useState<Drop>()
  const [validated, setValidated] = useState<RecordRow>()
  const [held, hold] = useState<{ row: RecordRow; acl: number }>()
  const [waiting, wait] = useState<Drop & { target: string; revision: string }>()
  const checking = waiting ?? held
  const transitions = useQuery({
    ...quiet,
    queryKey: ['crm', 'board-transitions', schema.object, schema.revision, groupBy, checking?.acl, checking?.row.id, checking?.row.version],
    queryFn: checking ? ({ signal }) => withMoveTimeout(child => pipelineTargets(schema, checking.row, groupBy, child), signal) : skipToken,
  })
  const move = useMutation({
    ...quiet,
    mutationFn: async (drop: Drop) => {
      const { row, index, position, values } = drop
      if (!canMove || !groups[index].active) throw new RecordRequestError(403)
      if (drop.readError) throw drop.readError
      let writing = false
      try {
        return await withMoveTimeout(signal =>
          moveCard(props, row, groupBy, groups[index].value, position, values, preview => {
            signal.throwIfAborted()
            writing = true
            setValidated(preview)
          }, drop.targets, signal))
      } catch (error) {
        if (writing && (isMoveTimeout(error) || error instanceof TypeError)) {
          throw new UnconfirmedWrite('Card move not confirmed', { cause: error })
        }
        throw error
      }
    },
    onSettled() { setValidated(undefined) },
    async onSuccess(resultRow, drop) {
      if (!resultRow) { project(undefined); return }
      if ('required' in resultRow) { ask({ ...resultRow, drop }); return }
      ask(undefined)
      refreshTotals()
      await result.refetch()
      project(undefined)
    },
    onError(reason) {
      project(undefined)
      // A lost response can hide a committed move. Reconcile by reading only.
      if (reason instanceof UnconfirmedWrite || reason instanceof RecordRequestError &&
          (reason.status >= 500 || [403, 404, 408, 409].includes(reason.status)) && reason.code !== 'PIPELINE_CAPACITY') {
        ask(undefined)
        void result.refetch()
        refreshTotals()
      } else if (prompt) {
        const additional = missingFields(reason, schema.object, prompt.detail.id)
        if (additional.length) {
          const detail = targetRow(prompt.detail, targetInputs(reason, schema.object, prompt.detail.id))
          if (canSupplyFields(schema, detail, additional)) ask({ ...prompt, detail, required: [...new Set([...prompt.required, ...additional])] })
        }
      }
    },
  })
  // A quick release may precede the response. Do not move even a preview
  // until permission is known, and never replay a drop against a newer board.
  useEffect(() => {
    if (!waiting || transitions.isPending || transitions.isFetching) return
    wait(undefined)
    if (!current || !canMove || schema.revision !== waiting.revision || groups[waiting.index]?.value !== waiting.target ||
        current.scope.acl !== waiting.acl || current.boardVersion !== waiting.position?.boardVersion ||
        !current.columns.some(lane => lane.items.some(row => row.id === waiting.row.id && row.version === waiting.row.version))) return
    if (transitions.isError) move.mutate({ ...waiting, readError: transitions.error })
    else if (transitions.data.includes(waiting.target)) submit({ ...waiting, targets: transitions.data })
  }, [waiting, transitions.isPending, transitions.isFetching, transitions.data, transitions.error, current, canMove, schema.revision, groups])
  // Keep the original placement visible if reconciliation itself is offline.
  if (result.isError && (!current || !(move.error instanceof UnconfirmedWrite))) return <LoadError view
    error={result.error} dark={dark} reload={reload} busy={result.isFetching}
    board={{ columnWidth: width, columns: groups.map((group, index) => ({
      id: 'column-' + index, label: group.label, color: laneAppearance(group).color,
    })) }} />
  if (!current) return <ShellLoading foreground>{t('loading')}</ShellLoading>
  const totalError = total && (totals.isError || totals.data && (totals.data.scope.acl !== current.scope.acl ||
    totals.data.groups.some(group => group.keys.length !== 1 || group.values.length !== 1)))
  const byLane = new Map(totals.data?.groups.map(group => [group.keys[0], group.values[0]]))
  const previewCard = (row: RecordRow, group: Lane, values?: RecordValues) =>
    ({ ...row, values: { ...row.values, ...values, [groupBy]: group.value } })
  const pipeline = props.fixedPipeline || props.options?.boardPipeline ? schema.pipelines?.find(graph =>
    graph.field === groupBy && graph.key === (props.options?.boardPipeline ?? '')) : undefined
  const available = pipeline && pipeline.stages.length < 200 && (props.colorEditor?.canAppend ||
    options(schema.fields[groupBy]).some(item => item.active && !pipeline.stages.includes(item.key)))
  const columns = groups.map((group, index) => {
    const first = current.columns[index]
    const records = first.items
    const page = pages.get(index)
    const stage = group.value
    const preset = (props.createInLane || props.quickEntry) && props.item?.actions.includes('create') &&
      boardPreset(schema, groupBy, group, props.options?.boardPipeline, creationColumns(schema, groupBy, props.options))
    const appearance = laneAppearance(group, props.colorEditor)
    const commands: ActionMenuEntry[] = []
    function inserted(side: ColumnSide, key: string) {
      if (!props.options?.laneOrder?.length || stage === null) return
      const laneOrder = insertedLane(props.all.map(item => item.value), stage, side, key)
      props.updateSettings?.({ groupBy, laneOrder })
    }
    if (props.openLimit && typeof stage === 'string' && group.active && pipeline?.stages.includes(stage)) {
      commands.push({ id: 'settings', label: b('columnSettings'), icon: <IconSettings size={16} />, onClick: () => props.openLimit?.({ stage }) })
      commands.push({ id: 'stage', label: b('stageSettings'), icon: <IconGitBranch size={16} />, onClick: () => props.openLimit?.({ stage, editStage: true }) })
      if (available) commands.push(...insertColumnCommands(b, side =>
        props.openLimit?.({ stage, editStage: true, side, inserted: key => inserted(side, key) })))
      commands.push({ id: 'transitions', content: <Suspense fallback={null}>
        <PipelineTransitions dark={dark} schema={schema} csrfToken={props.csrfToken} pipeline={pipeline.key}
          field={groupBy} stage={stage} change={route => props.openLimit?.({ stage, route })} />
      </Suspense> })
    } else if (stage !== null && !pipeline && props.colorEditor?.keys.has(stage)) {
      const editor = props.colorEditor
      const option = { key: stage, name: group.label, color: group.color }
      commands.push({ id: 'settings', label: b('columnSettings'), icon: <IconSettings size={16} />,
        disabled: editor.pending, onClick: () => editor.open(option) })
      if (editor.canAppend && !editor.pipelineBound && !editor.pending) commands.push(...insertColumnCommands(b, side =>
        editor.open({ ...option, side, inserted: key => inserted(side, key) })))
    }
    if (!pipeline && stage !== null && group.active) commands.push(...routes.menu(stage, props.colorEditor?.keys.has(stage)))
    return {
      id: 'column-' + index, label: group.label, total: first.total, records, ...appearance, heading: group.label,
      quickEntry: preset && stage !== null && allowsQuickEntry(props.options, stage) && props.quickEntry?.(preset, routes.required(stage)),
      aggregate: !totalError && totals.data ? total?.format(first.total, byLane.get(stage)) : undefined,
      actions: <>
        {props.createInLane && props.item?.actions.includes('create') &&
          <CreateInColumn dark={dark} label={group.label} preset={preset || undefined} create={props.createInLane} />}
        <ColumnMenu dark={dark} label={group.label} commands={commands} />
      </>,
      onEndReached: page && !page.pending && !page.error && !move.isPending ? page.load : undefined,
      footer: page?.error && !page.pending && <LoadError inline error={page.error} dark={dark} reload={page.load} />,
    }
  })
  const value = (row: RecordRow, key: string) => {
    const field = props.displaySchema.fields[key]
    return row.ruleStates?.[key]?.visible === false ? '' : display(field, displayValues(row, key, field), key)
  }
  const name = (row: RecordRow) => title && value(row, title) || row.id
  function submit(next: Drop) {
    project(next)
    move.mutate(next)
  }
  let shown: readonly BoardColumn<RecordRow>[] = columns
  if (drop?.placement && current.scope.acl === drop.acl && current.boardVersion === drop.position?.boardVersion) {
    const card = validated ?? previewCard(drop.row, groups[drop.index], drop.values)
    const placement = manual ? drop.placement : { ...drop.placement,
      index: automaticSlot(terms, card, columns[drop.index].records) }
    shown = projectMove(columns, placement, card)
  }
  const board: ComponentProps<typeof RecordBoard<RecordRow>> = {
    columns: shown, label: b('board'), emptyLabel: t('empty'), columnWidth: width, readOnly: !canMove,
    onMoveColumn: props.moveColumn, moveLabel: row => t('move') + ' · ' + name(row), rowId: row => row.id,
    pending: !!waiting || move.isPending || prompt?.drop.acl === current.scope.acl,
    onDropCheck: schema.fields[groupBy].update || taskStatus ? undefined :
      row => hold(row && { row, acl: current.scope.acl }),
    canDrop(row, column) {
      if (column.records.includes(row)) return manual
      const group = groups[columns.findIndex(item => item.id === column.id)]
      const rules = row.ruleStates?.[groupBy]
      if (!group?.active || rules?.visible === false) return false
      if (schema.fields[groupBy].update) {
        return rules?.editable !== false && (group.value === null ? !rules?.required : !rules?.optionKeys || rules.optionKeys.includes(group.value)) &&
          routes.allowed(row.values[groupBy], group.value)
      }
      if (!group.value || held && (held.row.version !== row.version || held.acl !== current.scope.acl)) return false
      if (transitions.isFetching || !transitions.data) return 'pending'
      return transitions.data.includes(group.value)
    },
    automaticIndex: manual ? undefined : (row, column) => {
      const group = groups[columns.findIndex(item => item.id === column.id)]
      return automaticSlot(terms, previewCard(row, group), column.records)
    },
    onMove(row, column, slot) {
      if (move.isPending || prompt?.drop.acl === current.scope.acl || !manual && column.records.some(item => item.id === row.id)) return
      const position = current.boardVersion ? dropPosition(current.boardVersion, row, column.records, slot) : undefined
      const next = { row, index: columns.findIndex(item => item.id === column.id), position, acl: current.scope.acl,
        placement: boardMove(columns, row, column.id, slot) }
      if (!schema.fields[groupBy].update && !column.records.includes(row)) {
        const target = groups[next.index]?.value
        if (target) wait({ ...next, target, revision: schema.revision })
      } else submit(next)
    },
    children: row => <BoardCard title={name(row)} color={fits ? props.decoration?.color(row) : undefined} onOpen={() => open(row.id)}
      row={row} schema={props.displaySchema} fields={props.extra} image={props.image} dark={dark} csrfToken={csrfToken}
      access={access(row)} saved={() => { reload(); refreshTotals() }} />,
  }
  return <>
    {routes.dialog}
    {prompt && prompt.drop.acl === current.scope.acl && <TransitionDialog {...props} row={prompt.detail} required={prompt.required} title={groups[prompt.drop.index].label}
      denied={!canSupplyFields(schema, prompt.detail, prompt.required)} pending={move.isPending} error={move.error} clear={move.reset}
      close={() => { ask(undefined); project(undefined); move.reset() }} submit={values => submit({ ...prompt.drop, values })} />}
    {result.isError && <LoadError error={result.error} dark={dark} reload={reload} />}
    {totalError && <LoadError error={totals.error ?? new RecordRequestError(409)} dark={dark}
      reload={() => { reload(); refreshTotals() }} />}
    {rightsFailure && <LoadError error={rightsFailure.error} dark={dark} reload={() => {
      for (const result of rights) if (result.isError) void result.refetch()
    }} />}
    {move.isError && !prompt && <TransitionFailure dark={dark} error={move.error}
      fallback={move.error instanceof UnconfirmedWrite ? t('unconfirmed') : isMoveTimeout(move.error) ? t('error') :
        move.error instanceof RecordRequestError && move.error.status === 403 ? b('moveDenied') : b('moveFailed')}
      onClick={() => open(move.variables.row.id)} />}
    <div className="min-h-0 flex-1 overflow-auto">
      {taskStatus ? <TaskStatusBoard schema={schema} csrfToken={csrfToken} dark={dark} open={open}
        board={board} grants={grants} groups={groups} acl={current.scope.acl} boardVersion={current.boardVersion}
        saved={refreshTotals} /> : <RecordBoard {...board} />}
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
  const summary = settings.summary
  const valid = !summary || validSummary(schema, summary)
  function close() {
    if (draft && valid) props.updateSettings?.({ analyticsBy: by, measure, summary })
    setDraft(undefined)
    props.onCloseSettings?.()
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="flex min-h-0 flex-1 flex-col overflow-auto">
      {props.settingsOpen && props.onCloseSettings && <SettingsDialog dark={dark} onClose={close} title={t('viewSettings')}>
        <div className="grid min-w-0 grid-cols-1 gap-2.5">
          {props.viewFilter}
          <Toggle dark={dark} label={i18n._('dashboard.summary')} checked={!!summary} change={checked =>
            setDraft({ ...draft, summary: checked ? {
              groupBy: by === '$all' ? [] : [by], measures: [{ op: 'count' }, ...measure !== '$count' ?
                [{ op: 'sum' as const, field: measure }, { op: 'avg' as const, field: measure }] : []],
            } : null })} />
          {summary ? <SummarySettings dark={dark} schema={schema} value={summary} change={summary => setDraft({ ...draft, summary })} /> : <>
            <Choice dark={dark} label={b('group')} items={['$all', ...fields]} value={by} change={analyticsBy => setDraft({ ...draft, analyticsBy })}
              display={key => key === '$all' ? b('all') : label(key, schema.fields[key])} />
            <Choice dark={dark} label={b('measure')} items={['$count', ...measures.map(item => item.key)]}
              display={key => measures.find(item => item.key === key)?.label ?? b('count')} value={measure}
              change={measure => setDraft({ ...draft, measure })} />
          </>}
          {!valid && <Alert dark={dark} tone="warning" title={b('invalidSource')} />}
        </div>
      </SettingsDialog>}
      {!valid ? <Alert dark={dark} tone="warning" title={b('invalidSource')} /> :
        <Chart {...props} key={JSON.stringify([schema.object, schema.revision, props.criteria, by, measure, summary])}
          summary={summary ?? undefined} by={by === '$all' ? undefined : by} measure={measure === '$count' ? undefined : measure} />}
    </section>
  </FieldSet>
}

export function useGroups(screen: Screen, criteria: Criteria, by: string | string[] | undefined, measures: { op: string; field?: string }[]) {
  return useGroupDataset(screen, criteria, by, measures, chart)
}

function useGroupDataset<T extends z.infer<typeof scopedGroups>>(screen: Screen, criteria: Criteria,
  by: string | string[] | undefined, measures: { op: string; field?: string }[], parser: z.ZodType<T>, membersOf?: Props['membersOf']) {
  const body = {
    query: criteria, membersOf, kind: by?.length ? 'chart' : 'metric', groupBy: by?.length ? (typeof by === 'string' ? [by] : by) : undefined, measures,
  }
  return useQuery({
    ...quiet, enabled: measures.length > 0, queryKey: ['crm', 'analytics', screen.schema.object, screen.schema.revision, body],
    queryFn: ({ signal }) => dataset(screen, parser, body, signal),
  })
}

function Chart(props: Props & { by?: string; measure?: string; summary?: Summary }) {
  const { criteria, dark, schema, csrfToken, by, measure, summary } = props
  const { b, t } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const [detail, show] = useState<{ group: Group; title: string }>()
  const result = useGroups(props, criteria, summary?.groupBy ?? by, summary ? summaryRequest(summary) : [
    { op: 'count' }, ...(measure ? [{ op: 'sum', field: measure }, { op: 'avg', field: measure }] : []),
  ])
  const reload = () => void result.refetch()
  usePresentationUpdates(result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError view error={result.error} dark={dark} reload={reload} busy={result.isFetching} />
  if (!result.data) return <ShellLoading foreground>{t('loading')}</ShellLoading>
  const groups = result.data.groups
  const drilldown = detail && <Drilldown {...props} {...detail} close={() => show(undefined)} />
  if (summary) {
    if (groups.some(group => group.keys.length !== summary.groupBy.length || group.values.length !== summary.measures.length)) {
      return <LoadError view dark={dark} reload={reload} busy={result.isFetching} />
    }
    return <>
      <SummaryTable schema={schema} dark={dark} title={t('analytics')} summary={summary} groups={groups}
        select={(group, title) => show({ group, title })} />
      {drilldown}
    </>
  }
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
    {groups.map(group => <Button key={JSON.stringify(group.keys)} type="button" onClick={() => show({ group, title: caption(group) })}
      className="grid cursor-pointer gap-2 rounded-md p-2 text-start hover:bg-elevated focus-visible:outline-accent">
      <span className="flex flex-wrap items-baseline gap-2">
        <span className="me-auto font-medium wrap-anywhere">{caption(group)}</span>
        {measure && <span className="text-sm text-muted tabular-nums">{b('sum')} {group.values[1] ?? '—'} · {b('avg')} {group.values[2] ?? '—'}</span>}
        <strong className="text-lg tabular-nums">{group.values[0]}</strong>
      </span>
      <span className="h-2 overflow-hidden rounded bg-elevated" aria-hidden>
        <span className="block h-full rounded bg-neutral-500"
          style={{ backgroundColor: colorAccent(props.item?.color), width: Number(group.values[0]) / max * 100 + '%' }} />
      </span>
    </Button>)}
    {drilldown}
  </div>
}

export function useDatasetRecords(screen: Screen, criteria: object, fields: string[], recordId?: string, pageSize?: number) {
  const query = { ...criteria, ...displayProjection(fields, screen.schema), includeAvatar: false, limit: pageSize ?? 50, ...pageSize && { includeTotal: true } }
  return useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'analytics', screen.schema.object, screen.schema.revision, 'records', query, recordId], initialPageParam: '',
    // Table widgets remount on source changes. Within one widget only the size changes.
    placeholderData: pageSize ? keepPreviousData : undefined,
    queryFn: ({ signal, pageParam }) => dataset(screen, details,
      { kind: 'records', recordId, query: { ...query, cursor: pageParam || undefined } }, signal),
    getNextPageParam: page => page.records.nextCursor || undefined,
  })
}

export function Drilldown({ schema, open, csrfToken, dark, group, title, close }: Screen & {
  open: (id: string) => void; group: Group; title: string; close: () => void
}) {
  const { b, t, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const key = titleKey(schema)
  const [selected, select] = useState<string[]>()
  const related = useRelatedFields(schema, selected ?? [])
  const available = listFields(related.schema)
  const fields = selected ? displayKeys(related.schema, selected).filter(field => available.includes(field)) : key ? [key] : []
  const result = useDatasetRecords({ schema: related.schema, dark, csrfToken }, group.drilldown, fields)
  const { reload, error } = useDatasetPages(result, csrfToken)
  return <Modal title={title} open onClose={close}>
    <section className="grid max-h-[75dvh] w-xl max-w-full grid-cols-1 gap-3 overflow-auto p-3">
      <header className="flex items-center justify-between gap-1">
        <h2 className="font-semibold">{title}</h2>
        {available.length > 0 && <ActionMenu label={t('more')} appearance={action} ellipsis trigger={<MoreButton aria-label={t('more')} />}
          items={[{ id: 'fields', content: <VisibleColumns dark={dark} schema={schema}
            fields={fields} available={available} change={select} /> }]} />}
      </header>
      {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
      {error ? <LoadError view dark={dark} error={error} reload={reload} busy={result.isFetching} /> :
        !result.data ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
          <RecordTable<RecordRow> label={title} emptyLabel={t('empty')} data={result.data.pages.flatMap(p => p.records.items)}
            rowId={row => row.id}
            renderCell={(row, field, value) => field === (fields.length ? key : 'record') && row.ruleStates?.[field]?.visible !== false
              ? <RecordTitleLink href={'/crm/' + schema.object + '/record/' + row.id} onOpen={() => { close(); open(row.id) }}>{value}</RecordTitleLink>
              : value}
            columns={fields.length ? fields.map(field => ({
              id: field, header: label(field, related.schema.fields[field]),
              accessorFn: (row: RecordRow) => row.ruleStates?.[field]?.visible === false ? '' :
                display(related.schema.fields[field], displayValues(row, field, related.schema.fields[field]), field) || (field === key ? row.id : ''),
            })) : [{ id: 'record', header: t('record'), accessorFn: row => row.id }]} />}
      <footer className="flex justify-end gap-2">
        {!error && result.hasNextPage && <ButtonControl appearance={dialogSecondary(dark)} label={b('more')} disabled={result.isFetching}
          onClick={() => void result.fetchNextPage()} />}
        <ButtonControl appearance={dialogSecondary(dark)} label={t('close')} onClick={close} />
      </footer>
    </section>
  </Modal>
}
