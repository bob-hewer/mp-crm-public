import { useMutation, useQuery } from '@tanstack/react-query'
import { IconArrowDown, IconArrowLeft, IconArrowRight, IconArrowUp, IconDots, IconGripVertical, IconPlus, IconSettings, IconX } from '@tabler/icons-react'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Popover } from '@base-ui/react/popover'
import { ControlPortalContext, popupSurface } from '../ui/control-portal'
import { NumberControl } from '../ui/ValueControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import {
  acceptsWidget, blank, eligible, layoutTitle, move, moveSection, placeField, readLayout, removePlacement, removeSection,
  sectionFields, sectionGroups, sections, setPlacement, startTab, transferWidget, type Location, type Variant,
} from './card-layout-model'
import { VisibleFields } from '../ui/VisibleFields'
import { cleanRows, prepareLayout, sectionRows, showField, tiles } from './layout-rows'
import { LayoutPosition } from './LayoutPosition'
import { WidgetSettings } from './DashboardSettings'
import { Filter } from './Filter'
import { ColumnSettings, SortDialog } from './RecordListDialogs'
import { group, label, objectKey, type Layout, type LayoutGroup, type Placement, type RelationTable } from './schema'
import { catalogQuery, schemaQuery, useLabels, useSubject, type Screen } from './runtime'
import { useRelationColumns } from './useRelationColumns'

export type LayoutToolsProps = Screen & {
  layout: Layout; location: Location; variant: Variant; templates?: Partial<Record<'compact' | 'detail', string>>
  capacity: number; dimensions?: { units: number; max: number }; main: boolean; kind: 'main' | 'tab' | 'section' | 'widget' | 'field' | 'row'
  addSection?: () => void
  onApply: (layout: Layout, tab: number) => void
}

export function LayoutTools({ caption, className = '', ...props }: LayoutToolsProps & { caption: string; className?: string }) {
  const portal = useContext(ControlPortalContext)
  const [open, show] = useState(false)
  const Icon = props.kind === 'tab' ? IconDots : props.kind === 'field' ? IconSettings : IconGripVertical
  return <Popover.Root open={open} onOpenChange={show}>
    <LayoutPosition {...props}>
      <Popover.Trigger aria-label={caption} className={'flex size-control-sm shrink-0 cursor-pointer items-center justify-center ' +
        'rounded-md text-muted hover:bg-elevated hover:text-content data-popup-open:bg-elevated data-popup-open:text-accent ' + className}>
        <Icon aria-hidden className="size-icon-sm" />
      </Popover.Trigger>
    </LayoutPosition>
    <Popover.Portal container={portal}>
      <Popover.Positioner align="start" sideOffset={4} collisionPadding={8} className="z-20">
        <Popover.Popup aria-label={caption} data-layout-tools={props.kind} className={popupSurface +
          ' grid max-h-(--available-height) w-80 max-w-(--available-width) grid-cols-1 gap-2 overflow-auto rounded-lg p-2.5'}>
          <LayoutOptions {...props} close={() => show(false)} />
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

function Position({ dark, index, length, horizontal, onMove }: {
  dark: boolean; index: number; length: number; horizontal?: boolean; onMove: (next: number) => void
}) {
  const { t, input } = useLabels(dark)
  const appearance = { ...input, variant: 'subtle', tone: 'content' } as const
  return <>
    <ButtonControl iconOnly leading={horizontal ? <IconArrowLeft /> : <IconArrowUp />} appearance={appearance}
      label={t(horizontal ? 'left' : 'up')} disabled={index === 0} onClick={() => onMove(index - 1)} />
    <ButtonControl iconOnly leading={horizontal ? <IconArrowRight /> : <IconArrowDown />} appearance={appearance}
      label={t(horizontal ? 'right' : 'down')} disabled={index === length - 1} onClick={() => onMove(index + 1)} />
  </>
}

function Stepper({ dark, name, value, min, max, step = 1, set }: {
  dark: boolean; name: string; value: number; min: number; max: number; step?: number; set: (value: number) => void
}) {
  const { t } = useLabels(dark)
  return <CrmField widthUnits="full" standalone label={t(name)} dark={dark} fieldType="integer">
    {control => <NumberControl {...control} min={min} max={max} step={step} increase={t('up')} decrease={t('down')}
      value={value} onValueChange={next => { if (next !== null && Number.isInteger(next)) set(next) }} />}
  </CrmField>
}

function toMany(relation?: string) {
  return relation === 'many' || relation === 'parents'
}

function FieldOptions({ dark, schema, csrfToken, name, widget, change, linear, dimensions }: Screen & {
  name: string; widget: LayoutGroup; linear: boolean; dimensions?: { units: number; max: number }; change: (settings?: Placement) => void
}) {
  const { t, i18n, input, problem } = useLabels(dark)
  const options = widget.settings?.[name] ?? {}
  const field = schema.fields[name]
  const view = options.relationView ?? (widget.widget === 'relations' ? 'rows' : 'tags')
  const targets = field.targets ?? []
  const [selected, select] = useState('')
  const [editing, configure] = useState<'columns' | 'filter' | 'sort'>()
  const [expanded, expand] = useState(false)
  const target = targets.includes(selected) ? selected : targets[0] ?? ''
  const table = toMany(field.relation) && view === 'table'
  const available = objectKey.safeParse(target).success
  const source = useQuery({ ...schemaQuery(useSubject(), target, i18n.locale), enabled: table && available })
  const [include, chooseLink] = useState('')
  const settings = options.tables?.[target]
  const columns = useRelationColumns(table && available && !source.isError ? source.data : undefined, settings, expanded, include)
  const close = () => configure(undefined)
  function applyTable(next: RelationTable) {
    const tables = { ...options.tables }
    if (Object.values(next).some(value => value !== undefined)) tables[target] = next
    else delete tables[target]
    change({ ...options, tables: Object.keys(tables).length ? tables : undefined })
    close()
  }
  return <div className="grid min-w-0 grid-cols-1 gap-2">
    <TextEntry dark={dark} label={t('placementTitle')} required={false} value={options.title ?? ''}
      change={title => change({ ...options, title: title || undefined })} />
    {linear && <Choice dark={dark} label={t('placementStyle')} items={['inheritStyle', 'linear', 'tile']}
      display={t} value={options.style ?? 'inheritStyle'} change={style => change({ ...options,
        style: style === 'linear' || style === 'tile' ? style : undefined })} />}
    {dimensions && <Stepper dark={dark} name="placementUnits" min={1} max={dimensions.max} value={dimensions.units}
      set={units => change({ ...options, units })} />}
    {linear && (options.style ?? widget.style) === 'linear' &&
      <Stepper dark={dark} name="placementLabelWidth" min={64} max={320} step={4} value={options.labelWidth ?? widget.labelWidth}
        set={labelWidth => change({ ...options, labelWidth })} />}
    {toMany(field.relation) && <>
      <Choice dark={dark} label={t('relationView')} items={['table', 'rows', 'tags']} display={t}
        value={view} change={relationView => {
          if (relationView === 'rows' || relationView === 'tags' || relationView === 'table') change({ ...options, relationView })
        }} />
      <Toggle dark={dark} label={t('allowAdd')} checked={options.allowAdd !== false}
        change={allowAdd => change({ ...options, allowAdd })} />
    </>}
    {table && <>
      {targets.length > 1 && <Choice dark={dark} label={t('relatedObject')} items={targets} value={target}
        change={target => { select(target); expand(false); chooseLink('') }} />}
      <Toggle dark={dark} label={t('expandedTable')} checked={expanded} change={expand} />
      {!available ? <p>{t('noFields')}</p> : source.isError ? <>
        <Alert dark={dark} tone="error" title={problem(source.error)} />
        <ButtonControl label={t('retry')} appearance={input} onClick={() => void source.refetch()} />
      </> : !columns || columns.loading ? <ShellLoading>{t('loading')}</ShellLoading> :
        <ButtonControl label={t(columns.available.length ? 'columns' : 'noFields')} appearance={input}
          disabled={!columns.available.length} onClick={() => configure('columns')} />}
      {!!columns?.links.length && source.data &&
        <Choice dark={dark} label={t('relatedColumnSource')} items={['$local', ...columns.links]}
          value={columns.links.includes(include) ? include : '$local'}
          display={key => key === '$local' ? t('localColumns') : label(key, columns.fields[key])} change={chooseLink} />}
      {columns?.failed && <>
        <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} />
        <ButtonControl label={t('retry')} appearance={input} onClick={columns.retry} />
      </>}
      {columns && source.data && <>
        <ButtonControl label={t('filter')} appearance={input} onClick={() => configure('filter')} />
        <ButtonControl label={t('sortOrder')} appearance={input} onClick={() => configure('sort')} />
        {editing === 'filter' && <Filter dark={dark} csrfToken={csrfToken} schema={source.data} value={settings?.filter}
          onClose={close} onApply={filter => applyTable({ ...settings, filter: filter && z.record(z.string(), z.json()).parse(filter) })} />}
        {editing === 'sort' && <SortDialog dark={dark} csrfToken={csrfToken} schema={source.data}
          available={columns.available.filter(key => !key.includes('.'))} order={settings?.sort}
          close={close} apply={sort => applyTable({ ...settings, sort: sort && [...sort] })} />}
        {editing === 'columns' && <ColumnSettings dark={dark} csrfToken={csrfToken} schema={{ ...source.data, fields: columns.fields }}
          available={columns.available} fields={columns.columns} relatedTable settings={{ totals: settings?.totals }} close={close}
          styles={Object.fromEntries(Object.entries(columns.widths).map(([key, width]) => [key, { width }]))}
          apply={(fields, styles, patch) => {
            // An inaccessible imported column is not an explicit removal.
            // Keep its slot and width even if a linked schema is unavailable.
            const visible = new Set(columns.available)
            const previous = expanded ? settings?.expandedColumns ?? settings?.columns : settings?.columns
            const sizes = expanded ? settings?.expandedWidths ?? settings?.widths : settings?.widths
            const retained = [...fields]
            previous?.forEach((key, index) => { if (!visible.has(key)) retained.splice(index, 0, key) })
            const widths = Object.fromEntries(Object.entries(sizes ?? {}).filter(([key]) => !visible.has(key)))
            for (const key of fields) {
              const width = styles[key]?.width
              if (width !== undefined) widths[key] = width
            }
            const totals = { ...settings?.totals }
            if (patch.totals) {
              for (const key of visible) delete totals[key]
              Object.assign(totals, patch.totals)
            }
            const other = expanded ? settings?.columns : settings?.expandedColumns
            for (const key of columns.columns) {
              if (!fields.includes(key) && !other?.includes(key)) delete totals[key]
            }
            applyTable({ ...settings, totals: Object.keys(totals).length ? totals : undefined,
              ...(expanded ? { expandedColumns: retained, expandedWidths: widths }
                : { columns: retained, widths: Object.keys(widths).length ? widths : undefined }),
            })
          }} />}
      </>}
    </>}
    <ButtonControl label={t('resetPlacement')} appearance={input} disabled={!widget.settings?.[name]} onClick={() => change()} />
  </div>
}

export function LayoutOptions(props: LayoutToolsProps & { close: () => void }) {
  const { dark, schema, variant, location, layout, kind, close, main, capacity, onApply } = props
  const { t, input, problem, i18n } = useLabels(dark)
  const [confirm, ask] = useState(false)
  const [analytics, configure] = useState<'new' | 'edit'>()
  const catalog = useQuery({ ...catalogQuery(useSubject(), i18n.locale), enabled: !!analytics, refetchOnMount: false })
  const [relation, chooseRelation] = useState<string>()
  const [type, pick] = useState<LayoutGroup['widget']>('fields')
  const { tab: index, group: g } = location
  const tab = layout[index]
  const widget = tab.groups[g]
  const s = widget.section ?? 0
  const section = sections(tab)[s]
  const neighbors = sectionGroups(tab, s)
  const placed = sectionFields(tab, s)
  const relationWidget = blank(s, 'relations')
  const relations = Object.keys(schema.fields).filter(key => toMany(schema.fields[key].relation) &&
    eligible(schema, relationWidget, key) && !neighbors.some(i => tab.groups[i].widget === 'relations' &&
      tab.groups[i].settings?.[key]?.relationView === 'table'))
  const selectedRelation = relation && relations.includes(relation) ? relation : relations.find(key => !placed.has(key))
  const primary = main && index === 0 && g === 0
  const fixed = main && index === 0 && (kind === 'tab' || s === 0)
  const other = variant === 'compact' ? 'detail' : 'compact'
  const copy = useMutation({
    mutationFn: async () => {
      const result = await readLayout(schema, other, new AbortController().signal, other, props.templates?.[other])
      if (!result.version || !result.layout) throw new Error(t('missingVariant'))
      return result.layout
    },
    onSuccess: next => { onApply(prepareLayout(next, true), startTab(next)); close() },
  })

  function edit(update: (next: Layout, page: Layout[number], item: LayoutGroup) => Location | void) {
    const next = structuredClone(layout)
    const result = update(next, next[index], next[index].groups[g])
    onApply(next, result?.tab ?? index)
    if (result) close()
  }
  function addRelation(name: string) {
    edit((next, page, current) => {
      // New tabs and sections already contain an empty field group.
      const reuse = !primary && current.widget === 'fields' && !current.linearBlock &&
        !current.rows.flat().length && !layoutTitle(current, t) && !current.collapsed
      const group = reuse ? g : page.groups.push(relationWidget) - 1
      const item = page.groups[group]
      item.widget = 'relations'
      item.rows = []
      item.hideTitle = true
      const added = placeField(next, { tab: index, group }, name, true)
      setPlacement(item, name, { ...item.settings?.[name], relationView: 'table' })
      return added
    })
  }
  function select<T extends string>(key: string, values: readonly T[], value: T, save: (item: T) => void) {
    return <Choice dark={dark} label={t(key)} items={values} display={t} value={value} change={v => {
      const option = values.find(item => item === v)
      if (option) save(option)
    }} />
  }
  const destinations = layout.flatMap((page, tab) => sections(page).map((part, section) => ({
    tab, section, caption: (layoutTitle(page, t) || t('tab') + ' ' + (tab + 1)) + ' · ' + (layoutTitle(part, t) || t('section') + ' ' + (section + 1)),
  }))).filter(item => item.tab === index && item.section === s || acceptsWidget(layout[item.tab], item.section, widget))
  const fieldWidget = widget.widget === 'fields' || widget.widget === 'relations'
  const movable = fixed ? neighbors.filter(i => i !== 0) : neighbors
  const wide = kind === 'section'
  const containers = wide ? sectionRows(tab, s, main && index === 0) : [g]
  const shown = new Set(containers.flatMap(i => tab.groups[i].rows.flat()))
  const fieldSource = wide ? tiles(s) : widget
  const picker = (wide || fieldWidget) && <VisibleFields dark={dark} label={t('visibleFields')}
    searchLabel={t('findField')} emptyLabel={t('noFields')}
    items={Object.keys(schema.fields).filter(key => eligible(schema, fieldSource, key) &&
      (shown.has(key) || !placed.has(key) || !wide)).map(key => ({
      key, label: label(key, schema.fields[key]), visible: shown.has(key),
    }))}
    change={(key, show) => edit((next, page) => {
      if (show && !wide && placed.has(key)) {
        // Moving an existing placement into a block keeps its label and relation settings.
        placeField(next, location, key, true)
        const item = page.groups[g]
        if (item.linearBlock) setPlacement(item, key, { ...item.settings?.[key], units: undefined, style: undefined })
      } else if (show) showField(page, g, wide, main && index === 0, key, capacity)
      else for (const i of containers) {
        const owner = page.groups[i]
        if (owner.rows.some(row => row.includes(key))) removePlacement(owner, key)
      }
      cleanRows(page, main && index === 0)
    })} />
  return <FieldSet usage="admin" layout="tile">

    {kind === 'tab' && <>
      <div className="flex items-center gap-1">
        <ButtonControl label={t('addSection')} appearance={input} leading={<IconPlus />} onClick={() => {
          close()
          props.addSection?.()
        }} />
        <ButtonControl label={t('addTab')} appearance={input} leading={<IconPlus />} onClick={() => edit(next => ({
          tab: next.push({ title: t('tab') + ' ' + (next.length + 1), groups: [tiles(0)] }) - 1, group: 0,
        }))} />
      </div>
      <TextEntry dark={dark} label={t('tabName')} required={false} value={layoutTitle(tab, t)}
        change={title => edit((_, page) => { page.title = title; delete page.titleKey })} />
      <Toggle dark={dark} label={t('startTab')} checked={startTab(layout) === index} change={yes => edit(next => {
        next.forEach(item => { delete item.start })
        if (yes) next[index].start = true
      })} />
      <div className="flex items-center gap-1">
        {!fixed && <Position dark={dark} index={index - Number(main)} length={layout.length - Number(main)} horizontal
          onMove={to => edit(next => {
            const target = to + Number(main)
            move(next, index, target)
            return { tab: target, group: 0 }
          })} />}
        {!fixed && layout.length > 1 && <ButtonControl label={t('removeTab')} appearance={input}
          onClick={() => edit(next => { next.splice(index, 1); return { tab: 0, group: 0 } })} />}
      </div>
      <ButtonControl label={t('copyVariant') + ' · ' + t('variant' + other)} appearance={input}
        disabled={copy.isPending} onClick={() => ask(true)} />
      {confirm && <MessageDialog open dark={dark} size="md" tone="warning" title={t('copyVariant')}
        description={t('replaceLayoutHint')} onClose={() => ask(false)} cancelLabel={t('cancel')}
        confirm={{ label: t('confirmLayout'), onClick: () => { ask(false); copy.mutate() } }} />}
      {copy.isError && <Alert dark={dark} tone="error"
        title={copy.error.message === t('missingVariant') ? t('missingVariant') : problem(copy.error)} />}
    </>}
    {kind === 'field' && location.field && <>
      <FieldOptions {...props} name={location.field} widget={widget} linear={primary || !!widget.linearBlock}
        change={settings => edit((_, __, item) => setPlacement(item, location.field!, settings))} />
      <ButtonControl leading={<IconX />} label={t('remove') + ' ' + location.field} appearance={input}
        onClick={() => edit((_, page, item) => {
          removePlacement(item, location.field!)
          cleanRows(page, main && index === 0)
          close()
        })} />
    </>}
    {kind === 'main' && <>
      {picker}
      {select('format', group.shape.style.options, widget.style, style => edit((_, __, item) => { item.style = style }))}
      {widget.style === 'linear' && <Stepper dark={dark} name="labelWidth" min={64} max={320} step={4}
        value={widget.labelWidth} set={value => edit((_, __, item) => { item.labelWidth = value })} />}
    </>}
    {kind === 'section' && <>
      {picker}
      {!fixed && <>
        <TextEntry dark={dark} label={t('sectionName')} required={false} value={layoutTitle(section, t)}
        change={title => edit((_, page) => {
          const entry = (page.sections ??= sections(page))[s]
          entry.title = title
          delete entry.titleKey
        })} />
      <Stepper dark={dark} name="layoutColumns" min={1} max={4} value={section.columns}
        set={value => edit((_, page) => { (page.sections ??= sections(page))[s].columns = value })} />
      <Toggle dark={dark} label={t('foldSection')} checked={!!section.collapsed}
        change={value => edit((_, page) => { (page.sections ??= sections(page))[s].collapsed = value })} />
        <div className="flex items-center gap-1">
          <Position dark={dark} index={s - Number(main && index === 0)} length={sections(tab).length - Number(main && index === 0)}
            onMove={to => edit((_, page) => { moveSection(page, s, to + Number(main && index === 0)); close() })} />
          {sections(tab).length > 1 && <ButtonControl label={t('removeSection')} appearance={input}
            onClick={() => edit((_, page) => { removeSection(page, s); close() })} />}
        </div>
        {layout.length > 1 && <Choice dark={dark} label={t('moveSection')} items={layout.map((_, i) => String(i))}
          value={String(index)} display={key => layoutTitle(layout[Number(key)], t) || t('tab') + ' ' + (Number(key) + 1)}
          change={key => {
            const target = Number(key)
            if (target === index) return
            edit((next, page) => {
              const dest = next[target]
              const section = (dest.sections ??= sections(dest)).push(sections(page)[s]) - 1
              for (const i of neighbors) dest.groups.push({ ...page.groups[i], section })
              if (sections(page).length === 1) {
                delete page.sections
                page.groups = [tiles(0)]
              } else removeSection(page, s)
              return { tab: target, group: dest.groups.length - 1 }
            })
          }} />}
      </>}
    {!!relations.length && <div className="grid items-end gap-2">
      <Choice dark={dark} label={t('toManyRelation')} items={relations} value={selectedRelation ?? ''}
        display={key => label(key, schema.fields[key]) + (placed.has(key) ? ' · ' + t('moveToTable') : '')}
        change={chooseRelation} />
      <ButtonControl label={t('addToManyRelation')} appearance={input} disabled={!selectedRelation}
        onClick={() => selectedRelation && addRelation(selectedRelation)} />
    </div>}
      <Choice dark={dark} label={t('widget')} items={group.shape.widget.options.filter(key => schema.object === 'Task' ||
        (key !== 'resources' && key !== 'taskContexts'))}
        display={key => t(key === 'fields' ? 'linearBlock' : key)} value={type} change={key => pick(group.shape.widget.parse(key))} />
      <ButtonControl label={t('addWidget')} appearance={input} onClick={() => {
        if (type === 'analytics') configure('new')
        else edit((_, page) => {
          const item = blank(s, type)
          if (type === 'fields') {
            item.linearBlock = true
            item.title = t('linearBlock')
          }
          page.groups.push(item)
          cleanRows(page, main && index === 0)
          return { tab: index, group: page.groups.indexOf(item) }
        })
      }} />
    </>}
    {kind === 'widget' && <>
      {picker}
      {widget.linearBlock && <Stepper dark={dark} name="labelWidth" min={64} max={320} step={4}
        value={widget.labelWidth} set={value => edit((_, __, item) => { item.labelWidth = value })} />}
      <TextEntry dark={dark} label={t('widgetName')} required={false} value={layoutTitle(widget, t)}
        change={title => edit((_, __, item) => {
          item.title = title
          delete item.titleKey
          if (item.analytics) item.analytics.title = title.trim() || t('analytics')
        })} />
      {select('widgetWidth', group.shape.width.options, widget.width, width => edit((_, __, item) => { item.width = width }))}
      <Toggle dark={dark} label={t('hideWidgetTitle')} checked={!!widget.hideTitle}
        change={value => edit((_, __, item) => { item.hideTitle = value; if (value) delete item.collapsed })} />
      {!widget.hideTitle && <Toggle dark={dark} label={t('foldWidget')} checked={!!widget.collapsed}
        change={value => edit((_, __, item) => { item.collapsed = value })} />}
      {destinations.length > 1 && <Choice dark={dark} label={t('moveWidget')}
        items={destinations.map((_, i) => String(i))} display={id => destinations[Number(id)].caption}
        value={String(destinations.findIndex(item => item.tab === index && item.section === s))}
        change={value => {
          const to = destinations[Number(value)]
          if (to.tab !== index || to.section !== s) edit(next => transferWidget(next, location, to.tab, to.section))
        }} />}
      <div className="flex gap-1">
        <Position dark={dark} index={movable.indexOf(g)} length={movable.length} onMove={to => edit((_, page) => {
          move(page.groups, g, movable[to]); return { ...location, group: movable[to] }
        })} />
        <ButtonControl label={t('removeWidget')} appearance={input}
          onClick={() => edit((_, page) => {
            page.groups.splice(g, 1)
            if (neighbors.length === 1) page.groups.push(tiles(s))
            return { tab: index, group: sectionGroups(page, s)[0] }
          })} />
      </div>
      {widget.analytics && <ButtonControl label={t('analyticsEdit')} appearance={input} onClick={() => configure('edit')} />}
    </>}
      {analytics && (catalog.isError ? <>
        <Alert dark={dark} tone="error" title={problem(catalog.error)} />
        <ButtonControl label={t('retry')} appearance={input} onClick={() => void catalog.refetch()} />
      </> : !catalog.data ? <ShellLoading>{t('loading')}</ShellLoading> :
        <WidgetSettings dark={dark} csrfToken={props.csrfToken} card={schema.object}
          items={catalog.data.items.filter(item => !item.serviceOnly && item.actions.includes('read'))}
          widget={analytics === 'edit' ? widget.analytics : undefined} close={() => configure(undefined)}
          accept={value => {
            edit((_, page, current) => {
              const dest = analytics === 'edit' ? current : blank(s, 'analytics')
              dest.analytics = value
              dest.title = value.title
              delete dest.titleKey
              if (analytics === 'new') return { tab: index, group: page.groups.push(dest) - 1 }
            })
            configure(undefined)
          }} />)}
  </FieldSet>
}
