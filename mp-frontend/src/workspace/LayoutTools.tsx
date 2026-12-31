import { Menu } from '@base-ui/react/menu'
import { useQuery } from '@tanstack/react-query'
import {
  IconArrowDown, IconArrowUp, IconPalette, IconCheck, IconChevronRight, IconLayoutGridAdd, IconEyeOff, IconPencil, IconTrash,
} from '@tabler/icons-react'
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { z } from 'zod'
import { colorIconLabels } from '../ui/ColorIconField'
import { catalogColors, colorAccent } from '../ui/catalog-colors'
import { ActionMenu } from '../ui/ActionMenu'
import { ButtonControl } from '../ui/ActionControls'
import { menuItemClasses, popup } from '../ui/ChoiceControls'
import { ControlPortalContext } from '../ui/control-portal'
import { Alert } from '../ui/feedback/Feedback'
import { MoreButton } from '../ui/MoreButton'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { titleKey } from './board-model'
import type { LayoutCreation } from './layout-creation'
import {
  acceptsWidget, blank, eligible, layoutTitle, move, placeField, removePlacement, removeSection,
  sectionFields, sectionGroups, sections, setPlacement, transferWidget, type FieldLocation, type Location,
} from './card-layout-model'
import { cleanRows, relationBlock, sectionRows, showField, tiles } from './layout-rows'
import { addRelationSection, appendSection, availableRelations, removeRelationSection, sectionKind, tableField } from './layout-relations'
import type { CardAnalytics } from './dashboard-source'
import { WidgetSettings } from './DashboardSettings'
import { Filter } from './Filter'
import { RelatedVisibleFields, SortDialog, VisibleColumns } from './RecordListDialogs'
import { descriptionKey, label, listFields, valueFields, objectKey, personalRelationTable, personalTable, type Layout, type LayoutGroup, type Placement, type RelationTable } from './schema'
import { catalogQuery, schemaQuery, useLabels, useSubject, type Screen } from './runtime'
import { setRelationColumns, useRelationColumns, type RelationPreference } from './useRelationColumns'
import { taskFieldSchema } from './task-fields'
import { usePersonalDocument } from './record-view-settings'
import { useWorkspacePreferences } from './preferences'

export type LayoutToolsProps = Screen & {
  creation?: LayoutCreation
  layout: Layout; location: Location; capacity: number; main: boolean; kind: 'main' | 'section' | 'widget'
  caption: string
  order?: { position: number; length: number; move: (position: number) => void }
  onApply: (layout: Layout, tab: number) => void
}

const row = menuItemClasses() +
  ' gap-2 outline-none data-disabled:cursor-default data-disabled:opacity-50'
const surface = popup + ' min-w-52 outline-none'
const separator = <Menu.Separator className="my-1 h-px bg-divider" />
const sectionColors = ['object', 'neutral', ...catalogColors.filter(key => key !== 'neutral')] as const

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

type WidgetColumnProps = { dark: boolean; widget: CardAnalytics; change: (fields: string[]) => void }

function AnalyticsColumns({ dark, widget, change }: WidgetColumnProps) {
  const { t, i18n } = useLabels(dark)
  const source = useQuery({ ...schemaQuery(useSubject(), widget.object, i18n.locale), refetchOnMount: false })
  if (source.isError) return <Menu.Item className={row} onClick={() => void source.refetch()} closeOnClick={false}>{t('retry')}</Menu.Item>
  if (!source.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const title = titleKey(source.data)
  return <VisibleColumns dark={dark} schema={source.data} available={listFields(source.data)}
    fields={widget.fields?.length ? widget.fields : title ? [title] : []} change={change} />
}

export function AnalyticsTableMenu(props: WidgetColumnProps) {
  const { t, action } = useLabels(props.dark)
  const label = t('more') + ' · ' + props.widget.title
  return <ActionMenu label={label} appearance={action} trigger={<MoreButton aria-label={label} />}
    items={[{ id: 'fields', content: <AnalyticsColumns {...props} /> }]} />
}

type ColumnOptionsProps = Screen & {
  settings?: RelationTable
  expanded: boolean
  personal?: boolean
  change: (next: RelationTable, resized?: boolean) => void
}

const TableDialog = createContext<(dialog: ReactNode) => void>(() => {})

// Render the dialog outside the menu tree so its keyboard events cannot
// reach a highlighted checkbox while the popup is closing.
function TableDialogHost({ children }: { children: ReactNode }) {
  const [dialog, present] = useState<ReactNode>()
  return <TableDialog value={present}>{children}{dialog}</TableDialog>
}

function ColumnOptions({ dark, schema, csrfToken, settings, expanded, personal, change }: ColumnOptionsProps) {
  const { t } = useLabels(dark)
  const present = useContext(TableDialog)
  function configure(editing: 'filter' | 'sort') {
    const close = () => present(null)
    present(<>
      {editing === 'filter' && <Filter focusDialog dark={dark} csrfToken={csrfToken} schema={schema} value={settings?.filter}
        onClose={close} onApply={filter => {
          change({ ...settings, filter: filter && z.record(z.string(), z.json()).parse(filter) })
          close()
        }} />}
      {editing === 'sort' && <SortDialog focusDialog dark={dark} csrfToken={csrfToken} schema={schema}
        available={valueFields(schema)} order={settings?.sort}
        close={close} apply={sort => { change({ ...settings, sort: sort && [...sort] }); close() }} />}
    </>)
  }
  const columns = useRelationColumns(schema, settings, expanded)
  if (!columns || columns.loading) return <ShellLoading>{t('loading')}</ShellLoading>
  const source = { ...schema, fields: columns.fields }
  return <>
    <VisibleColumns dark={dark} schema={source} fields={columns.columns} available={columns.available}
      disabled={!columns.available.length} change={fields => change(setRelationColumns(settings, expanded, columns, fields))} />
    {columns.failed && <>
      <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} />
      <Menu.Item className={row} closeOnClick={false} onClick={columns.retry}>{t('retry')}</Menu.Item>
    </>}
    {!expanded && !personal && <>
      <Menu.Item className={row} onClick={() => configure('filter')}>{t('filter')}</Menu.Item>
      <Menu.Item className={row} onClick={() => configure('sort')}>{t('sortOrder')}</Menu.Item>
    </>}
  </>
}

export function RelationTableMenu(props: ColumnOptionsProps) {
  const { t, action } = useLabels(props.dark)
  const label = t('relatedTableOptions')
  return <TableDialogHost><ActionMenu label={label} appearance={action} trigger={<MoreButton aria-label={label}
    className={props.expanded ? undefined : 'h-control-sm rounded-md relation-heading-action'} />}
    items={[{ id: 'columns', content: <ColumnOptions {...props} /> }]} /></TableDialogHost>
}

export function PersonalRelationMenu({ subject, preference, settings, ...props }: Omit<ColumnOptionsProps, 'change' | 'personal'> & {
  subject: string; preference: RelationPreference
}) {
  const { t, problem, action } = useLabels(props.dark)
  const workspace = useWorkspacePreferences(subject, props.csrfToken)
  const document = usePersonalDocument(preference, personalTable, workspace)
  const failure = document.failure ?? workspace.read.error
  if (failure) return <>
    <Alert dark={props.dark} tone="error" title={problem(failure)} />
    <ButtonControl label={t('reload')} appearance={action} onClick={() => void document.reload()} />
  </>
  if (!workspace.read.data) return null
  return <RelationTableMenu {...props} personal settings={personalRelationTable(settings ?? {}, document.current, props.expanded)}
    change={(table, resized) => {
      const columns = props.expanded ? table.expandedColumns : table.columns
      let widths = document.current?.widths
      if (resized) {
        const sizes = props.expanded ? table.expandedWidths : table.widths
        const base = props.expanded ? settings?.expandedWidths ?? settings?.widths : settings?.widths
        widths = Object.fromEntries(Object.entries(sizes ?? {}).filter(([key, width]) => width !== base?.[key]))
      }
      document.setDraft({ columns, ...(widths && Object.keys(widths).length ? { widths } : {}) })
    }} />
}

function CreationOption({ schema, dark, name, creation }: Screen & { name: string; creation: LayoutCreation }) {
  const { i18n } = useLabels(dark)
  if (!schema.fields[name]?.allowCreateEditable || name.includes('.')) return null
  return <Check title={i18n._('builder.allowCreate')} checked={creation.value(name)}
    change={allowed => creation.change(name, allowed)} />
}

function RelationOptions({ dark, schema, csrfToken, name, widget, change, linear }: Screen & {
  name: string; widget: LayoutGroup; change: (settings?: Placement) => void; linear: boolean
}) {
  const { t, i18n, problem } = useLabels(dark)
  const options = widget.settings?.[name] ?? {}
  const field = schema.fields[name]
  const view = linear ? 'tags' : options.relationView ?? (widget.widget === 'relations' ? 'rows' : 'tags')
  const targets = field.targets ?? []
  const [selected, select] = useState('')
  const target = targets.includes(selected) ? selected : targets[0] ?? ''
  const table = toMany(field.relation) && view === 'table'
  const available = objectKey.safeParse(target).success
  const source = useQuery({ ...schemaQuery(useSubject(), target, i18n.locale), enabled: table && available, gcTime: 15000, staleTime: 15000 })
  function applyTable(next: RelationTable) {
    const tables = { ...options.tables }
    if (Object.values(next).some(value => value !== undefined)) tables[target] = next
    else delete tables[target]
    change({ ...options, tables: Object.keys(tables).length ? tables : undefined })
  }
  return <>
    {!linear && !table && <Options title={t('relationView')} items={['rows', 'tags'] as const} display={t}
      value={view === 'rows' ? 'rows' : 'tags'} change={relationView => change({ ...options, relationView })} />}
    <Check title={t('allowAdd')} checked={options.allowAdd !== false}
      change={allowAdd => change({ ...options, allowAdd })} />
    {table && <>
      {targets.length > 1 && <Options title={t('relatedObject')} items={targets} value={target} display={key => key}
        change={select} />}
      {separator}
      {!available ? <p>{t('noFields')}</p> : source.isError ? <>
        <Alert dark={dark} tone="error" title={problem(source.error)} />
        <Menu.Item className={row} closeOnClick={false} onClick={() => void source.refetch()}>{t('retry')}</Menu.Item>
      </> : !source.data ? <ShellLoading>{t('loading')}</ShellLoading> :
        <ColumnOptions key={target} schema={taskFieldSchema(source.data, {})} csrfToken={csrfToken} dark={dark}
          settings={options.tables?.[target]} expanded={false} change={applyTable} />}
    </>}
  </>
}

function order(t: ReturnType<typeof useLabels>['t'], position: number, length: number, change: (at: number) => void) {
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

type FieldActionsProps = Screen & {
  creation?: LayoutCreation
  layout: Layout
  location: FieldLocation
  main: boolean
  caption: string
  apply: (next: Layout) => void
}

export function LayoutFieldActions(props: FieldActionsProps) {
  const { dark, schema, location, layout, main, caption, apply } = props
  const { tab, group: index, field: name } = location
  const widget = layout[tab].groups[index]
  const pinned = main && tab === 0
  const linear = pinned && index === 0 || !!widget.linearBlock
  const { t } = useLabels(dark)
  const portal = useContext(ControlPortalContext)
  const anchor = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLInputElement>(null)
  const [target, rename] = useState<HTMLElement>()
  const table = relationBlock(widget)
  const neighbors = sectionGroups(layout[tab], widget.section ?? 0).filter(i => !pinned || i !== 0)
  const position = neighbors.indexOf(index)
  function edit(update: (page: Layout[number], item: LayoutGroup) => void) {
    const next = structuredClone(layout)
    const page = next[tab]
    update(page, page.groups[index])
    cleanRows(page, pinned)
    apply(next)
  }
  function change(options?: Placement) {
    edit((_, item) => setPlacement(item, name, options))
  }
  function start() {
    const tile = anchor.current?.closest<HTMLElement>('[data-placement]')
    if (tile) rename(tile.querySelector<HTMLElement>('[data-field-caption]') ?? tile)
  }
  useLayoutEffect(() => {
    const tile = anchor.current?.closest<HTMLElement>('[data-placement]')
    if (!tile) return
    const click = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-field-caption]') ||
        event.target.closest('input, button, a, [data-field-controls]')) return
      event.preventDefault()
      event.stopPropagation()
      start()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'F2' || !(event.target instanceof Element) || !event.target.matches('[data-placement-handle]')) return
      event.preventDefault()
      start()
    }
    tile.addEventListener('click', click, true)
    tile.addEventListener('keydown', key)
    return () => {
      tile.removeEventListener('click', click, true)
      tile.removeEventListener('keydown', key)
    }
  }, [])

  return <>
    <div ref={anchor} className={'absolute end-2 z-10 opacity-0 pointer-events-none ' +
      'group-hover/placement:pointer-events-auto group-hover/placement:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 ' +
      'has-[[data-popup-open]]:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 ' +
      (table && widget.settings?.[name]?.relationView === 'table' ? 'top-control-md' : 'top-0')}>
      <TableDialogHost><Menu.Root modal={false}>
        <Menu.Trigger render={<MoreButton data-layout-menu="field" aria-label={t('fieldMenu') + ' · ' + caption}
          className="h-control-xs w-icon-md" />} />
        <Menu.Portal container={portal}>
          <Menu.Positioner align="end" sideOffset={4} collisionPadding={8} className="z-30">
            <Menu.Popup data-layout-tools="field" className={surface} finalFocus={() => editor.current ?? true}>
              <Menu.Item className={row} onClick={start}>
                <IconPencil aria-hidden className="size-icon-sm" />{t('renameView')}
              </Menu.Item>
              {props.creation && schema.fields[name].relation &&
                <CreationOption {...props} name={name} creation={props.creation} />}
              {toMany(schema.fields[name].relation) && <RelationOptions {...props} name={name} widget={widget}
                linear={linear} change={change} />}
              {table && order(t, position, neighbors.length, to => edit(page => move(page.groups, index, neighbors[to])))}
              {separator}
              <Menu.Item className={row} onClick={() => edit((page, item) => {
                if (table) {
                  page.groups.splice(index, 1)
                  if (!sectionGroups(page, item.section ?? 0).length) page.groups.push(tiles(item.section ?? 0))
                } else removePlacement(item, name)
              })}>
                <IconEyeOff aria-hidden className="size-icon-sm" />{t('hideField')}
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root></TableDialogHost>
    </div>
    {target && createPortal(
      <input ref={editor} autoFocus style={{ font: 'inherit' }} aria-label={t('placementTitle')} defaultValue={caption}
        className={target.hasAttribute('data-field-caption')
          ? 'absolute inset-0 z-20 size-full min-w-0 bg-surface px-inset-md py-0 text-inherit outline-none selection:bg-accent/40'
          : 'absolute start-1 top-0 z-20 max-w-full bg-surface text-sm'}
        onFocus={event => event.currentTarget.select()}
        onBlur={event => {
          rename(undefined)
          const title = event.currentTarget.value.trim()
          if (title !== caption) change({ ...widget.settings?.[name],
            title: title && title !== label(name, schema.fields[name]) ? title : undefined })
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.key !== 'Enter' && event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Escape') event.currentTarget.value = caption
          event.currentTarget.blur()
        }} />, target)}
  </>
}

type SectionDialogProps = Screen & {
  kind: 'relation' | 'analytics'; layout: Layout; tab: number; close: () => void; add: (next: Layout) => void
}

export function SectionDialog({ dark, csrfToken, schema, kind, layout, tab, close, add }: SectionDialogProps) {
  const { t, i18n, input, problem } = useLabels(dark)
  const catalog = useQuery({ ...catalogQuery(useSubject(), i18n.locale), enabled: kind === 'analytics', refetchOnMount: false })
  if (kind === 'relation') return <Modal open onClose={close} title={t('addToManyRelation')}>
    <div className="flex max-h-80 w-72 max-w-full flex-col overflow-y-auto p-1">
      {availableRelations(schema, layout[tab]).map(name => {
        const title = label(name, schema.fields[name])
        return <button key={name} type="button" className={row + ' shrink-0 hover:bg-elevated'}
          onClick={() => add(addRelationSection(layout, tab, name, title))}>{title}</button>
      })}
    </div>
  </Modal>
  if (catalog.isError) return <Modal open onClose={close} title={t('analytics')}>
    <Alert dark={dark} tone="error" title={problem(catalog.error)} />
    <ButtonControl label={t('retry')} appearance={input} onClick={() => void catalog.refetch()} />
  </Modal>
  if (!catalog.data) return <ShellLoading>{t('loading')}</ShellLoading>
  return <WidgetSettings dark={dark} csrfToken={csrfToken} card={schema.object}
    items={catalog.data.items.filter(item => !item.serviceOnly && item.actions.includes('read'))}
    close={close} accept={analytics => add(appendSection(layout, tab, analytics.title, {
      ...blank(0, 'analytics'), analytics, hideTitle: true,
    }))} />
}

function regular(page: Layout[number]) {
  return page.groups.some(group => !['history', 'tasks', 'files', 'comments'].includes(group.widget))
}

export function LayoutTools(props: LayoutToolsProps) {
  const { dark, schema, location, layout, kind, main, capacity, onApply, caption } = props
  const { t, input, problem, i18n } = useLabels(dark)
  const portal = useContext(ControlPortalContext)
  const [open, show] = useState(false)
  const [analytics, configure] = useState<'edit'>()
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
  const special = kind === 'section' ? sectionKind(tab, s) : 'ordinary'
  const table = special === 'table' ? tableField(widget) : undefined
  const pages = layout.flatMap((page, i) => regular(page) ? [{
    index: i, page, title: layoutTitle(page, t) || t('tab') + ' ' + (i + 1),
  }] : []).sort((a, b) => (a.page.tabOrder ?? a.index) - (b.page.tabOrder ?? b.index))
  const destinations = kind !== 'widget' || !open ? [] : pages.flatMap(({ page, title, index: target }) => sections(page).flatMap((part, section) =>
    (target === index && section === s || main && !target && !section || sectionKind(page, section) !== 'ordinary' || !acceptsWidget(page, section, widget)) ? [] : [{
      tab: target, section, caption: title + ' · ' + (layoutTitle(part, t) || t('section') + ' ' + (section + 1)),
    }]))
  const colors = open && kind === 'section' ? colorIconLabels(i18n.locale) : undefined
  const wide = kind === 'section' && special === 'ordinary'
  const containers = wide ? sectionRows(tab, s, pinned) : [g]
  const shown = new Set(containers.flatMap(i => tab.groups[i].rows.flat()))
  const fieldSource = wide ? tiles(s) : widget
  const types = ['recordActions', ...(schema.object === 'Task' ? ['resources', 'subtasks'] as const : [])] as const

  function edit(update: (next: Layout, page: Layout[number], item: LayoutGroup) => Location | void) {
    const next = structuredClone(layout)
    const result = update(next, next[index], next[index].groups[g])
    onApply(next, result?.tab ?? index)
    if (result) show(false)
  }
  function removeGroup(page: Layout[number], i: number) {
    page.groups.splice(i, 1)
    if (neighbors.length === 1) page.groups.push(tiles(s))
  }

  return <>
    <TableDialogHost><Menu.Root modal={false} open={open} onOpenChange={show}>
      <Menu.Trigger render={<MoreButton aria-label={caption} data-layout-menu={kind}
        className={'h-control-sm me-1' + (table ? ' rounded-md relation-heading-action' : '')} />} />
      <Menu.Portal container={portal}>
        <Menu.Positioner align="end" sideOffset={4} collisionPadding={8} className="z-30">
          <Menu.Popup aria-label={caption} data-layout-tools={kind} className={surface}>
            {!table && (wide || widget.widget === 'fields' || widget.widget === 'relations') && <RelatedVisibleFields dark={dark}
              schema={schema} exclude={wide ? placed : undefined} localOnly={fieldSource.widget === 'relations'}
              allowRelated={(source, key) => eligible(source, fieldSource, key)}
              items={[...new Set([...shown, ...Object.keys(schema.fields)])].filter(key => eligible(schema, fieldSource, key) &&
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
                // New main fields join the default run above the description.
                // Fields placed below it explicitly retain their relative order.
                const description = show && kind === 'main' && descriptionKey(schema)
                if (description) {
                  const rows = page.groups[g].rows
                  const boundary = rows.findIndex(row => row.includes(description))
                  if (boundary >= 0) move(rows, rows.length - 1, boundary)
                }
                cleanRows(page, pinned)
              })} />}
            {wide && <Submenu title={t('addWidget')} icon={<IconLayoutGridAdd aria-hidden className="size-icon-sm" />}>
              {types.map(type => <Menu.Item key={type} className={row} onClick={() => edit((_, page) => {
                page.groups.push(blank(s, type))
                cleanRows(page, pinned)
              })}>{t(type)}</Menu.Item>)}
            </Submenu>}
            {table && props.creation && <CreationOption {...props} name={table} creation={props.creation} />}
            {table && <RelationOptions {...props} name={table} widget={widget} linear={false}
              change={settings => edit((_, __, item) => setPlacement(item, table, settings))} />}
            {(special === 'analytics' || kind === 'widget') && (widget.analytics?.kind === 'table' || widget.analytics?.kind === 'list') &&
              <AnalyticsColumns dark={dark} widget={widget.analytics}
                change={fields => edit((_, __, item) => { item.analytics!.fields = fields })} />}
            {special === 'analytics' && <Menu.Item className={row} onClick={() => configure('edit')}>{t('analyticsEdit')}</Menu.Item>}
            {kind === 'section' && !fixed && <>
              {separator}
              {special !== 'ordinary' && <Check title={t('hideWidgetTitle')} checked={!!section.hideTitle}
                change={value => edit((_, page) => {
                  const part = (page.sections ??= sections(page))[s]
                  if (value) { part.hideTitle = true; delete part.collapsed }
                  else delete part.hideTitle
                })} />}
              {!section.hideTitle && <Check title={t('expandedOnOpen')} checked={!section.collapsed}
                change={value => edit((_, page) => { (page.sections ??= sections(page))[s].collapsed = !value })} />}
              {colors && !section.hideTitle &&
                <Submenu title={t('sectionColor')} icon={<IconPalette aria-hidden className="size-icon-sm" />}>
                  <Menu.RadioGroup value={section.color ?? (table ? 'object' : 'neutral')} className="max-h-80 overflow-y-auto">
                    {sectionColors.filter(key => table || key !== 'object').map(key =>
                      <Menu.RadioItem key={key} value={key} className={row} onClick={() => edit((_, page) => {
                        const part = (page.sections ??= sections(page))[s]
                        if (key === 'object' || key === 'neutral' && !table) delete part.color
                        else part.color = key
                      })}>
                        {key === 'object' ? <IconPalette aria-hidden className="size-3" /> :
                          <span className="size-3 rounded-sm border border-divider"
                            style={{ backgroundColor: key === 'neutral' ? undefined : colorAccent(key) }} />}
                        <span className="flex-1">{key === 'object' ? t('color.object') : key === 'neutral' ? t('color.none') : colors(key)}</span>
                        <Menu.RadioItemIndicator><IconCheck aria-hidden className="size-icon-sm" /></Menu.RadioItemIndicator>
                      </Menu.RadioItem>)}
                  </Menu.RadioGroup>
                </Submenu>}
              {props.order && order(t, props.order.position, props.order.length, props.order.move)}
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
              {(special !== 'ordinary' || sections(tab).length > 1) && <Menu.Item className={row + ' text-danger'} onClick={() => {
                if (table) onApply(removeRelationSection(layout, { tab: index, group: g, section: s }), index)
                else edit((_, page) => {
                  if (sections(page).length > 1) removeSection(page, s)
                  else { delete page.sections; page.groups = [tiles(0)] }
                })
              }}>
                <IconTrash aria-hidden className="size-icon-sm" />{t('removeSection')}
              </Menu.Item>}
            </>}
            {kind === 'widget' && <>
              {widget.analytics && <Menu.Item className={row} onClick={() => configure('edit')}>{t('analyticsEdit')}</Menu.Item>}
              <Check title={t('hideWidgetTitle')} checked={!!widget.hideTitle}
                change={value => edit((_, __, item) => { item.hideTitle = value; if (value) delete item.collapsed })} />
              {!widget.hideTitle && <Check title={t('expandedOnOpen')} checked={!widget.collapsed}
                change={value => edit((_, __, item) => { item.collapsed = !value })} />}
              {order(t, movable.indexOf(g), movable.length, to => edit((_, page) => move(page.groups, g, movable[to])))}
              {!!destinations.length && <Submenu title={t('moveWidget')}>
                {destinations.map(to => <Menu.Item key={to.tab + '.' + to.section} className={row}
                  onClick={() => edit(next => transferWidget(next, location, to.tab, to.section))}>{to.caption}</Menu.Item>)}
              </Submenu>}
              <Menu.Item className={row + ' text-danger'} onClick={() => edit((_, page) => removeGroup(page, g))}>
                <IconTrash aria-hidden className="size-icon-sm" />{t('removeWidget')}
              </Menu.Item>
            </>}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root></TableDialogHost>
    {analytics && (catalog.isError ? <>
      <Alert dark={dark} tone="error" title={problem(catalog.error)} />
      <ButtonControl label={t('retry')} appearance={input} onClick={() => void catalog.refetch()} />
    </> : !catalog.data ? <ShellLoading>{t('loading')}</ShellLoading> :
      <WidgetSettings dark={dark} csrfToken={props.csrfToken} card={schema.object}
        items={catalog.data.items.filter(item => !item.serviceOnly && item.actions.includes('read'))}
        widget={widget.analytics} close={() => configure(undefined)}
        accept={value => {
          edit((_, page, current) => {
            current.analytics = value
            const heading = special === 'analytics' ? (page.sections ??= sections(page))[s] : current
            heading.title = value.title
            delete heading.titleKey
          })
          configure(undefined)
        }} />)}
  </>
}
