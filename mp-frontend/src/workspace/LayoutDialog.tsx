import { useMutation, useQuery } from '@tanstack/react-query'
import { IconArrowDown, IconArrowLeft, IconArrowRight, IconArrowUp, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { NumberControl } from '../ui/ValueControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import {
  acceptsWidget, blank, eligible, layoutTitle, move, moveSection, placeField, publishable, readLayout, removePlacement, removeSection,
  sectionFields, sectionGroups, sections, setPlacement, startTab, transferWidget, type Location, type Variant,
} from './card-layout-model'
import { WidgetSettings } from './DashboardSettings'
import { Filter } from './Filter'
import { ColumnSettings, SortDialog } from './RecordListDialogs'
import { describeLayout, group, label, objectKey, type Layout, type LayoutGroup, type Placement, type RelationTable } from './schema'
import { catalogQuery, schemaQuery, useLabels, useSubject, type Screen } from './runtime'
import { useRelationColumns } from './useRelationColumns'

type Props = Screen & {
  layout: Layout; location: Location; variant: Variant; version: number; templates?: Partial<Record<'compact' | 'detail', string>>
  onApply: (layout: Layout, tab: number) => void; onClose: () => void
  onPublish: (layout: Layout | null) => void; busy: boolean; error?: string; onDiscard: () => void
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

function FieldOptions({ dark, schema, csrfToken, name, widget, change }: Screen & {
  name: string; widget: LayoutGroup; change: (settings?: Placement) => void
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
  return <div className="grid gap-2 sm:grid-cols-2">
    <TextEntry dark={dark} label={t('placementTitle')} required={false} value={options.title ?? ''}
      change={title => change({ ...options, title: title || undefined })} />
    <Choice dark={dark} label={t('placementStyle')} items={['inheritStyle', 'linear', 'tile']}
      display={t} value={options.style ?? 'inheritStyle'} change={style => change({ ...options,
        style: style === 'linear' || style === 'tile' ? style : undefined })} />
    <Stepper dark={dark} name="placementUnits" min={1} max={8} value={options.units ?? 1}
      set={units => change({ ...options, units })} />
    {(options.style ?? widget.style) === 'linear' &&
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

export function LayoutDialog(props: Props) {
  const { dark, schema, variant, onClose, onApply, onPublish, onDiscard, busy, error } = props
  const { t, input, primary, problem, i18n } = useLabels(dark)
  const [analytics, configure] = useState<'new' | 'edit'>()
  const catalog = useQuery({ ...catalogQuery(useSubject(), i18n.locale), enabled: !!analytics, refetchOnMount: false })
  const [layout, setLayout] = useState(props.layout)
  const [location, go] = useState(props.location)
  const [field, choose] = useState<string>()
  const [relation, chooseRelation] = useState<string>()
  const [kind, pick] = useState<LayoutGroup['widget']>('fields')
  const [confirm, ask] = useState<'removeShared' | 'baseLayout' | 'copyVariant'>()
  const { tab: index, group: g, row: r } = location
  const tab = layout[index]
  const widget = tab.groups[g]
  const s = widget.section ?? 0
  const section = sections(tab)[s]
  const neighbors = sectionGroups(tab, s)
  const rows = widget.rows
  const placed = sectionFields(tab, s)
  const relationWidget = blank(s, 'relations')
  const relations = Object.keys(schema.fields).filter(key => toMany(schema.fields[key].relation) &&
    eligible(schema, relationWidget, key) && !neighbors.some(i => tab.groups[i].widget === 'relations' &&
      tab.groups[i].settings?.[key]?.relationView === 'table'))
  const selectedRelation = relation && relations.includes(relation) ? relation : relations.find(key => !placed.has(key))
  const fields = Object.keys(schema.fields).filter(key => eligible(schema, widget, key) &&
    !(rows[r ?? rows.length - 1]?.includes(key) && r !== undefined))
    .sort((a, b) => Number(placed.has(a)) - Number(placed.has(b)))
  const selected = field && fields.includes(field) ? field : fields.find(key => !placed.has(key))
  function load(next: Layout) {
    const tab = startTab(next)
    setLayout(next)
    go({ tab, group: 0 })
    choose(undefined)
    chooseRelation(undefined)
  }
  const other = variant === 'compact' ? 'detail' : 'compact'
  const copy = useMutation({
    mutationFn: async () => {
      const result = await readLayout(schema, other, new AbortController().signal, other, props.templates?.[other])
      if (!result.version || !result.layout) throw new Error(t('missingVariant'))
      return result.layout
    },
    onSuccess: load,
  })
  const pending = busy || copy.isPending
  function edit(update: (next: Layout, page: Layout[number], item: LayoutGroup) => Location | void) {
    const next = structuredClone(layout)
    const result = update(next, next[index], next[index].groups[g])
    if (result) { choose(undefined); chooseRelation(undefined); go(result) }
    setLayout(next)
  }
  function addRelation(name: string) {
    edit((next, page, current) => {
      // New tabs and sections already contain an empty field group.
      const reuse = current.widget === 'fields' && !current.rows.length && !layoutTitle(current, t) && !current.collapsed
      const group = reuse ? g : page.groups.push(relationWidget) - 1
      const item = page.groups[group]
      item.widget = 'relations'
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
  const valid = publishable(layout, schema)
  return <FieldSet usage="admin" layout="tile">
    <Modal open onClose={() => { if (!pending && !confirm) onClose() }} title={t('layoutOptions')}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3" inert={pending}>
        <h2 className="font-semibold">{t('layoutOptions')} · {t('variant' + variant)}
          {props.templates && ' · ' + t('taskTemplate')}</h2>
        <div className="flex flex-wrap gap-1">
          <ButtonControl label={t('baseLayout')} appearance={input} onClick={() => ask('baseLayout')} />
          <ButtonControl label={t('copyVariant') + ' · ' + t('variant' + other)} appearance={input} onClick={() => ask('copyVariant')} />
          {props.version > 0 && <ButtonControl label={t('removeShared')} appearance={input} onClick={() => ask('removeShared')} />}
        </div>
        {copy.isError && <Alert dark={dark} tone="error"
          title={copy.error.message === t('missingVariant') ? t('missingVariant') : problem(copy.error)} />}
        <div className="grid items-end gap-2 sm:grid-cols-2">
          <TextEntry dark={dark} label={t('tabName')} required={false} value={layoutTitle(tab, t)}
            change={title => edit((_, page) => { page.title = title; delete page.titleKey })} />
          <Toggle dark={dark} label={t('startTab')} checked={startTab(layout) === index} change={yes => edit(next => {
            next.forEach(item => { delete item.start })
            if (yes) next[index].start = true
          })} />
        </div>
        <div className="flex flex-wrap gap-1">
          <Position dark={dark} index={index} length={layout.length} horizontal onMove={to =>
            edit(next => { move(next, index, to); return { ...location, tab: to } })} />
          <ButtonControl label={t('addTab')} appearance={input} onClick={() => edit(next => ({
            tab: next.push({ title: '', groups: [blank(0)] }) - 1, group: 0,
          }))} />
          <ButtonControl label={t('removeTab')} appearance={input} disabled={layout.length < 2}
            onClick={() => edit(next => { next.splice(index, 1); return { tab: 0, group: 0 } })} />
        </div>
        <div className="grid items-end gap-2 border-t border-divider pt-2 sm:grid-cols-2">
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
        </div>
        <div className="flex flex-wrap gap-1">
          <Position dark={dark} index={s} length={sections(tab).length} onMove={to => edit((_, page) => moveSection(page, s, to))} />
          <ButtonControl label={t('addSection')} appearance={input} onClick={() => edit((_, page) => {
            const section = (page.sections ??= sections(page)).push({ title: '', columns: 2 }) - 1
            return { tab: index, group: page.groups.push(blank(section)) - 1 }
          })} />
          <ButtonControl label={t('removeSection')} appearance={input} disabled={sections(tab).length < 2}
            onClick={() => edit((_, page) => { removeSection(page, s); return { tab: index, group: 0 } })} />
        </div>
        {!!relations.length && <div className="grid items-end gap-2 sm:grid-cols-2">
          <Choice dark={dark} label={t('toManyRelation')} items={relations} value={selectedRelation ?? ''}
            display={key => label(key, schema.fields[key]) + (placed.has(key) ? ' · ' + t('moveToTable') : '')}
            change={chooseRelation} />
          <ButtonControl label={t('addToManyRelation')} appearance={input} disabled={!selectedRelation}
            onClick={() => selectedRelation && addRelation(selectedRelation)} />
        </div>}
        <div className="grid items-end gap-2 border-t border-divider pt-2 sm:grid-cols-2">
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
            <Position dark={dark} index={neighbors.indexOf(g)} length={neighbors.length} onMove={to => edit((_, page) => {
              move(page.groups, g, neighbors[to]); return { ...location, group: neighbors[to] }
            })} />
            <ButtonControl label={t('removeWidget')} appearance={input} disabled={neighbors.length < 2}
              onClick={() => edit((_, page) => {
                page.groups.splice(g, 1)
                return { tab: index, group: sectionGroups(page, s)[0] }
              })} />
          </div>
          {select('widget', group.shape.widget.options.filter(key => schema.object === 'Task' ||
            (key !== 'resources' && key !== 'taskContexts')), kind, pick)}
          <ButtonControl label={t('addWidget')} appearance={input} onClick={() => {
            if (kind === 'analytics') configure('new')
            else edit((_, page) => ({ tab: index, group: page.groups.push(blank(s, kind)) - 1 }))
          }} />
          {widget.analytics && <ButtonControl label={t('analyticsEdit')} appearance={input} onClick={() => configure('edit')} />}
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
        </div>
        {fieldWidget && <>
          <div className="grid items-end gap-2 sm:grid-cols-2">
            {select('format', group.shape.style.options, widget.style, style => edit((_, __, item) => { item.style = style }))}
            {widget.style === 'linear' && <Stepper dark={dark} name="labelWidth" min={64} max={320} step={4}
              value={widget.labelWidth} set={value => edit((_, __, item) => { item.labelWidth = value })} />}
          </div>
          {r !== undefined && <>
            <div className="flex items-center gap-1">
              <strong className="me-auto">{t('row')} {r + 1}</strong>
              <Position dark={dark} index={r} length={rows.length} onMove={row => edit((_, __, item) => {
                move(item.rows, r, row); return { ...location, row }
              })} />
              <ButtonControl label={t('removeRow')} appearance={input} onClick={() => edit((_, __, item) => {
                for (const name of item.rows[r]) setPlacement(item, name)
                item.rows.splice(r, 1)
                return { tab: index, group: g }
              })} />
            </div>
            {rows[r].map((key, i) => <div key={key} className="grid gap-2">
              <div className="flex items-center gap-1">
                <ButtonControl label={label(key, schema.fields[key])} appearance={input} className="me-auto"
                  disabled={!eligible(schema, widget, key)} aria-expanded={key === location.field}
                  onClick={() => go({ ...location, field: location.field === key ? undefined : key })} />
                <Position dark={dark} horizontal index={i} length={rows[r].length}
                  onMove={to => edit((_, __, item) => move(item.rows[r], i, to))} />
                <ButtonControl iconOnly leading={<IconX />} label={t('remove') + ' ' + key} appearance={input}
                  disabled={!eligible(schema, widget, key)}
                  onClick={() => edit((_, __, item) => {
                    removePlacement(item, key)
                    return { tab: index, group: g, row: rows[r].length > 1 ? r : undefined }
                  })} />
              </div>
              {key === location.field && eligible(schema, widget, key) && <FieldOptions {...props} name={key}
                widget={widget} change={settings => edit((_, __, item) => setPlacement(item, key, settings))} />}
            </div>)}
          </>}
          <Choice dark={dark} label={t(fields.length ? 'field' : 'noFields')} value={selected ?? ''} items={fields}
            display={key => label(key, schema.fields[key]) + (placed.has(key) ? ' · ' + t('relocate') : '')}
            disabled={!fields.length} change={choose} />
          <div className="flex flex-wrap gap-2">
            <ButtonControl label={t('addRow')} appearance={input} disabled={!selected}
              onClick={() => selected && edit(next => placeField(next, location, selected, true))} />
            <ButtonControl label={t('addField')} appearance={input} disabled={!selected || !rows.length}
              onClick={() => selected && edit(next => placeField(next, location, selected, false))} />
          </div>
        </>}
        <div className="sticky bottom-0 grid gap-2 border-t border-divider bg-surface py-2">
          <p className="text-sm text-muted">{t('layoutScope')}</p>
          {(error || !valid) && <Alert tone="error" dark={dark} title={error || t('layoutInvalid')} />}
          <div className="flex flex-wrap justify-end gap-2">
            <ButtonControl label={t('reset')} appearance={dialogSecondary(dark)} onClick={onDiscard} />
            <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={onClose} />
            <ButtonControl label={t('apply')} appearance={dialogSecondary(dark)} disabled={!valid} onClick={() => onApply(layout, index)} />
            <ButtonControl label={t('publish')} appearance={{ ...primary, size: 'md' }} disabled={!valid}
              onClick={() => onPublish(layout)} />
          </div>
        </div>
      </div>
      {confirm && <MessageDialog open dark={dark} size="md" tone="warning" title={t(confirm)}
        description={t(confirm === 'removeShared' ? 'removeSharedHint' : 'replaceLayoutHint')}
        onClose={() => ask(undefined)} cancelLabel={t('cancel')}
        confirm={{ label: t('confirmLayout'), onClick: () => {
          ask(undefined)
          copy.reset()
          if (confirm === 'removeShared') onPublish(null)
          else if (confirm === 'copyVariant') copy.mutate()
          else load(describeLayout(schema))
        } }} />}
    </Modal>
  </FieldSet>
}
