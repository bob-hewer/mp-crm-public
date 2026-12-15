import { DragDropProvider, PointerSensor } from '@dnd-kit/react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconLayoutDashboard } from '@tabler/icons-react'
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
import { MoreButton } from '../ui/MoreButton'
import { RecordInput, type RecordInputProps } from './RecordInput'
import { quiet, type Screen, useLabels } from './runtime'
import { useInputLabels } from './input-labels'
import { useFieldDisplay } from './field-display'
import {
  describeLayout, disabledPriorityKey, fieldVisible, isAuditField, label, layoutFields, parseLayout, priorityKey, taskRequests, type Layout,
} from './schema'
import {
  CardSectionsContext, canSwap, eligible, layoutPath, layoutTitle, placementId, publication, readLayout, sectionGroups, sections, setPlacement, startTab,
  swapFields, type Location, type WorkingCopy,
} from './card-layout-model'
import { pointerCollisions, SlotKeyboard } from '../ui/records/SortableRecords'
import { useMemberCreation, type MemberPatch } from './useMemberCreation'
import { Choice } from './BuilderFields'
import { usePipelineLabels } from './pipeline-labels'
import { LayoutDialog } from './LayoutDialog'
import { LayoutLayer } from './LayoutLayer'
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
  const [location, inspect] = useState<Location>()
  const [selected, select] = useState<Location>()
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
  const queryKey = ['crm', 'layout', layoutPath(schema, variant, template), schema.revision, cardVariant]
  const current = useQuery({
    ...quiet, queryKey, enabled: !task || !contexts.isPending, refetchOnWindowFocus: !editing, refetchOnReconnect: !editing,
    queryFn: ({ signal }) => readLayout(schema, variant, signal, cardVariant, template),
  })
  const selectedTemplate = current.data?.template
  const path = layoutPath(schema, variant, selectedTemplate)
  function end() {
    inspect(undefined)
    select(undefined)
    configure(false)
    change(undefined)
    switchTab(undefined)
  }
  const publish = useMutation({
    ...quiet,
    onMutate: () => props.publishing?.(true),
    onSettled: () => props.publishing?.(false),
    mutationFn: async (content: Layout | null) => {
      if (!admin || !copy) throw new RecordRequestError(403)
      await client.cancelQueries({ queryKey })
      if (!content) {
        if (!copy.version) throw new RecordRequestError(409)
        await request(path + '?version=' + copy.version, { method: 'DELETE', csrfToken })
        if (variant === 'create' || selectedTemplate) return readLayout(schema, variant, new AbortController().signal, cardVariant)
        return { version: 0, layout: describeLayout(schema) }
      }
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
  const primary = !version ? schema.pipelines?.[0] : undefined
  const selector = primary?.selector
  const canChoose = selector && schema.fields[selector]?.create && fieldVisible(schema.fields[selector], 'create') &&
    row.ruleStates?.[selector]?.visible !== false
  const chosenPipeline = schema.pipelines?.find(item => selector && item.key === row.values[selector]) ?? primary
  function visible(name: string) {
    if (selector && (name === selector || name === primary?.field)) return false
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
  function open(target: Location) {
    select(target)
    inspect(target)
  }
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
  function renderField(name: string, cell?: { tab: number; group: number; row: number; resizable: boolean },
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
    const linear = slot === 'main' && !isAuditField(name) && (options?.style ?? group?.style) === 'linear'
    const style = group && linear ?
      { '--spacing-field-label': (options?.labelWidth ?? group.labelWidth) + 'px' } as CSSProperties : undefined
    const placement = cell && { tab: cell.tab, group: cell.group, row: cell.row, field: name }
    return <div key={name} data-placement={name} data-placement-id={placement && placementId(placement)} className="relative min-w-0" style={style}>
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
      {editing && copy && placement && group && placement.tab === index && eligible(schema, group, name) &&
        <LayoutLayer dark={dark} caption={label(name, field)} accepts={source => canSwap(layout, source, placement, schema)}
          selected={selected?.tab === index && selected.group === placement.group && selected.field === name}
          location={placement} inspect={open} units={options?.units ?? 1}
          resize={cell?.resizable ? units => {
            const next = structuredClone(layout)
            setPlacement(next[index].groups[placement.group], name, { ...options, units })
            change({ ...copy, layout: next })
          } : undefined} />}
    </div>
  }
  function rowOptions(g: number, r: number, names: string[]) {
    return editing && <MoreButton className="absolute start-5 top-0 z-10 h-control-md w-5 rounded-md bg-surface! opacity-60 hover:opacity-100"
      aria-label={t('row') + ' ' + (r + 1) + ' ' + names.map(key => label(key, schema.fields[key])).join(', ')}
      onClick={() => open({ tab: index, group: g, row: r })} />
  }
  const fields: ReactNode[] = []
  const details: ReactNode[] = []
  let editor: ReactNode
  const tags = tagField && row.ruleStates?.[tagField]?.visible !== false &&
    renderField(tagField, undefined, 'tags')
  function specialRow(key: string, r: number, slot: 'editor' | 'audit') {
    return <div key={key} className="relative min-w-0">
      {renderField(key, { tab: 0, group: 0, row: r, resizable: false }, slot)}
      {index === 0 && rowOptions(0, r, [key])}
    </div>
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
    const tracks = names.map(name => 'minmax(0,' + (group.settings?.[name]?.units ?? 1) + 'fr)').join(' ')
    return <div key={r} className="@container/widget relative w-full min-w-0">
      <div className="grid min-w-0 grid-cols-1 items-start @lg/widget:grid-cols-(--field-columns)"
        style={{ '--field-columns': tracks } as CSSProperties}>
        {names.map(name => renderField(name, { tab: page, group: g, row: r, resizable: names.length > 1 }, primary ? 'main' : undefined, heading))}
      </div>
      {index === page && rowOptions(g, r, names)}
    </div>
  }
  function visibleWidget(group: Layout[number]['groups'][number]) {
    if (editing) return true
    if (activityWidget(group.widget)) return false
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
      <FieldSet layout="tile" usage="card">
        <FieldLayoutGroup labelWidth={group.labelWidth}>
          {group.rows.map((keys, r) => {
            const fields = keys.filter(visibleBodyField)
            return fields.length ? fieldRow(index, g, r, fields, relation ? section ?? heading : undefined) : null
          })}
        </FieldLayoutGroup>
      </FieldSet> : group.widget === 'resources' ? <div inert={editing} className="grid min-w-0 gap-2 p-1">
        <FieldLayoutGroup labelWidth={group.labelWidth}>
          {taskRequests.map((name, r) => visible(name) && !tab.groups.some(item => item.rows.some(row => row.includes(name))) &&
            renderField(name, { tab: index, group: g, row: r, resizable: false }))}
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
      span + (editing && selected?.tab === index && selected.group === g ? ' ring-accent ring-1' : '')}>
      {editing && <MoreButton aria-label={t('widget') + ' ' + (g + 1)}
        className="absolute end-1 top-0 z-10 h-control-md w-6 rounded-md bg-surface!" onClick={() => open({ tab: index, group: g })} />}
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
    <DragDropProvider sensors={sensors} onCollision={pointerCollisions} onDragEnd={({ canceled, operation: { source, target, activatorEvent } }) => {
      if (!copy || canceled || !target || !source || source.id === target.id) return
      const next = swapFields(copy.layout, source.data.location, target.data.location, schema)
      if (!next) return
      if (activatorEvent instanceof KeyboardEvent) moved.current = placementId({ ...target.data.location, field: source.data.location.field })
      change({ ...copy, layout: next })
    }}>
      {title && <CardTitleFrame layout={metrics} heading={heading}>
        {renderField(title)}
      </CardTitleFrame>}
      <CardBody layout={metrics} dark={dark} label={t('tabs')} stages={canChoose && chosenPipeline && schema.pipelines
        ? <div className="p-3" inert={editing || props.disabled}>
          <Choice label={pipeline('title')} dark={dark} value={chosenPipeline.key} items={schema.pipelines.map(item => item.key)}
            display={key => schema.pipelines?.find(item => item.key === key)?.label ?? key}
            change={key => props.onChange?.({ [selector]: key })} />
        </div> : props.stages} tags={tags} editor={editor}
        active={activeId} select={switchTab} commentsLabel={card('comments')}
        commentsDisclosure={disclosure('comments', true, !!props.focusComments)}
        comments={showThread && <>
          {editing && dock >= 0 && <MoreButton className="absolute end-1 top-0 z-10 h-control-md w-6 rounded-md bg-surface!"
            aria-label={t('widget') + ' · ' + card('comments')} onClick={() => open({ tab: dock, group: 0 })} />}
          <div className="flex min-h-0 flex-col" inert={editing}>
            <Activity {...props} id={row.id} widget="comments"
              onDiscussionDenied={denied => denyDiscussion(denied ? row.id : undefined)} />
          </div>
        </>}
        commands={admin && current.data.layout && <div className="absolute end-0 top-0 z-10 rounded-md bg-surface">
          {editing ? <MoreButton className="h-control-md w-7" aria-label={t('layoutOptions')} onClick={() => open({ tab: index, group: 0 })} /> :
            <ButtonControl label={t('layout')} appearance={action} iconOnly leading={<IconLayoutDashboard />}
              disabled={props.disabled || current.isFetching}
              className={version && props.disabled ? 'data-disabled:opacity-100!' : undefined}
              onClick={() => { publish.reset(); setPreview(state); change({ layout, version: current.data.version }); configure(true) }} />}
        </div>}
        tabs={[...pages.map(({ id, name }) => ({
          id, name,
          content: id === activeId && <>
            {sections(tab).map((section, s) => {
              const groups = sectionGroups(tab, s).filter(g => visibleWidget(tab.groups[g]))
              if (!groups.length) return null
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
              </div>
              return <div key={s} data-layout-section={s} className="relative min-w-0">
                {editing && <MoreButton className="absolute end-8 top-0 z-10 h-control-md w-6 rounded-md bg-surface!"
                  aria-label={t('section') + ' ' + (s + 1)} onClick={() => open({ tab: index, group: groups[0] })} />}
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
        {fields.length > 0 && <FieldSet layout="linear" usage="card">
          <FieldLayoutGroup labelWidth={first.labelWidth}>{fields}</FieldLayoutGroup>
        </FieldSet>}
      </CardBody>
    </DragDropProvider>
    {creation.dialog}
    {admin && editing && copy && location && <LayoutDialog {...props} variant={variant} version={copy.version} layout={layout} location={location}
      templates={selectedTemplate ? templates : undefined}
      onApply={(layout, tab) => { setPreview({}); change({ ...copy, layout }); switchTab(String(tab)); inspect(undefined) }}
      onClose={() => inspect(undefined)} onDiscard={() => {
        end()
        if (publish.isError) void current.refetch()
      }} onPublish={layout => publish.mutate(layout)}
      busy={publish.isPending} error={publish.isError ? problem(publish.error) : undefined} />}
  </div>
}
