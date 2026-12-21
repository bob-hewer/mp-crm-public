import { Button } from '@base-ui/react/button'
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import { IconArrowDown, IconArrowUp, IconColumnInsertLeft, IconColumnInsertRight, IconGitBranch, IconPlus, IconSettings } from '@tabler/icons-react'
import { useContext, useState, type ComponentProps, type ReactNode } from 'react'
import type { z } from 'zod'
import type { LiveQuery } from '../record-live'
import { RecordRequestError, type RecordProjection, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { CrmField } from '../ui/CrmField'
import { CheckboxControl } from '../ui/ValueControls'
import { RecordBoard } from '../ui/records/RecordBoard'
import { RecordList } from '../ui/records/RecordList'
import { RecordCard } from '../ui/records/RecordCard'
import { RecordTable, RecordTitleLink } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, Toggle } from './BuilderFields'
import { SummarySettings, SummaryTable } from './DashboardSummary'
import { summaryRequest, validSummary, type Summary } from './dashboard-model'
import {
  automaticSlot, boardFields, boardLanes, boardPreset, boardSelection, boardTerms, chart, columnTotal, dataset, details, dimensions, dropPosition, formatMeasure,
  insertedLane, measuresFor, moveCard, scopedGroups, titleKey, type BoardRequest, type ColumnSide, type Criteria, type Group, type Lane, type Position,
} from './board-model'
import { PreferencesContext } from './preferences'
import { useBoardPages } from './useBoardPages'
import { laneAppearance, useColumnColors, type ColumnColorEditor } from './RecordColors'
import { VisibleColumns } from './RecordListDialogs'
import type { Edge } from './pipeline'
import { TransitionDialog } from './TransitionDialog'
import { usePresentationUpdates } from './presentation'
import { DatasetSubscriptions, useDatasetPages, useDatasetUpdates } from './DatasetSubscriptions'
import { quiet, type Screen, useLabels } from './runtime'
import { useFieldDisplay } from './field-display'
import { displayProjection, displayValues } from './display-path'
import { useRelatedFields } from './useRelationColumns'
import { displayKeys, label, listFields, options, valueFields, type CatalogItem, type Schema } from './schema'
import { tableMeasures, type ViewSettings } from './record-view-settings'
import { TaskStatusBoard } from './TaskStatusBoard'
import type { ColorPlan } from './record-colors'

export type PipelineColumn = {
  stage: string
  editStage?: boolean
  side?: ColumnSide
  inserted?: (key: string) => void
}

type Props = Screen & {
  open: (id: string) => void
  quickEntry?: (preset: RecordValues) => ReactNode
  createInLane?: (preset: RecordValues) => void
  criteria: Criteria
  membersOf?: BoardRequest['membersOf']
  settingsOpen?: boolean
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
  decoration?: ColorPlan
}

export function useBoardLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, action: { ...ui.action, size: 'md' } as const,
    b: (key: string) => ui.i18n._('board.' + key),
  }
}

export function CreateInColumn({ dark, label, preset, create }: {
  dark: boolean; label: string; preset?: RecordValues; create: (values: RecordValues) => void
}) {
  const { t, action } = useBoardLabels(dark)
  return <ButtonControl label={t('new') + ' · ' + label}
    iconOnly leading={<IconPlus />} disabled={!preset} appearance={{ ...action, size: 'xs' }}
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
  return commands.length ? <ActionMenu label={title} trigger={<MoreButton aria-label={title} />}
    appearance={{ ...action, size: 'xs' }} items={commands} /> : null
}

function creationColumns(schema: Schema, groupBy: string, settings?: ViewSettings) {
  const selected = settings?.groupBy === groupBy ? settings.createInOptions : undefined
  return selected ?? (groupBy === schema.views?.kanbanField ? schema.views.kanbanCreateInOptions : undefined)
}

function cardFields(schema: Schema, groupBy: string, extra: string[] = ['createdBy', 'updatedAt']) {
  const title = titleKey(schema)
  const available = listFields(schema).filter(key => key !== groupBy && key !== title)
  const allowed = new Set(available)
  const selected = displayKeys(schema, extra)
  return { available, selected, shown: selected.filter(key => allowed.has(key)) }
}

export function BoardVisibleFields({ schema, dark, groupBy, extra, change, inMenu = true }: {
  schema: Schema; dark: boolean; groupBy: string; extra?: string[]; change: (fields: string[]) => void; inMenu?: boolean
}) {
  const { available, selected } = cardFields(schema, groupBy, extra)
  return <VisibleColumns inMenu={inMenu} keepOne={false} dark={dark} schema={schema}
    available={available} fields={selected} change={next => {
      // Temporarily grouping by a previously selected field hides its value
      // on cards. Restore its slot when the user changes grouping again.
      const position = selected.indexOf(groupBy)
      change(position < 0 ? next : [...next.slice(0, position), groupBy, ...next.slice(position)])
    }} />
}

function BoardSettings({ schema, displaySchema, dark, options, fixedPipeline = false, fixedGroup, updateSettings, onCloseSettings, initialGroup }:
  Props & { initialGroup: string; displaySchema: Schema }) {
  const { i18n, b, t, input, action } = useBoardLabels(dark)
  const [draft, setDraft] = useState<ViewSettings>({})
  const settings = { ...options, ...draft }
  const pipelines = schema.pipelines?.filter(graph => graph.selector && graph.key) ?? []
  const groupBy = draft.groupBy ?? initialGroup
  const groups = boardLanes(schema, groupBy, settings, fixedPipeline, b).filter(group => !fixedGroup || group.value !== null)
  const hidden = hiddenLanes(groups, groupBy, settings)
  const selected = creationColumns(schema, groupBy, settings) ?? []
  const creation = groups.flatMap(group => group.value !== null && boardPreset(schema, groupBy, group, settings.boardPipeline) ? [group.value] : [])
  const totals = valueFields(schema).filter(key => columnTotal(schema.fields[key]))
  const total = settings.boardTotal
  const operations = total && totals.includes(total.field) && columnTotal(schema.fields[total.field])?.operations
  const active = operations && operations.includes(total.op) ? total : undefined
  function move(group: Lane, to: number) {
    const next = groups.map(item => item.value)
    next.splice(to, 0, ...next.splice(groups.indexOf(group), 1))
    setDraft({ ...draft, laneOrder: next })
  }
  function close() {
    if (Object.keys(draft).length) {
      const lanesChanged = draft.groupBy !== undefined || draft.hidden !== undefined || draft.laneOrder !== undefined
      updateSettings?.(lanesChanged ? { ...draft, groupBy, hidden: [...hidden] } : draft)
    }
    onCloseSettings?.()
  }
  return <Modal open onClose={close} title={t('viewSettings')}>
    <div className="grid max-h-[80dvh] w-[30rem] max-w-full grid-cols-1 gap-3 overflow-auto p-3">
      {!fixedPipeline && !fixedGroup && <Choice dark={dark} label={b('group')} items={boardFields(schema)} display={key => label(key, schema.fields[key])}
        value={groupBy} change={value => setDraft({ ...draft, groupBy: value, hidden: [], laneOrder: [],
          createInOptions: [], ...(settings.boardPipeline && { boardPipeline: '' }) })} />}
      <Choice dark={dark} label={b('order')} items={['automatic', 'manual']} display={b}
        value={settings.boardOrder ?? 'automatic'} change={value => setDraft({ ...draft, boardOrder: value === 'manual' ? 'manual' : 'automatic' })} />
      {!fixedPipeline && !!settings.boardPipeline && <Choice dark={dark} label={b('pipeline')}
        items={['$all', ...pipelines.map(graph => graph.key)]} value={settings.boardPipeline || '$all'}
        display={key => key === '$all' ? b('allPipelines') : pipelines.find(graph => graph.key === key)?.label ?? key}
        change={value => setDraft({ ...draft, boardPipeline: value === '$all' ? '' : value })} />}
      {creation.length > 0 && <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum"
        label={i18n._('builder.kanbanCreateInOptions')}>
        {control => <MultiChoiceControl {...control} items={creation}
          itemLabels={Object.fromEntries(groups.flatMap(group => group.value === null ? [] : [[group.value, group.label]]))}
          value={selected} placeholder={selected.length ? undefined : i18n._('builder.allColumns')}
          emptyLabel={t('empty')} removeLabel={t('remove')}
          onValueChange={createInOptions => setDraft({ ...draft, groupBy, createInOptions })} />}
      </CrmField>}
      <BoardVisibleFields inMenu={false} dark={dark} schema={displaySchema} groupBy={groupBy}
        extra={settings.extra} change={extra => setDraft({ ...draft, extra })} />
      {!!totals.length && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Choice dark={dark} label={t('columnTotal')} items={['$none', ...totals]} value={active?.field ?? '$none'}
          display={key => key === '$none' ? t('total.none') : label(key, schema.fields[key])}
          change={field => {
            const source = columnTotal(schema.fields[field])
            setDraft({ ...draft, boardTotal: source ? { field, op: source.operations[0] } : null })
          }} />
        {active && operations && <Choice dark={dark} label={b('measure')} items={operations} value={active.op}
          display={op => t('total.' + op)} change={value => {
            const op = operations.find(item => item === value)
            if (op) setDraft({ ...draft, boardTotal: { ...active, op } })
          }} />}
      </div>}
      <h2 className="font-semibold">{t('visibleLanes')}</h2>
      <div className="max-h-[35dvh] overflow-auto">
        <RecordList label={t('visibleLanes')} emptyLabel={t('empty')} data={groups} rowId={group => JSON.stringify(group.value)}
          moveLabel={group => t('move') + ' · ' + group.label} onReorder={(group, _, to) => move(group, to)}>
          {group => {
            const index = groups.indexOf(group)
            const visible = !hidden.has(group.value)
            return <div className="flex min-w-0 flex-1 items-center gap-1">
              <CheckboxControl appearance={{ ...input, variant: 'none' }} label={group.label} checked={visible}
                disabled={visible && hidden.size + 1 === groups.length} onCheckedChange={checked => {
                  const next = new Set(hidden)
                  if (checked) next.delete(group.value)
                  else next.add(group.value)
                  setDraft({ ...draft, hidden: [...next] })
                }} />
              <span className="ms-auto" />
              <ButtonControl label={i18n._('builder.moveUp') + ' · ' + group.label} appearance={action} iconOnly leading={<IconArrowUp />}
                disabled={!index} onClick={() => move(group, index - 1)} />
              <ButtonControl label={i18n._('builder.moveDown') + ' · ' + group.label} appearance={action} iconOnly leading={<IconArrowDown />}
                disabled={index === groups.length - 1} onClick={() => move(group, index + 1)} />
            </div>
          }}
        </RecordList>
      </div>
      <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />
    </div>
  </Modal>
}

function hiddenLanes(groups: Lane[], groupBy: string, settings?: ViewSettings) {
  const omitted = settings?.groupBy && settings.groupBy !== groupBy ? [] : settings?.hidden
  const hidden = new Set(groups.filter(group => omitted?.includes(group.value)).map(group => group.value))
  if (hidden.size === groups.length) hidden.clear()
  return hidden
}

function boardTotal(schema: Schema, setting: ViewSettings['boardTotal']) {
  // An explicit null turns off the object default for this view.
  if (setting !== undefined) return setting
  const defaults = schema.views
  if (defaults?.kanbanTotalField && defaults.kanbanTotalOperation) {
    return { field: defaults.kanbanTotalField, op: defaults.kanbanTotalOperation }
  }
}

export function Board(input: Props) {
  const { dark, schema } = input
  const options = { ...input.options, boardTotal: boardTotal(schema, input.options?.boardTotal) }
  const props = { ...input, options }
  const { i18n, b, t } = useBoardLabels(dark)
  const fields = boardFields(schema)
  const groupBy = input.fixedGroup ?? (options?.groupBy && fields.includes(options.groupBy) ? options.groupBy : fields[0])
  const colors = useColumnColors(input, input.editCatalog && groupBy ? schema.fields[groupBy] : undefined)
  const related = useRelatedFields(schema, options.extra ?? [])
  if (!groupBy) return <p className="m-auto">{t('noFields')}</p>
  const criteria = boardSelection(schema, props.criteria, options?.boardPipeline)
  const all = boardLanes(schema, groupBy, options, !!input.fixedPipeline, b).filter(group => !input.fixedGroup || group.value !== null)
  const hidden = hiddenLanes(all, groupBy, options)
  const groups = all.filter(group => !hidden.has(group.value))
  const moveColumn = input.updateSettings && ((from: number, to: number) => {
    const visible = groups.map(group => group.value)
    visible.splice(to, 0, ...visible.splice(from, 1))
    let index = 0
    // Keep hidden stages in their saved slots when reordering the visible subset.
    const laneOrder = all.map(group => hidden.has(group.value) ? group.value : visible[index++])
    input.updateSettings?.({ groupBy, laneOrder })
  })
  const { shown: extra } = cardFields(related.schema, groupBy, options.extra)
  const identity = [schema.object, schema.revision, groupBy, props.membersOf, criteria, options?.boardOrder, props.order, groups.map(g => g.value), extra, props.decoration?.fields]
  return <FieldSet usage="admin" locale={i18n.locale}>
    {colors.error && <LoadError dark={dark} error={colors.error} reload={colors.reload} />}
    {colors.dialog}
    {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
    {props.settingsOpen && props.onCloseSettings && <BoardSettings key={schema.revision} {...props}
      displaySchema={related.schema} initialGroup={groupBy} />}
    {!criteria || !groups.length ? <Alert dark={dark} tone="error" title={b('pipelineMissing')} /> :
      related.loading ? <ShellLoading>{t('loading')}</ShellLoading> :
      <DatasetSubscriptions csrfToken={props.csrfToken} mode={props.membersOf ? 'changes' : 'periodic'}>
        <Columns {...props} all={all} displaySchema={related.schema} colorEditor={colors.editor} moveColumn={moveColumn} criteria={criteria}
          key={JSON.stringify(identity)} groupBy={groupBy} groups={groups} extra={extra} />
      </DatasetSubscriptions>}
  </FieldSet>
}

export function LoadError({ error, dark, reload, inline }: { error: unknown; dark: boolean; reload: () => void; inline?: boolean }) {
  const { t, b, problem } = useBoardLabels(dark)
  const title = error instanceof RecordRequestError && error.status === 413 ? b('narrow') : problem(error)
  return <Alert inline={inline} dark={dark} tone="error" title={title + ' · ' + t('reload')} onClick={reload} />
}

type Drop = { row: RecordRow; index: number; slot: number; acl: number; position?: Position; values?: RecordValues }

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
    measure: { field, op },
    format(count: number, value?: Group['values'][number]) {
      // An empty lane can have no group. Do not turn an unavailable measure
      // on a populated lane into a zero.
      const empty = !count && (op === 'sum' || op === 'count') ? 0 : null
      return {
        label: title === operation ? title : title + ' · ' + operation,
        value: formatMeasure(value ?? empty, unit, i18n.locale, op === 'count' ? undefined : model, field, display),
      }
    },
  }
}

function Columns(props: Props & {
  groupBy: string; groups: Lane[]; all: Lane[]; extra: string[]; moveColumn?: (from: number, to: number) => void
  displaySchema: Schema
  colorEditor?: ColumnColorEditor
}) {
  const { schema, groupBy, open, dark, csrfToken, criteria } = props
  const { b, t } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const { groups } = props
  const total = useBoardTotal(schema, props.options?.boardTotal, dark)
  // One grouped request covers the complete selection, including unloaded cards.
  const totals = useGroupDataset(props, criteria, groupBy, total ? [total.measure] : [],
    props.membersOf ? scopedGroups : chart, props.membersOf)
  const { kanbanColumnWidth } = useContext(PreferencesContext)
  const width = props.kanbanWidth ?? kanbanColumnWidth
  const canMove = !!props.item?.actions.includes('update')
  const title = titleKey(schema)
  const manual = props.options?.boardOrder === 'manual'
  const terms = manual || !canMove ? [] : boardTerms(schema, props.order)
  const included = [title, groupBy, ...props.extra, ...terms.map(term => term.key)].filter((key): key is string => !!key && !!props.displaySchema.fields[key])
  const projection = displayProjection([...new Set([...included, ...(props.decoration?.fields ?? [])])], props.displaySchema)
  const fits = projection.fields.length + (projection.relatedFields?.length ?? 0) <= 1000
  const base: BoardRequest = {
    object: schema.object, groupBy, manual: manual || undefined, membersOf: props.membersOf,
    query: { ...criteria, sort: manual ? undefined : props.order, ...(fits ? projection : displayProjection([...new Set(included)], props.displaySchema)),
      includeAvatar: false, limit: Math.max(1, Math.min(30, Math.floor(200 / groups.length))) },
  }
  const { result, pages } = useBoardPages(props, base, groups)
  const current = result.data
  const reload = () => void result.refetch()
  const refreshTotals = () => { if (total) void totals.refetch() }
  useDatasetUpdates(current?.scope, csrfToken, reload)
  useDatasetUpdates(totals.data?.scope, csrfToken, refreshTotals)
  const [prompt, ask] = useState<{ edge: Edge; detail: RecordProjection; drop: Drop }>()
  const move = useMutation({
    ...quiet,
    mutationFn: ({ row, index, position, values }: Drop) => {
      if (!canMove || !groups[index].active) throw new RecordRequestError(403)
      return moveCard(props, row, groupBy, groups[index].value, position, values)
    },
    async onSuccess(resultRow, drop) {
      if ('edge' in resultRow) { ask({ ...resultRow, drop }); return }
      ask(undefined)
      refreshTotals()
      await result.refetch()
    },
    onError(reason) {
      if (reason instanceof RecordRequestError && reason.status === 409 && reason.code !== 'PIPELINE_CAPACITY') {
        ask(undefined)
        void result.refetch()
        refreshTotals()
      }
    },
  })
  if (result.isError) return <LoadError error={result.error} dark={dark} reload={reload} />
  if (!current) return <ShellLoading>{t('loading')}</ShellLoading>
  const totalError = total && (totals.isError || totals.data && (totals.data.scope.acl !== current.scope.acl ||
    totals.data.groups.some(group => group.keys.length !== 1 || group.values.length !== 1)))
  const byLane = new Map(totals.data?.groups.map(group => [group.keys[0], group.values[0]]))
  const previewCard = (row: RecordRow, group: Lane, values?: RecordValues) =>
    ({ ...row, values: { ...row.values, ...values, [groupBy]: group.value } })
  const taskStatus = schema.object === 'Task' && groupBy === 'status'
  const pipeline = props.fixedPipeline || props.options?.boardPipeline ? schema.pipelines?.find(graph =>
    graph.field === groupBy && graph.key === (props.options?.boardPipeline ?? '')) : undefined
  const available = pipeline && pipeline.stages.length < 200 && (props.colorEditor?.canAppend ||
    options(schema.fields[groupBy]).some(item => item.active && !pipeline.stages.includes(item.key)))
  const columns = groups.map((group, index) => {
    const first = current.columns[index]
    const records = [...first.items]
    const page = pages.get(index)
    // Keep the cache authoritative. A failed operation simply drops this overlay.
    const optimistic = !taskStatus && move.isPending && move.variables
    if (optimistic && current.boardVersion === optimistic.position?.boardVersion && current.scope.acl === optimistic.acl) {
      const source = records.findIndex(item => item.id === optimistic.row.id)
      if (source !== -1) records.splice(source, 1)
      if (index === optimistic.index) {
        const card = previewCard(optimistic.row, group, optimistic.values)
        records.splice(manual ? optimistic.slot : automaticSlot(terms, card, records), 0, card)
      }
    }
    const stage = group.value
    const preset = (props.createInLane || props.quickEntry) && props.item?.actions.includes('create') &&
      boardPreset(schema, groupBy, group, props.options?.boardPipeline, creationColumns(schema, groupBy, props.options))
    const appearance = laneAppearance(group, props.colorEditor)
    const commands: Command[] = []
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
    } else if (stage !== null && !pipeline && props.colorEditor?.keys.has(stage)) {
      const editor = props.colorEditor
      const option = { key: stage, name: group.label, color: group.color }
      commands.push({ id: 'settings', label: b('columnSettings'), icon: <IconSettings size={16} />,
        disabled: editor.pending, onClick: () => editor.open(option) })
      if (editor.canAppend && !editor.pipelineBound && !editor.pending) commands.push(...insertColumnCommands(b, side =>
        editor.open({ ...option, side, inserted: key => inserted(side, key) })))
    }
    return {
      id: 'column-' + index, label: group.label, total: first.total, records, ...appearance, heading: group.label,
      quickEntry: preset && props.quickEntry?.(preset),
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
  const board: ComponentProps<typeof RecordBoard<RecordRow>> = {
    columns, label: b('board'), emptyLabel: t('empty'), columnWidth: width, readOnly: !canMove,
    onMoveColumn: props.moveColumn, moveLabel: row => t('move') + ' · ' + name(row), rowId: row => row.id,
    pending: move.isPending || prompt?.drop.acl === current.scope.acl,
    automaticIndex: manual ? undefined : (row, column) => {
      const group = groups[columns.findIndex(item => item.id === column.id)]
      return automaticSlot(terms, previewCard(row, group), column.records)
    },
    onMove(row, column, slot) {
      if (move.isPending || prompt?.drop.acl === current.scope.acl || !manual && column.records.some(item => item.id === row.id)) return
      const position = current.boardVersion ? dropPosition(current.boardVersion, row, column.records, slot) : undefined
      move.mutate({ row, index: columns.findIndex(item => item.id === column.id), slot, position, acl: current.scope.acl })
    },
    children: row => <RecordCard title={name(row)} color={fits ? props.decoration?.color(row) : undefined} onOpen={() => open(row.id)}
      subtitle={props.extra[0] && value(row, props.extra[0])}
      summary={value(row, groupBy)}
      footer={props.extra.slice(1).map(key => value(row, key)).filter(Boolean).join(' · ')} />,
  }
  return <>
    {prompt && prompt.drop.acl === current.scope.acl && <TransitionDialog {...props} row={prompt.detail} edge={prompt.edge} title={groups[prompt.drop.index].label}
      pending={move.isPending} error={move.error} clear={move.reset} close={() => { ask(undefined); move.reset() }}
      submit={values => move.mutate({ ...prompt.drop, values })} />}
    {totalError && <LoadError error={totals.error ?? new RecordRequestError(409)} dark={dark}
      reload={() => { reload(); refreshTotals() }} />}
    {move.isError && !prompt && <Alert dark={dark} tone="error" title={move.error instanceof RecordRequestError && move.error.code === 'PIPELINE_CAPACITY'
        ? t('capacity') : b('moveFailed')} onClick={() => open(move.variables.row.id)} />}
    <div className="min-h-0 flex-1 overflow-auto">
      {taskStatus ? <TaskStatusBoard schema={schema} csrfToken={csrfToken} dark={dark} open={open}
        board={board} groups={groups} acl={current.scope.acl} boardVersion={current.boardVersion}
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
    <section className="min-h-0 flex-1 overflow-auto">
      {props.settingsOpen && props.onCloseSettings && <Modal open onClose={close} title={t('viewSettings')}>
        <div className="grid max-h-[80dvh] w-96 max-w-full grid-cols-1 gap-3 overflow-auto p-3">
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
          <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />
        </div>
      </Modal>}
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
  if (result.isError) return <LoadError error={result.error} dark={dark} reload={reload} />
  if (!result.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const groups = result.data.groups
  const drilldown = detail && <Drilldown {...props} {...detail} close={() => show(undefined)} />
  if (summary) {
    if (groups.some(group => group.keys.length !== summary.groupBy.length || group.values.length !== summary.measures.length)) {
      return <LoadError error={undefined} dark={dark} reload={reload} />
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
        <span className="block h-full rounded bg-record-selection" style={{ width: Number(group.values[0]) / max * 100 + '%' }} />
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
        {available.length > 0 && <ActionMenu label={t('more')} appearance={action} trigger={<MoreButton aria-label={t('more')} />}
          items={[{ id: 'fields', content: <VisibleColumns dark={dark} schema={schema}
            fields={fields} available={available} change={select} /> }]} />}
      </header>
      {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
      {error ? <LoadError dark={dark} error={error} reload={reload} /> :
        !result.data ? <ShellLoading>{t('loading')}</ShellLoading> :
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
