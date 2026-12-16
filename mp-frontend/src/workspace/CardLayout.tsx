import { DragDropProvider, PointerSensor } from '@dnd-kit/react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconGripVertical } from '@tabler/icons-react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { lazy, Suspense, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { request, RecordRequestError, type DraftNode, type RecordProjection } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CardSection, type SectionDisclosure } from '../ui/card/CardSection'
import { activityTabs, CardBody } from '../ui/card/CardBody'
import { frameLabels } from '../ui/card/card-frame-labels'
import { CardFieldSlot, CardTitleFrame } from '../ui/card/CardFrame'
import { initialCardLayout as metrics } from '../ui/card/card-layout'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Alert } from '../ui/feedback/Feedback'
import { feedbackLabels, fieldFeedback } from '../ui/feedback/messages'
import { FieldLayoutGroup, FieldSet } from '../ui/field-presentation'
import { RecordInput, type RecordInputProps } from './RecordInput'
import { quiet, type Screen, useLabels } from './runtime'
import { useInputLabels } from './input-labels'
import { useFieldDisplay } from './field-display'
import {
  describeLayout, disabledPriorityKey, fieldVisible, isAuditField, label, layoutFields, parseLayout, priorityKey, taskRequests, type Layout,
} from './schema'
import {
  CardSectionsContext, canDropInRow, canSwap, dropInRow, eligible, layoutPath, layoutQuery, layoutTitle, move, placementId,
  publication, publishable, rowWidths, sectionGroups, sections, setPlacement, startTab,
  swapFields, type FieldLocation, type Location, type WorkingCopy,
} from './card-layout-model'
import { pointerCollisions, SlotKeyboard } from '../ui/records/SortableRecords'
import { useMemberCreation, type MemberPatch } from './useMemberCreation'
import { Choice } from './BuilderFields'
import { usePipelineLabels } from './pipeline-labels'
import { DraftPipelineStrip } from './PipelineStrip'
import { appendField, canAppend, cleanRows, isTileRow, prepareLayout, tiles } from './layout-rows'
import { LayoutPosition, moveLayoutPosition } from './LayoutPosition'
import { LayoutTools, type LayoutToolsProps } from './LayoutTools'
import { useLayoutCommands } from './layout-commands'
import { LayoutLayer, LayoutSpace } from './LayoutLayer'
import { Activity } from './Activity'
import { CardActionWidget } from './CardActionWidget'
import { useTaskContexts } from './task-context-model'
import { useCardDisplay } from './useCardRelations'

type Props = Screen & Pick<RecordInputProps, 'onOpen' | 'onInvalid' | 'onChange' | 'revision' | 'relatedDrafts'> & {
  relatedInputs?: readonly DraftNode[]
  onPatchMember?: (patch: MemberPatch) => Promise<void>
  row: RecordProjection; admin: boolean; expanded: boolean; version?: number; writable: boolean
  issues: RecordRequestError['issues']; editing: boolean; configure: (active: boolean) => void
  timingFields?: ReadonlySet<string>
  tasksEnabled?: boolean
  historyEnabled?: boolean
  disabled?: boolean; publishing?: (busy: boolean) => void; focusComments?: string; stages?: ReactNode
}

const CardAnalyticsWidget = lazy(() => import('./CardAnalyticsWidget'))
const TaskLinks = lazy(() => import('./TaskLinks'))
const TaskResources = lazy(() => import('./TaskResources'))
const sensors = [PointerSensor, SlotKeyboard]
function activityWidget(widget: string) {
  return widget === 'comments' || activityTabs.some(id => id === widget)
}
const columns = ['', '', '@3xl:grid-cols-2', '@3xl:grid-cols-2 @5xl:grid-cols-3',
  '@3xl:grid-cols-2 @5xl:grid-cols-3 @7xl:grid-cols-4']

export function CardLayout(props: Props) {
  const { expanded, dark, schema, csrfToken, admin, editing, configure, row, version, writable, issues } = props
  const { t, action, i18n, problem } = useLabels(dark)
  const { t: input } = useInputLabels()
  const { t: pipeline } = usePipelineLabels(dark)
  const display = useFieldDisplay()
  const creation = useMemberCreation(props)
  const [lastTab, rememberTab] = useWorkspaceState('card.tab.' + schema.object,
    z.object({ record: z.string(), tab: z.string() }).optional(), undefined)
  const [previewTab, previewPage] = useState<string>()
  const active = editing ? previewTab : lastTab?.record === row.id ? lastTab.tab : undefined
  function switchTab(tab?: string) {
    if (editing) previewPage(tab)
    else rememberTab(tab === undefined ? undefined : { record: row.id, tab })
  }
  const preferences = useContext(CardSectionsContext)
  const [preview, setPreview] = useState<Record<string, boolean>>({})
  const [dismissed, dismiss] = useState<Set<string>>()
  const [revealedFields, revealFields] = useState('')
  const [discussionDenied, denyDiscussion] = useState<string>()
  const [filesDenied, denyFiles] = useState<string>()
  const [tabKeys, setTabKeys] = useState<string[]>([])
  const [dragging, setDragging] = useState<FieldLocation>()
  const [copy, change] = useState<WorkingCopy>()
  const canvas = useRef<HTMLDivElement>(null)
  const moved = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (!moved.current) return
    // Moving between rows remounts the field and drops the library's original handle.
    const action = canvas.current?.querySelector<HTMLElement>(`[data-placement-id="${CSS.escape(moved.current)}"] [data-placement-handle]`)
    moved.current = undefined
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) action?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [copy])
  const client = useQueryClient()
  const cardVariant = expanded ? 'detail' : 'compact'
  const variant = version ? cardVariant : 'create'
  const task = schema.object === 'Task' && !!version
  const contexts = useTaskContexts(csrfToken, row.id, task ? version : undefined, editing)
  const contextPages = useCardDisplay(task ? [row.id, schema.revision] : undefined,
    contexts.isSuccess ? contexts.data.pages : undefined, contexts.isPending)
  const templates = task ? contextPages?.[0].templates : undefined
  const template = templates?.[cardVariant]
  const { queryKey, queryFn } = layoutQuery(schema, variant, cardVariant, template)
  const current = useQuery({
    ...quiet, queryKey, queryFn, enabled: !task || !contexts.isPending, refetchOnWindowFocus: !editing, refetchOnReconnect: !editing,
  })
  const selectedTemplate = current.data?.template
  const path = layoutPath(schema, variant, selectedTemplate)
  function end() {
    configure(false)
    change(undefined)
    setDragging(undefined)
    switchTab(undefined)
  }
  const publish = useMutation({
    ...quiet,
    onMutate: () => props.publishing?.(true),
    onSettled: () => props.publishing?.(false),
    mutationFn: async (content: Layout) => {
      if (!admin || !copy) throw new RecordRequestError(403)
      await client.cancelQueries({ queryKey })
      const fields = layoutFields(content)
      const normalized = parseLayout(content, fields, schema)
      if (!normalized) throw new Error('Invalid layout')
      const result = publication.parse(await request(path, {
        method: 'PUT', csrfToken, body: { fields, revision: schema.revision, version: copy.version, content: normalized },
      }))
      const layout = parseLayout(result.content, result.fields, schema)
      if (!layout || result.revision !== schema.revision) throw new RecordRequestError(409)
      return { version: result.version, layout, template: selectedTemplate }
    },
    onSuccess(data) { client.setQueryData(queryKey, data); end() },
  })
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  // The selector is create-only. Imported layouts can predate this
  // field and the chosen graph, not a free stage choice, supplies its start.
  const primary = schema.pipelines?.[0]
  const selector = !version ? primary?.selector : undefined
  const canChoose = selector && schema.fields[selector]?.create && fieldVisible(schema.fields[selector], 'create') &&
    row.ruleStates?.[selector]?.visible !== false
  const chosenPipeline = schema.pipelines?.find(item => selector && item.key === row.values[selector]) ?? primary
  function visible(name: string) {
    if (name === selector || name === primary?.field) return false
    const field = schema.fields[name]
    return field && row.ruleStates?.[name]?.visible !== false && fieldVisible(field, variant)
  }
  const errors = issues.length ? Object.keys(schema.fields).filter(name => visible(name) &&
    fieldFeedback(issues, { object: row.object, id: row.id, field: name,
      attributes: schema.fields[name].attributes.map(attr => attr.key) }, labels).issue).join(',') : ''
  useLayoutEffect(() => {
    revealFields('')
    dismiss(undefined)
  }, [props.focusComments])
  useLayoutEffect(() => {
    if (!errors) return
    // Typing the first correction clears the error. Keep its field in view
    // until the user leaves this record or explicitly closes the section.
    revealFields(errors)
    dismiss(undefined)
    switchTab(undefined)
  }, [errors])
  const valid = !copy || publishable(copy.layout, schema)
  useLayoutCommands(editing || admin && !current.isError && current.data?.layout ? {
    editing, disabled: !!props.disabled || !editing && current.isFetching || publish.isPending,
    canSave: admin && !!copy && valid,
    start() {
      if (!admin || !current.data?.layout) return
      publish.reset()
      previewPage(String(index))
      setPreview(state)
      const draft = prepareLayout(current.data.layout, main)
      // Keep the primary group pinned when a tab gets a name or a sibling.
      if (main) draft[0].sections ??= sections(draft[0])
      setTabKeys(draft.map((_, i) => String(i)))
      change({ layout: draft, version: current.data.version })
      configure(true)
    },
    cancel() {
      end()
      if (publish.isError) void current.refetch()
    },
    save() { if (copy && valid && admin) publish.mutate(copy.layout) },
  } : undefined)
  if (current.isError && !copy) return <><Alert tone="error" dark={dark} title={problem(current.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void current.refetch()} /></>
  if (!current.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const layout = copy?.layout ?? current.data.layout ?? describeLayout(schema)
  const card = frameLabels[i18n.locale === 'ru' ? 'ru' : 'en']
  // The editor still addresses original placements, including a standalone
  // discussion. In read mode conversations always belong to the bottom dock.
  const dock = editing && layout.length > 1 ? layout.findIndex(page => {
    const [group] = page.groups
    return !page.start && !page.sections && !layoutTitle(page, t) && page.groups.length === 1 && group.widget === 'comments' &&
      !layoutTitle(group, t) && !group.hideTitle && !group.collapsed && !group.section && group.width === 'full'
  }) : -1
  const inlineThread = editing && dock < 0 && layout.some(page => page.groups.some(group => group.widget === 'comments'))
  const showThread = !!version && !inlineThread && (discussionDenied !== row.id || !!props.focusComments)
  const enabled = { tasks: !!props.tasksEnabled, files: filesDenied !== row.id, history: props.historyEnabled !== false }
  const services = !editing && version ? activityTabs.filter(id => enabled[id]) : []
  const invalid = new Set(revealedFields && !editing ? revealedFields.split(',').filter(visible) : [])
  const hasError = (group: Layout[number]['groups'][number]) => group.rows.some(keys => keys.some(key => invalid.has(key))) ||
    group.widget === 'resources' && taskRequests.some(key => invalid.has(key))
  const errorTab = invalid.size ? layout.findIndex(page => page.groups.some(hasError)) : -1
  // Filter by original index. Renumbering here would change disclosure keys,
  // field-error targets and the placements used when opening the editor.
  const pages = layout.flatMap((page, i) => {
    const first = page.groups.find(group => editing || !activityWidget(group.widget))
    if (!first || i === dock) return []
    return [{ id: String(i), index: i, name: layoutTitle(page, t) || t(first.widget === 'fields' ? 'details' : first.widget) }]
  })
  const initial = errorTab >= 0 ? errorTab : startTab(layout)
  const preferred = active ?? String(initial)
  const selectedPage = pages.find(page => page.id === preferred) ?? pages.find(page => page.index === initial) ?? pages[0]
  const selectedService = services.find(id => id === active) ?? (!active && layout[initial].start &&
    !pages.some(page => page.index === initial) ? services.find(id => layout[initial].groups.some(group => group.widget === id)) : undefined)
  const activeId = selectedService ?? selectedPage?.id ?? services[0] ?? ''
  const index = selectedPage?.index ?? 0
  const tab = layout[index]
  const inherited = current.data.inheritedVersion
  const scope = schema.object + '.' + (selectedTemplate ?? (inherited === undefined ? variant : 'create.' + cardVariant))
  const layoutVersion = inherited ?? current.data.version
  const saved = preferences?.current?.[scope]
  const state = editing || !preferences ? preview : saved?.version === layoutVersion ? saved.open : {}
  function disclosure(key: string, initial: boolean, reveal = false): SectionDisclosure {
    // A deep link or a validation error can temporarily reveal a placement.
    // Only an explicit toggle changes the reader's saved preference.
    const forced = !editing && reveal && !dismissed?.has(key)
    return {
      open: !!forced || (state[key] ?? initial),
      change(open) {
        if (forced) dismiss(previous => new Set(previous).add(key))
        const next = { ...state, [key]: open }
        if (editing || !preferences) setPreview(next)
        else preferences.setDraft({ ...preferences.current, [scope]: { version: layoutVersion, open: next } })
      },
    }
  }
  const revealWidget = (group: Layout[number]['groups'][number]) =>
    errorTab >= 0 ? hasError(group) : !!props.focusComments && group.widget === 'comments'
  const title = schema.titleField && visible(schema.titleField) ? schema.titleField : undefined
  const first = layout[0].groups[0]
  // V1 kept the primary block in the first unnamed section of the first tab.
  // Default cards have the same group in a standalone unnamed page.
  const firstSection = layout[0].sections?.[0]
  const main = first.widget === 'fields' && first.width === 'full' && !layoutTitle(first, t) && !first.collapsed &&
    (firstSection ? !first.section && !layoutTitle(firstSection, t) && !firstSection.collapsed :
      !layoutTitle(layout[0], t) && layout[0].groups.length === 1 && first.style === 'linear')
  const capacity = expanded ? 8 : 4
  function apply(next: Layout, page: number) {
    if (!copy || publish.isPending) return
    if (layout.length !== next.length) setTabKeys(next.map((_, i) => String(i)))
    change({ ...copy, layout: next })
    if (page !== index) previewPage(String(page))
  }
  function moveTab(id: string, position: number) {
    // The pinned primary block must remain the first group on the first page.
    // Resolve the visible destination past any docked discussion page.
    const from = Number(id)
    const to = pages[position + Number(main)]?.index
    if (position < 0 || to === undefined || from === to || main && from === 0) return
    const next = structuredClone(layout)
    const keys = [...tabKeys]
    move(keys, from, to)
    move(next, from, to)
    setTabKeys(keys)
    apply(next, to)
  }
  function tools(kind: LayoutToolsProps['kind'], location: Location, caption: string, className?: string,
    dimensions?: LayoutToolsProps['dimensions']) {
    return editing && copy && <LayoutTools dark={dark} csrfToken={csrfToken} schema={schema}
      key={kind + ':' + location.tab} className={className} caption={caption} kind={kind}
      location={location} layout={layout} main={main} variant={variant} addSection={addSection} capacity={capacity} dimensions={dimensions}
      templates={selectedTemplate ? templates : undefined} onApply={(next, page) =>
        apply(next, main && location.tab === 0 && location.group === 0 && kind !== 'tab' ? index : page)} />
  }
  function addSection() {
    const next = structuredClone(layout)
    const page = next[index]
    const parts = page.sections ??= sections(page)
    const number = parts.push({ title: t('section') + ' ' + (parts.length + 1), columns: 2 }) - 1
    page.groups.push(tiles(number))
    apply(next, index)
    requestAnimationFrame(() => canvas.current?.querySelector<HTMLElement>('[data-layout-section="' + number + '"]')
      ?.scrollIntoView({ block: 'nearest' }))
  }
  const tagField = schema.tagField && schema.fields[schema.tagField]?.type === 'multi_enum' ? schema.tagField : undefined
  const tagAdd = tagField && layout.some(page => page.groups.some(group => group.settings?.[tagField]?.allowAdd === false))
    ? false : undefined
  const priority = disabledPriorityKey(schema) ?? priorityKey(schema)
  function outsideBody(name: string) {
    return name === tagField || !editing && name === priority
  }
  function visibleBodyField(name: string) {
    return !outsideBody(name) && visible(name)
  }
  const heading = (title && display(schema.fields[title], row.values, title)) || (version ? schema.object : t('new'))
  const copyLabels = { copy: input('copyField'), copied: input('fieldCopied'), failed: input('fieldCopyFailed') }
  function renderField(name: string, cell?: { tab: number; group: number; row: number; dimensions?: { units: number; max: number; names: string[]; widths: number[] } },
    slot?: 'main' | 'tags' | 'editor' | 'audit', heading?: RecordInputProps['relationSection']) {
    const group = cell && layout[cell.tab].groups[cell.group]
    const definition = schema.fields[name]
    const options = group?.settings?.[name]
    const caption = options?.title || (options?.relationView === 'table' && group && !group.hideTitle && !group.collapsed && layoutTitle(group, t))
    const field = caption ? { ...definition, settings: { ...definition.settings, label: caption } } : definition
    const feedback = fieldFeedback(issues, {
      object: row.object, id: row.id, field: name, attributes: field.attributes.map(attr => attr.key),
      fieldLabel: key => Object.hasOwn(schema.fields, key) && visible(key) ? label(key, schema.fields[key]) : undefined,
    }, labels)
    const linear = (slot === 'main' || group?.linearBlock) && !isAuditField(name) && (options?.style ?? group?.style) === 'linear'
    const dimensions = cell?.dimensions
    const style = {
      ...(group && linear ? { '--spacing-field-label': (options?.labelWidth ?? group.labelWidth) + 'px' } : {}),
      ...(dimensions ? { '--tile-width': 'var(--layout-preview-width,' +
        (options?.units ? dimensions.units * (metrics.width / 4) + 'px' : 100 * dimensions.units / capacity + '%') + ')' } : {}),
    } as CSSProperties
    const placement = cell && { tab: cell.tab, group: cell.group, row: cell.row, field: name }
    return <div key={name} data-placement={name} data-placement-id={placement && placementId(placement)}
      className={'group/placement relative min-w-0 has-[[data-popup-open]]:inset-ring has-[[data-popup-open]]:inset-ring-accent ' + (dimensions ? 'w-full max-w-full @min-[480px]/widget:w-(--tile-width)' : '')} style={style}>
      <CardFieldSlot inert={editing} layout={!cell && !slot ? 'title' : linear ? 'linear' : 'tile'}>
        <FieldSet copy={copyLabels}>
          <RecordInput {...props} name={name} cardTitle={!cell && !slot} cardTags={slot === 'tags'}
            hideLabel={slot === 'tags' || slot === 'editor' || heading?.title === label(name, field)}
            relationSection={options?.relationView === 'table' ? heading : undefined} mode={version ? 'saved' : 'create'}
            tables={options?.tables} allowAdd={slot === 'tags' ? tagAdd : options?.allowAdd}
            createMember={options?.relationView === 'table' ? target => creation.command(name, target) : undefined}
            onEditMember={props.onPatchMember ? (target, id) => creation.command(name, target, id)?.open() : undefined}
            relationView={options?.relationView ?? (group?.widget === 'relations' ? 'rows' : undefined)}
            field={writable || !version ? field : { ...field, update: false }} {...feedback} />
        </FieldSet>
      </CardFieldSlot>
      {editing && copy && placement && group && eligible(schema, group, name) &&
        <LayoutLayer dark={dark} caption={label(name, field)} accepts={source => canSwap(layout, source, placement, schema)}
          location={placement} units={dimensions?.units ?? 1} maxUnits={dimensions?.max ?? 1}
          resize={dimensions ? units => {
            const next = structuredClone(layout)
            const item = next[placement.tab].groups[placement.group]
            dimensions.names.forEach((key, i) => setPlacement(item, key, {
              ...item.settings?.[key], units: key === name ? units : dimensions.widths[i],
            }))
            apply(next, index)
          } : undefined}>
          {tools('field', placement, t('placement') + ' ' + label(name, field),
            'absolute end-7 top-0 z-10 bg-surface! opacity-0 group-hover/placement:opacity-100 ' +
            'group-focus-within/placement:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100', dimensions)}
        </LayoutLayer>}
    </div>
  }
  const fields: ReactNode[] = []
  const details: ReactNode[] = []
  let editor: ReactNode
  const tags = tagField && row.ruleStates?.[tagField]?.visible !== false &&
    renderField(tagField, undefined, 'tags')
  function specialRow(key: string, r: number, slot: 'editor' | 'audit') {
    return renderField(key, { tab: 0, group: 0, row: r }, slot)
  }
  if (main) {
    for (const [r, keys] of first.rows.entries()) {
      const rowFields: string[] = []
      for (const key of keys) {
        if (!visibleBodyField(key) || !current.data.version && props.timingFields?.has(key)) continue
        const field = schema.fields[key]
        if (isAuditField(key)) details.push(specialRow(key, r, 'audit'))
        else if (key === 'description' && ['rich_text', 'long_text'].includes(field.component ?? field.type)) {
          editor = specialRow(key, r, 'editor')
        } else rowFields.push(key)
      }
      if (rowFields.length) fields.push(fieldRow(0, 0, r, rowFields))
    }
  }
  function fieldRow(page: number, g: number, r: number, names: string[], heading?: RecordInputProps['relationSection']) {
    const group = layout[page].groups[g]
    const primary = main && group === first
    const widths = rowWidths(group, names, capacity)
    const free = Math.max(0, capacity - widths.reduce((a, b) => a + b, 0))
    const location = { tab: page, group: g, row: r }
    return <div key={r} data-layout-row={r} className="group/row @container/widget relative w-full min-w-0">
      {editing && <LayoutPosition kind={!primary && isTileRow(group) ? 'widget' : 'row'} main={main} layout={layout} location={location}>
        <button type="button" aria-label={t('move') + ' ' + t('row') + ' ' + (r + 1)}
          className="absolute start-0 top-1/2 z-10 hidden w-3 -translate-y-1/2 text-muted opacity-0 data-[layout-position]:flex
            group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100">
          <IconGripVertical aria-hidden className="h-5 w-3" />
        </button>
      </LayoutPosition>}
      <div className={'flex min-w-0 flex-wrap items-start @min-[480px]/widget:flex-nowrap ' + (editing ? 'rounded-md inset-ring inset-ring-control-border' : '')}>
        {names.map((name, i) => renderField(name, { ...location,
          dimensions: { units: widths[i], max: widths[i] + free, names, widths },
        }, primary ? 'main' : undefined, heading))}
        {editing && free > 0 && names.length < 4 && <LayoutSpace location={location} free={free}
          accepts={source => canDropInRow(layout, source, location, schema)}>
          {dragging && <span className="pointer-events-none truncate text-xs text-muted">{t('dropField')}</span>}
        </LayoutSpace>}
      </div>
    </div>
  }
  function nextRow(page: number, group: number, block: boolean) {
    const target = { tab: page, group, row: layout[page].groups[group].rows.length }
    if (!dragging || !canAppend(layout, dragging, target, schema)) return
    return <LayoutSpace location={target} free={capacity} append={block ? 'block' : 'section'}
      accepts={source => canAppend(layout, source, target, schema)}>
      {t('dropField')}
    </LayoutSpace>
  }
  function visibleWidget(group: Layout[number]['groups'][number]) {
    if (editing) return !main || group !== first || details.length > 0
    if (activityWidget(group.widget) || isTileRow(group) && !group.rows.some(row => row.length)) return false
    if (main && group === first) return details.length > 0
    // An imported section can consist entirely of tags and priority.
    return !group.rows.some(keys => keys.some(outsideBody)) || group.rows.some(keys => keys.some(visibleBodyField))
  }
  function singleRelation(group: Layout[number]['groups'][number]) {
    if (editing || main && group === first || group.widget !== 'fields' && group.widget !== 'relations') return
    const keys = group.rows.flat().filter(visibleBodyField)
    if (keys.length === 1 && ['many', 'parents'].includes(schema.fields[keys[0]].relation ?? '')) return keys[0]
  }
  function renderWidget(g: number, count: number, section?: RecordInputProps['relationSection']) {
    const group = tab.groups[g]
    const standalone = !layoutTitle(tab, t) && !tab.sections && tab.groups.length === 1 && !layoutTitle(group, t) && !group.collapsed
    const table = group.rows.length === 1 && group.rows[0].length === 1 &&
      group.settings?.[group.rows[0][0]]?.relationView === 'table'
    const relation = singleRelation(group)
    let widgetTitle = layoutTitle(group, t)
    if (group.hideTitle || standalone || table && !group.collapsed || relation && section) widgetTitle = ''
    else if (!widgetTitle && relation) widgetTitle = group.collapsed ? label(relation, schema.fields[relation]) : ''
    else if (!widgetTitle && (group.widget !== 'fields' || group.collapsed)) widgetTitle = t(group.widget)
    const heading = widgetTitle ? { title: widgetTitle, height: metrics.sectionHeight,
      disclosure: disclosure(index + '.widget.' + g, !group.collapsed, revealWidget(group)) } : undefined
    const tableHeading = relation && group.settings?.[relation]?.relationView === 'table'
    const content = main && group === first ?
      details.length > 0 && <CardSection dark={dark} height={metrics.sectionHeight} title={card('info')}
        disclosure={disclosure('audit', schema.object !== 'Task', Array.from(invalid).some(isAuditField))}>
        <div className="grid gap-2 px-1 pb-2 @min-[26rem]:grid-cols-2">{details}</div>
      </CardSection> : group.widget === 'fields' || group.widget === 'relations' ?
      <FieldSet layout={group.linearBlock ? 'linear' : 'tile'} usage="card">
        <FieldLayoutGroup labelWidth={group.labelWidth}>
          {group.rows.map((keys, r) => {
            const fields = keys.filter(visibleBodyField)
            return fields.length ? fieldRow(index, g, r, fields, relation ? section ?? heading : undefined) : null
          })}
          {group.linearBlock && nextRow(index, g, true)}
        </FieldLayoutGroup>
      </FieldSet> : group.widget === 'resources' ? <div inert={editing} className="grid min-w-0 gap-2 p-1">
        <FieldLayoutGroup labelWidth={group.labelWidth}>
          {taskRequests.map((name, r) => visible(name) && !tab.groups.some(item => item.rows.some(row => row.includes(name))) &&
            renderField(name, { tab: index, group: g, row: r }))}
        </FieldLayoutGroup>
        {version ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <TaskResources dark={dark} csrfToken={csrfToken} task={{ ...row, version }}
            writable={writable && !editing} pending={props.disabled} />
        </Suspense> : <p className="text-sm text-muted">{t('saveFirst')}</p>}
      </div> : <div inert={editing}>{!version ? <p className="p-2 text-sm text-muted">{t('saveFirst')}</p> :
        group.widget === 'taskContexts' ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <TaskLinks dark={dark} csrfToken={csrfToken} query={contexts} pages={contextPages} row={{ ...row, version }}
            writable={writable && !editing} pending={props.disabled} onOpen={props.onOpen} />
        </Suspense> : group.widget === 'analytics' ? group.analytics && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <CardAnalyticsWidget widget={group.analytics} object={schema.object} id={row.id}
            csrfToken={csrfToken} dark={dark} onOpen={props.onOpen} />
        </Suspense> : group.widget === 'recordActions' ? <CardActionWidget {...props} id={row.id} /> :
          group.widget !== 'comments' && !enabled[group.widget] ? <p className="p-2 text-sm text-muted">{t(group.widget)}</p> :
          <Activity {...props} id={row.id} widget={group.widget} />}</div>
    const span = group.width === 'full' ? 'col-span-full' :
      group.width === 'half' && count >= 3 ? (count === 4 ? '@7xl:col-span-2' : '@5xl:col-span-2') : ''
    const hasHeader = widgetTitle || tableHeading && section || main && group === first
    return <section key={g} data-widget={group.widget} className={'@container/widget relative min-w-0 rounded-lg bg-surface ' +
      (hasHeader ? '' : 'p-1.25 ') +
      span + (editing ? ' ring-divider ring-1' : '')}>
      {editing && !(main && group === first) && !isTileRow(group) && <div className="absolute end-16 top-0 z-10 flex items-center gap-1 rounded bg-surface text-xs text-muted">
        {tools('widget', { tab: index, group: g }, t('widget') + ' ' + (g + 1))}
      </div>}
      {editing && isTileRow(group) && !group.rows.length && !dragging &&
        <div className="flex min-h-control-md items-center px-2 text-sm text-muted">{t('emptySection')}</div>}
      {heading && !tableHeading ? <CardSection {...heading} dark={dark}>
        <div className="p-1.25">{content}</div>
      </CardSection> : content}
    </section>
  }
  return <div ref={canvas} className="@container relative flex min-h-0 min-w-0 flex-1 flex-col"
    style={{ '--spacing-control-md': metrics.rowHeight + 'px' } as CSSProperties}>
    {!current.data.layout && <Alert dark={dark} tone="warning" title={t('invalidLayout')} />}
    {!!preferences?.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(preferences.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void preferences.reload()} />
    </div>}
    {editing && (publish.isError || !valid) && <Alert dark={dark} tone="error"
      title={publish.isError ? problem(publish.error) : t('layoutInvalid')} />}
    <DragDropProvider sensors={sensors} onCollision={pointerCollisions}
      onDragStart={({ operation }) => setDragging(operation.source?.data.location)}
      onDragEnd={({ canceled, operation: { source, target, activatorEvent } }) => {
        setDragging(undefined)
        if (!copy || canceled || !target || !source || source.id === target.id) return
        if (source.data.position) {
          const next = moveLayoutPosition(copy.layout, source.data.position, target.data.position, main)
          if (next) apply(next, index)
          return
        }
        const from: FieldLocation = source.data.location
        const to = target.data.location
        const next = target.data.append ? appendField(layout, from, to, schema, main, target.data.append === 'block')
          : target.data.free !== undefined ? dropInRow(layout, from, to, schema, target.data.free)
            : swapFields(layout, from, to, schema)
        if (!next) return
        const section = layout[to.tab].groups[to.group].section ?? 0
        if (target.data.free !== undefined) cleanRows(next[to.tab], main && to.tab === 0)
        if (activatorEvent instanceof KeyboardEvent) {
          const group = sectionGroups(next[to.tab], section).find(g => next[to.tab].groups[g].rows.some(row => row.includes(from.field)))
          if (group !== undefined) moved.current = placementId({ tab: to.tab, group, field: from.field })
        }
        apply(next, index)
    }}>
      {editing && main && <div className="absolute end-8 top-1 z-10 flex items-center gap-1 rounded bg-surface px-1 text-xs text-muted">
        {tools('main', { tab: 0, group: 0 }, t('mainBlock'))}
        {t('mainBlock')}
        {selectedTemplate && <span> · {t('taskTemplate')}</span>}
      </div>}
      {title && <CardTitleFrame layout={metrics} heading={heading}>
        {renderField(title)}
      </CardTitleFrame>}
      <CardBody layout={metrics} dark={dark} label={t('tabs')} stages={!version && chosenPipeline
        ? <div inert={editing || props.disabled}>
          {canChoose && schema.pipelines && <div className="p-3">
            <Choice label={pipeline('title')} dark={dark} value={chosenPipeline.key} items={schema.pipelines.map(item => item.key)}
            display={key => schema.pipelines?.find(item => item.key === key)?.label ?? key}
            change={key => props.onChange?.({ [selector]: key })} />
          </div>}
          {schema.fields[chosenPipeline.field] && fieldVisible(schema.fields[chosenPipeline.field], 'create') &&
            row.ruleStates?.[chosenPipeline.field]?.visible !== false &&
            <DraftPipelineStrip dark={dark} schema={schema} graph={chosenPipeline} />}
        </div> : props.stages} tags={tags} editor={editor}
        active={activeId} select={switchTab} commentsLabel={card('comments')}
        commentsDisclosure={disclosure('comments', true, !!props.focusComments)}
        comments={showThread && <>
          <div className="flex min-h-0 flex-col" inert={editing}>
            <Activity {...props} id={row.id} widget="comments"
              onDiscussionDenied={denied => denyDiscussion(denied ? row.id : undefined)} />
          </div>
        </>}
        reorder={editing ? { first: Number(main), keys: tabKeys, moveTab } : undefined}
        commands={tools('tab', { tab: index, group: 0 }, t('tab') + ' ' + (index + 1), 'text-current!')}
        tabs={[...pages.map(({ id, name }) => ({
          id, name,
          content: id === activeId && <>
            {sections(tab).map((section, s) => {
              const groups = sectionGroups(tab, s).filter(g => visibleWidget(tab.groups[g]))
              if (!groups.length) return editing && main && index === 0 && s === 0 ?
                <div key={s} className="flex items-center gap-1 px-1 text-xs text-muted">
                  {tools('section', { tab: index, group: 0 }, t('section') + ' 1')}
                  {t('section')} 1
                </div> : null
              // Only a table that owns the whole section can put its commands
              // beside the section disclosure. Shared sections keep local toolbars.
              const group = tab.groups[groups[0]]
              const relation = groups.length === 1 && singleRelation(group)
              const table = relation && group.settings?.[relation]?.relationView === 'table'
              const title = layoutTitle(section, t) || (section.collapsed ? t('section') + ' ' + (s + 1) : '')
              const heading = title ? { title, height: metrics.sectionHeight,
                disclosure: disclosure(index + '.section.' + s, !section.collapsed, groups.some(g => revealWidget(tab.groups[g]))) } : undefined
              const content = <div className={'grid min-w-0 grid-cols-1 items-start gap-1.25 ' + columns[section.columns]}>
                {groups.map(g => renderWidget(g, section.columns, relation ? heading : undefined))}
                {nextRow(index, groups[0], false)}
              </div>
              return <div key={s} data-layout-section={s} className="relative min-w-0">
                {editing && <div className="absolute end-24 top-0 z-20 flex items-center gap-1 rounded bg-surface text-xs text-muted">
                  {tools('section', { tab: index, group: groups[0] }, t('section') + ' ' + (s + 1))}
                </div>}
                {heading && !table ? <CardSection {...heading} dark={dark}>{content}</CardSection> : content}
              </div>
            })}
          </>,
        })), ...services.map(id => ({
          id, name: t(id), surface: true,
          content: id === activeId && <div data-widget={id} className="min-w-0 p-1.25">
            <Activity {...props} id={row.id} widget={id} onFilesDenied={denyFiles} />
          </div>,
        }))]}>
        {(fields.length > 0 || main && dragging) && <FieldSet layout="linear" usage="card">
          <FieldLayoutGroup labelWidth={first.labelWidth}>{fields}{nextRow(0, 0, true)}</FieldLayoutGroup>
        </FieldSet>}
      </CardBody>
    </DragDropProvider>
    {creation.dialog}
  </div>
}
