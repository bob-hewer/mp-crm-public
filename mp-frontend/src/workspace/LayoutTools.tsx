import { Menu } from '@base-ui/react/menu'
import { useQuery } from '@tanstack/react-query'
import {
  IconArrowDown, IconArrowUp, IconCheck, IconChevronRight, IconLayoutGridAdd, IconLink, IconTrash,
} from '@tabler/icons-react'
import { useContext, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { itemClasses, popup } from '../ui/ChoiceControls'
import { defaultAppearance } from '../ui/control-appearance'
import { ControlPortalContext } from '../ui/control-portal'
import { Alert } from '../ui/feedback/Feedback'
import { MoreButton } from '../ui/MoreButton'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { VisibleFields } from '../ui/VisibleFields'
import {
  acceptsWidget, blank, eligible, layoutTitle, move, moveSection, placeField, removePlacement, removeSection,
  sectionFields, sectionGroups, sections, setPlacement, transferWidget, type Location,
} from './card-layout-model'
import { cleanRows, isTileRow, relationBlock, sectionRows, showField, tiles } from './layout-rows'
import { WidgetSettings } from './DashboardSettings'
import { Filter } from './Filter'
import { ColumnSettings, SortDialog } from './RecordListDialogs'
import { label, objectKey, type Layout, type LayoutGroup, type Placement, type RelationTable } from './schema'
import { catalogQuery, schemaQuery, useLabels, useSubject, type Screen } from './runtime'
import { useRelationColumns } from './useRelationColumns'

export type LayoutToolsProps = Screen & {
  layout: Layout; location: Location; capacity: number; main: boolean; kind: 'main' | 'section' | 'widget'
  caption: string
  onApply: (layout: Layout, tab: number) => void
}

const row = itemClasses({ ...defaultAppearance, size: 'sm', fontSize: 'sm' }) +
  ' gap-2 outline-none data-disabled:cursor-default data-disabled:opacity-50'
const surface = popup + ' min-w-52 outline-none'
const separator = <Menu.Separator className="my-1 h-px bg-divider" />

function Submenu({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  const portal = useContext(ControlPortalContext)
  return <Menu.SubmenuRoot>
    <Menu.SubmenuTrigger className={row + ' data-popup-open:bg-elevated'}>
      {icon}<span className="flex-1 truncate">{title}</span>
      <IconChevronRight aria-hidden className="size-icon-sm shrink-0" />
    </Menu.SubmenuTrigger>
    <Menu.Portal container={portal}>
      <Menu.Positioner side="right" align="start" sideOffset={4} collisionPadding={8} className="z-30">
        <Menu.Popup className={surface}>{children}</Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.SubmenuRoot>
}

function Check({ title, checked, change }: { title: string; checked: boolean; change: (checked: boolean) => void }) {
  return <Menu.CheckboxItem className={row} checked={checked} onCheckedChange={change} closeOnClick={false}>
    <span className="size-icon-sm">
      <Menu.CheckboxItemIndicator><IconCheck aria-hidden className="size-icon-sm" /></Menu.CheckboxItemIndicator>
    </span>
    {title}
  </Menu.CheckboxItem>
}

function Options<T extends string>({ title, value, items, display, change }: {
  title: string; value: T; items: readonly T[]; display: (key: T) => string; change: (key: T) => void
}) {
  return <Submenu title={title}>
    <Menu.RadioGroup value={value}>
      {items.map(key => <Menu.RadioItem key={key} className={row} value={key} closeOnClick={false} onClick={() => change(key)}>
        <span className="size-icon-sm">
          <Menu.RadioItemIndicator><IconCheck aria-hidden className="size-icon-sm" /></Menu.RadioItemIndicator>
        </span>
        {display(key)}
      </Menu.RadioItem>)}
    </Menu.RadioGroup>
  </Submenu>
}

function toMany(relation?: string) {
  return relation === 'many' || relation === 'parents'
}

function RelationOptions({ dark, schema, csrfToken, name, widget, change, remove }: Screen & {
  name: string; widget: LayoutGroup; change: (settings?: Placement) => void; remove: () => void
}) {
  const { t, i18n, problem } = useLabels(dark)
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
  return <>
    <Options title={t('relationView')} items={['table', 'rows', 'tags'] as const} display={t}
      value={view} change={relationView => change({ ...options, relationView })} />
    <Check title={t('allowAdd')} checked={options.allowAdd !== false}
      change={allowAdd => change({ ...options, allowAdd })} />
    {table && <>
      {targets.length > 1 && <Options title={t('relatedObject')} items={targets} value={target} display={key => key}
        change={target => { select(target); expand(false); chooseLink('') }} />}
      <Check title={t('expandedTable')} checked={expanded} change={expand} />
      {separator}
      {!available ? <p>{t('noFields')}</p> : source.isError ? <>
        <Alert dark={dark} tone="error" title={problem(source.error)} />
        <Menu.Item className={row} closeOnClick={false} onClick={() => void source.refetch()}>{t('retry')}</Menu.Item>
      </> : !columns || columns.loading ? <ShellLoading>{t('loading')}</ShellLoading> :
        <Menu.Item className={row} disabled={!columns.available.length} closeOnClick={false}
          onClick={() => configure('columns')}>{t(columns.available.length ? 'columns' : 'noFields')}</Menu.Item>}
      {!!columns?.links.length && source.data &&
        <Options title={t('relatedColumnSource')} items={['$local', ...columns.links]}
          value={columns.links.includes(include) ? include : '$local'}
          display={key => key === '$local' ? t('localColumns') : label(key, columns.fields[key])} change={chooseLink} />}
      {columns?.failed && <>
        <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} />
        <Menu.Item className={row} closeOnClick={false} onClick={columns.retry}>{t('retry')}</Menu.Item>
      </>}
      {columns && source.data && <>
        <Menu.Item className={row} closeOnClick={false} onClick={() => configure('filter')}>{t('filter')}</Menu.Item>
        <Menu.Item className={row} closeOnClick={false} onClick={() => configure('sort')}>{t('sortOrder')}</Menu.Item>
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
    {separator}
    <Menu.Item className={row} onClick={remove}>
      <IconTrash aria-hidden className="size-icon-sm" />{t('remove')} {label(name, field)}
    </Menu.Item>
  </>
}

function regular(page: Layout[number]) {
  return page.groups.some(group => !['history', 'tasks', 'files', 'comments'].includes(group.widget))
}

export function LayoutTools(props: LayoutToolsProps) {
  const { dark, schema, location, layout, kind, main, capacity, onApply, caption } = props
  const { t, input, problem, i18n } = useLabels(dark)
  const portal = useContext(ControlPortalContext)
  const [open, show] = useState(false)
  const [adding, add] = useState(false)
  const [analytics, configure] = useState<'new' | 'edit'>()
  const catalog = useQuery({ ...catalogQuery(useSubject(), i18n.locale), enabled: !!analytics, refetchOnMount: false })
  const { tab: index, group: g } = location
  const tab = layout[index]
  const widget = tab.groups[g]
  const s = widget.section ?? 0
  const section = sections(tab)[s]
  const neighbors = sectionGroups(tab, s)
  const placed = sectionFields(tab, s)
  const pinned = main && index === 0
  const fixed = pinned && s === 0
  const movable = fixed ? neighbors.filter(i => i !== 0) : neighbors
  const relationWidget = blank(s, 'relations')
  const relations = Object.keys(schema.fields).filter(key => toMany(schema.fields[key].relation) &&
    eligible(schema, relationWidget, key) && !neighbors.some(i => tab.groups[i].settings?.[key]?.relationView === 'table'))
  const pages = layout.flatMap((page, i) => regular(page) ? [{
    index: i, page, title: layoutTitle(page, t) || t('tab') + ' ' + (i + 1),
  }] : [])
  const destinations = kind !== 'widget' || !open ? [] : pages.flatMap(({ page, title, index: target }) => sections(page).flatMap((part, section) =>
    (target === index && section === s || main && !target && !section || !acceptsWidget(page, section, widget)) ? [] : [{
      tab: target, section, caption: title + ' · ' + (layoutTitle(part, t) || t('section') + ' ' + (section + 1)),
    }]))
  const wide = kind === 'section'
  const containers = wide ? sectionRows(tab, s, pinned) : [g]
  const shown = new Set(containers.flatMap(i => tab.groups[i].rows.flat()))
  const fieldSource = wide ? tiles(s) : widget
  const tableGroups = wide ? neighbors.filter(i => isTileRow(tab.groups[i]) || relationBlock(tab.groups[i])) : [g]
  const links = tableGroups.flatMap(i => tab.groups[i].rows.flat().filter(name => schema.fields[name] &&
    toMany(schema.fields[name].relation) && eligible(schema, tab.groups[i], name)).map(name => ({ name, i })))
  const types = ['fields', 'analytics', 'recordActions', ...(schema.object === 'Task' ? ['resources', 'taskContexts'] as const : [])] as const

  function edit(update: (next: Layout, page: Layout[number], item: LayoutGroup) => Location | void) {
    const next = structuredClone(layout)
    const result = update(next, next[index], next[index].groups[g])
    onApply(next, result?.tab ?? index)
    if (result) show(false)
  }
  function addRelation(name: string) {
    add(false)
    edit((next, page, current) => {
      const reuse = !(pinned && g === 0) && isTileRow(current) && !current.rows.flat().length
      const group = reuse ? g : page.groups.push(relationWidget) - 1
      const item = page.groups[group]
      item.widget = 'relations'
      item.rows = []
      item.hideTitle = true
      placeField(next, { tab: index, group }, name, true)
      setPlacement(item, name, { ...item.settings?.[name], units: undefined, relationView: 'table' })
      cleanRows(page, pinned)
    })
  }
  function removeGroup(page: Layout[number], i: number) {
    page.groups.splice(i, 1)
    if (neighbors.length === 1) page.groups.push(tiles(s))
  }
  function order(position: number, length: number, change: (at: number) => void) {
    if (position < 0 || length <= 1) return
    return <>
      <Menu.Item className={row} disabled={!position} onClick={() => change(position - 1)}>
        <IconArrowUp aria-hidden className="size-icon-sm" />{t('up')}
      </Menu.Item>
      <Menu.Item className={row} disabled={position === length - 1} onClick={() => change(position + 1)}>
        <IconArrowDown aria-hidden className="size-icon-sm" />{t('down')}
      </Menu.Item>
    </>
  }

  return <>
    <Menu.Root modal={false} open={open} onOpenChange={show}>
      <Menu.Trigger render={<MoreButton aria-label={caption} data-layout-menu={kind} className="h-control-sm me-1" />} />
      <Menu.Portal container={portal}>
        <Menu.Positioner align="end" sideOffset={4} collisionPadding={8} className="z-30">
          <Menu.Popup aria-label={caption} data-layout-tools={kind} className={surface}>
            {(wide || widget.widget === 'fields' || widget.widget === 'relations') && <VisibleFields inMenu dark={dark} label={t('visibleFields')}
              searchLabel={t('findField')} emptyLabel={t('noFields')}
              items={Object.keys(schema.fields).filter(key => eligible(schema, fieldSource, key) &&
                (shown.has(key) || !placed.has(key) || !wide)).map(key => ({
                key, label: label(key, schema.fields[key]), visible: shown.has(key),
              }))}
              change={(key, show) => edit((next, page) => {
                if (show && !wide && placed.has(key)) {
                  placeField(next, location, key, true)
                  const item = page.groups[g]
                  if (item.linearBlock || kind === 'main') setPlacement(item, key, { ...item.settings?.[key], units: undefined, style: undefined })
                } else if (show) showField(page, g, wide, pinned, key, capacity)
                else for (const i of containers) {
                  const owner = page.groups[i]
                  if (owner.rows.some(row => row.includes(key))) removePlacement(owner, key)
                }
                cleanRows(page, pinned)
              })} />}
            {wide && <>
              {!!relations.length && <Menu.Item className={row} onClick={() => add(true)}>
                <IconLink aria-hidden className="size-icon-sm" />{t('addToManyRelation')}
              </Menu.Item>}
              <Submenu title={t('addWidget')} icon={<IconLayoutGridAdd aria-hidden className="size-icon-sm" />}>
                {types.map(type => <Menu.Item key={type} className={row} onClick={() => {
                  if (type === 'analytics') configure('new')
                  else edit((_, page) => {
                    const item = blank(s, type)
                    if (type === 'fields') {
                      item.linearBlock = true
                      item.title = t('linearBlock')
                    }
                    page.groups.push(item)
                    cleanRows(page, pinned)
                  })
                }}>{t(type === 'fields' ? 'linearBlock' : type)}</Menu.Item>)}
              </Submenu>
            </>}
            {links.map(({ name, i }) => <Submenu key={name} title={label(name, schema.fields[name])}
              icon={<IconLink aria-hidden className="size-icon-sm" />}>
              {wide && relationBlock(tab.groups[i]) && order(movable.indexOf(i), movable.length,
                to => edit((_, page) => move(page.groups, i, movable[to])))}
              <RelationOptions {...props} name={name} widget={tab.groups[i]}
                change={settings => edit((_, page) => setPlacement(page.groups[i], name, settings))}
                remove={() => edit((_, page) => {
                  if (relationBlock(page.groups[i]) && !(pinned && i === 0)) removeGroup(page, i)
                  else removePlacement(page.groups[i], name)
                  cleanRows(page, pinned)
                })} />
            </Submenu>)}
            {wide && !fixed && <>
              {separator}
              <Check title={t('expandedOnOpen')} checked={!section.collapsed}
                change={value => edit((_, page) => { (page.sections ??= sections(page))[s].collapsed = !value })} />
              {order(s - Number(pinned), sections(tab).length - Number(pinned),
                to => edit((_, page) => moveSection(page, s, to + Number(pinned))))}
              {pages.length > 1 && <Submenu title={t('moveSection')}>
                {pages.filter(page => page.index !== index).map(({ index: target, title }) =>
                  <Menu.Item key={target} className={row} onClick={() => edit((next, page) => {
                    const dest = next[target]
                    const section = (dest.sections ??= sections(dest)).push(sections(page)[s]) - 1
                    for (const i of neighbors) dest.groups.push({ ...page.groups[i], section })
                    if (sections(page).length === 1) {
                      delete page.sections
                      page.groups = [tiles(0)]
                    } else removeSection(page, s)
                    return { tab: target, group: dest.groups.length - 1 }
                  })}>{title}</Menu.Item>)}
              </Submenu>}
              {sections(tab).length > 1 && <Menu.Item className={row} onClick={() => edit((_, page) => removeSection(page, s))}>
                <IconTrash aria-hidden className="size-icon-sm" />{t('removeSection')}
              </Menu.Item>}
            </>}
            {kind === 'widget' && <>
              {widget.analytics && <Menu.Item className={row} onClick={() => configure('edit')}>{t('analyticsEdit')}</Menu.Item>}
              <Check title={t('hideWidgetTitle')} checked={!!widget.hideTitle}
                change={value => edit((_, __, item) => { item.hideTitle = value; if (value) delete item.collapsed })} />
              {!widget.hideTitle && <Check title={t('expandedOnOpen')} checked={!widget.collapsed}
                change={value => edit((_, __, item) => { item.collapsed = !value })} />}
              {order(movable.indexOf(g), movable.length, to => edit((_, page) => move(page.groups, g, movable[to])))}
              {!!destinations.length && <Submenu title={t('moveWidget')}>
                {destinations.map(to => <Menu.Item key={to.tab + '.' + to.section} className={row}
                  onClick={() => edit(next => transferWidget(next, location, to.tab, to.section))}>{to.caption}</Menu.Item>)}
              </Submenu>}
              <Menu.Item className={row} onClick={() => edit((_, page) => removeGroup(page, g))}>
                <IconTrash aria-hidden className="size-icon-sm" />{t('removeWidget')}
              </Menu.Item>
            </>}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
    {adding && <Modal open onClose={() => add(false)} title={t('addToManyRelation')}>
      <div className="flex max-h-80 w-72 max-w-full flex-col overflow-y-auto p-1">
        {relations.map(key => <button key={key} type="button" className={row + ' shrink-0 justify-between hover:bg-elevated'}
          onClick={() => addRelation(key)}>
          {label(key, schema.fields[key])}{placed.has(key) && <span className="text-xs text-muted">{t('moveToTable')}</span>}
        </button>)}
      </div>
    </Modal>}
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
            if (analytics === 'new') { page.groups.push(dest); cleanRows(page, pinned) }
          })
          configure(undefined)
        }} />)}
  </>
}
