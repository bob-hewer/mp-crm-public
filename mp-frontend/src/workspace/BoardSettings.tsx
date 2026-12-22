import { IconGripVertical } from '@tabler/icons-react'
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { SettingsDialog } from '../ui/SettingsDialog'
import { CheckboxControl, SwitchControl } from '../ui/ValueControls'
import { colorAccent } from '../ui/catalog-colors'
import { RecordList } from '../ui/records/RecordList'
import { Alert } from '../ui/feedback/Feedback'
import { ColorControls } from './RecordColors'
import type { ColorView } from './record-colors'
import { Choice } from './BuilderFields'
import { columnTotal, type Lane } from './board-model'
import type { ViewSettings } from './record-view-settings'
import { useLabels } from './runtime'
import { label, valueFields, type Schema } from './schema'

type Column = Pick<Lane, 'value' | 'label' | 'color'> & { fixed?: boolean }
type Props = {
  schema: Schema
  dark: boolean
  options: ViewSettings
  groupBy: string
  groups: Column[]
  grouping?: ReactNode
  fields: ReactNode
  source?: ReactNode
  viewFilter?: ReactNode
  creation: string[]
  quickEntry?: boolean
  order: boolean
  colorViews?: ColorView[]
  stage?: string
  displayError?: unknown
  fixedOrder?: boolean
  updateSettings: (patch: ViewSettings) => void
  close: () => void
}

export function hiddenLanes(groups: Column[], groupBy: string, settings?: ViewSettings) {
  const omitted = settings?.groupBy && settings.groupBy !== groupBy ? [] : settings?.hidden
  const hidden = new Set(groups.filter(group => omitted?.includes(group.value)).map(group => group.value))
  if (hidden.size === groups.length) hidden.clear()
  return hidden
}

// Moving a visible subset must keep the hidden lanes in their saved slots.
// This order never changes the source catalog, graph or task stages.
export function reorderedLanes(groups: Column[], hidden: Set<Lane['value']>, from: number, to: number) {
  const visible = groups.filter(group => !hidden.has(group.value)).map(group => group.value)
  visible.splice(to, 0, ...visible.splice(from, 1))
  let index = 0
  return groups.map(group => hidden.has(group.value) ? group.value : visible[index++])
}

export function allowsQuickEntry(options: ViewSettings | undefined, column: string) {
  return options?.quickEntry !== false && !options?.quickEntryHidden?.includes(column)
}

function VisibleLanes({ groups, groupBy, dark, options, updateSettings, fixedOrder, quickEntry, creation }: Props) {
  const { t, input, i18n } = useLabels(dark)
  const hidden = hiddenLanes(groups, groupBy, options)
  const visible = groups.filter(group => !hidden.has(group.value))
  const entryLabel = i18n._('tasks.quickEntry')
  const showEntry = quickEntry && creation.length > 0
  function move(group: Column, to: number) {
    const target = groups[to]
    if (target.fixed) return
    const laneOrder = hidden.has(group.value) || hidden.has(target.value)
      ? reorderedLanes(groups, new Set(), groups.indexOf(group), to)
      : reorderedLanes(groups, hidden, visible.indexOf(group), visible.indexOf(target))
    updateSettings({ groupBy, laneOrder })
  }
  return <section className="grid min-w-0 grid-cols-1 gap-1.5">
    <div className="flex flex-wrap items-center justify-between gap-1 px-1">
      <h3 className="font-medium">{t('visibleLanes')}</h3>
      {showEntry && <SwitchControl appearance={{ ...input, variant: 'none', size: 'sm' }} label={entryLabel}
        checked={options.quickEntry !== false} onCheckedChange={quickEntry => updateSettings({ quickEntry })} />}
    </div>
    <RecordList label={t('visibleLanes')} emptyLabel={t('empty')} data={groups} rowId={group => JSON.stringify(group.value)}
      dragSurface canMove={group => !fixedOrder && !group.fixed}
      moveLabel={group => t('move') + ' · ' + group.label} onReorder={(group, _, to) => move(group, to)}>
      {group => {
        const shown = !hidden.has(group.value)
        const column = group.value
        const canCreate = column !== null && creation.includes(column) &&
          (!options.createInOptions?.length || options.createInOptions.includes(column))
        return <div className="flex min-w-0 flex-1 items-center gap-2 pe-2">
          <CheckboxControl appearance={{ ...input, variant: 'none', size: 'sm' }} label={group.label} checked={shown}
            disabled={shown && visible.length === 1} onCheckedChange={checked => {
              const next = new Set(hidden)
              if (checked) next.delete(group.value)
              else next.add(group.value)
              updateSettings({ groupBy, hidden: [...next] })
            }}>{false}</CheckboxControl>
          <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: colorAccent(group.color) ?? 'var(--color-slate-500)' }} />
          <span className="me-auto truncate select-none">{group.label}</span>
          {showEntry && column !== null && <SwitchControl hideLabel label={entryLabel + ' · ' + group.label}
            appearance={{ ...input, variant: 'none', size: 'sm' }} disabled={!canCreate || options.quickEntry === false}
            checked={canCreate && allowsQuickEntry(options, column)} onCheckedChange={checked => {
              const excluded = new Set(options.quickEntryHidden)
              if (checked) excluded.delete(column)
              else excluded.add(column)
              updateSettings({ groupBy, quickEntryHidden: [...excluded] })
            }} />}
          {!fixedOrder && !group.fixed && <IconGripVertical aria-hidden size={11} className="pointer-events-none shrink-0 text-muted" />}
        </div>
      }}
    </RecordList>
  </section>
}

export function boardTotal(schema: Schema, setting: ViewSettings['boardTotal']) {
  // An explicit null turns off the object default for this view.
  if (setting !== undefined) return setting
  const defaults = schema.views
  if (defaults?.kanbanTotalField && defaults.kanbanTotalOperation) {
    return { field: defaults.kanbanTotalField, op: defaults.kanbanTotalOperation }
  }
}

type SourceStatus = { dirty?: boolean; busy?: boolean }
const SourceGuard = createContext<((status: SourceStatus) => void) | undefined>(undefined)

// Display edits autosave. A versioned source editor in the same window
// still owns its draft, validation, outstanding request and confirmation.
export function useBoardSourceGuard(dirty: boolean, busy: boolean) {
  const report = useContext(SourceGuard)
  useLayoutEffect(() => {
    if (!report) return
    report({ dirty, busy })
    return () => report({})
  }, [report, dirty, busy])
}

export function BoardSettings(props: Props) {
  const { schema, dark, groupBy, options, groups, creation, updateSettings } = props
  const [status, report] = useState<SourceStatus>({})
  const { i18n, t, problem } = useLabels(dark)
  const b = (key: string) => i18n._('board.' + key)
  const totals = valueFields(schema).filter(key => columnTotal(schema.fields[key]))
  const total = boardTotal(schema, options.boardTotal)
  const operations = total && totals.includes(total.field) && columnTotal(schema.fields[total.field])?.operations
  const active = operations && operations.includes(total.op) ? total : undefined
  const names = Object.fromEntries(groups.flatMap(group => group.value === null ? [] : [[group.value, group.label]]))
  const selected = options.createInOptions?.filter(value => creation.includes(value)) ?? []
  const fields = <div className="min-w-0 self-end">{props.fields}</div>
  return <SettingsDialog title={t('viewSettings')} dark={dark} onClose={props.close} {...status}>
    <div className="grid min-w-0 grid-cols-1 items-start gap-2.5 @lg:grid-cols-2">
      {props.grouping}
      {props.order && <Choice dark={dark} label={b('order')} items={['automatic', 'manual']} display={b}
        value={options.boardOrder ?? 'automatic'} change={value => updateSettings({ boardOrder: value === 'manual' ? 'manual' : 'automatic' })} />}
      {!!creation.length && <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum"
        label={i18n._('builder.kanbanCreateInOptions')}>
        {control => <MultiChoiceControl {...control} width="full" items={creation} itemLabels={names}
          value={selected} placeholder={selected.length ? undefined : creation.length === 1 ? names[creation[0]] : i18n._('builder.allColumns')}
          emptyLabel={t('empty')} removeLabel={t('remove')}
          onValueChange={createInOptions => updateSettings({ groupBy, createInOptions })} />}
      </CrmField>}
      {!!props.grouping && fields}
      {!!totals.length && <div className="grid min-w-0 grid-cols-1 items-start gap-2.5 @lg:col-span-2 @lg:grid-cols-2">
        <Choice dark={dark} label={t('columnTotal')} items={['$none', ...totals]} value={active?.field ?? '$none'}
          display={key => key === '$none' ? t('total.none') : label(key, schema.fields[key])}
          change={field => {
            const source = columnTotal(schema.fields[field])
            updateSettings({ boardTotal: source ? { field, op: source.operations[0] } : null })
          }} />
        <Choice dark={dark} label={b('measure')} items={operations || []} value={active?.op ?? ''} disabled={!active}
          display={op => t('total.' + op)} change={value => {
            const op = operations && operations.find(item => item === value)
            if (active && op) updateSettings({ boardTotal: { ...active, op } })
          }} />
      </div>}
    </div>
    <ColorControls dark={dark} schema={schema} views={props.colorViews ?? []} stage={props.stage}
      initial={options.boardColors} change={boardColors => updateSettings({ boardColors })} />
    {!!props.displayError && <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(props.displayError)} />}
    <SourceGuard value={report}>{props.source}</SourceGuard>
    {props.viewFilter}
    {!props.grouping && fields}
    {!!groups.length && <VisibleLanes {...props} />}
  </SettingsDialog>
}
