import { DragDropProvider, PointerSensor } from '@dnd-kit/react'
import { useQuery } from '@tanstack/react-query'
import { IconGripVertical, IconLayoutDashboard } from '@tabler/icons-react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { displayAttributes } from './display-path'
import { type RecordRequestError, type DraftNode, type RecordProjection } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CardSection, type SectionDisclosure, type SectionEdit } from '../ui/card/CardSection'
import { activityTabs, CardBody } from '../ui/card/CardBody'
import { frameLabels } from '../ui/card/card-frame-labels'
import { CardFieldSlot, CardTitleFrame } from '../ui/card/CardFrame'
import { initialCardLayout as metrics } from '../ui/card/card-layout'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Alert } from '../ui/feedback/Feedback'
import { feedbackLabels, fieldFeedback } from '../ui/feedback/messages'
import { FieldLayoutGroup, FieldSet } from '../ui/field-presentation'
import { canEditInput, RecordInput, type RecordInputProps } from './RecordInput'
import { quiet, type Screen, useLabels } from './runtime'
import { useInputLabels } from './input-labels'
import { useFieldDisplay } from './field-display'
import { useRelatedFields } from './useRelationColumns'
import {
  cardFieldSchema, describeLayout, descriptionKey, disabledPriorityKey, fieldVisible, primaryChecklistKey, label, layoutFields, priorityKey, taskRequests, type Layout,
} from './schema'
import {
  CardSectionsContext, canDropInRow, canSwap, dropInRow, eligible, layoutPath, layoutQuery, layoutTabs, layoutTitle, reorderLayoutTabs, placementId,
  blank, rowWidths, sectionGroups, sections, setPlacement, startTab,
  swapFields, type FieldLocation, type Location, type WorkingCopy,
  hasMainBlock, normalizeLinearBlocks, withMainBlock,
} from './card-layout-model'
import { SlotKeyboard } from '../ui/records/SortableRecords'
import { useMemberCreation, type DraftContext, type MemberPatch } from './useMemberCreation'
import { Choice } from './BuilderFields'
import { usePipelineLabels } from './pipeline-labels'
import { DraftPipelineStrip } from './PipelineStrip'
import { appendField, canAppend, cleanRows, isTileRow, prepareLayout, relationBlock, tiles } from './layout-rows'
import { layoutCollisions, LayoutPosition, moveLayoutPosition, positionTarget, widgetKey } from './LayoutPosition'
import { AnalyticsTableMenu, SectionDialog, LayoutFieldActions, LayoutTools, type LayoutToolsProps } from './LayoutTools'
import { appendSection, availableRelations, sectionKind } from './layout-relations'
import { layoutTabMenu, type AddSectionKind } from './LayoutTabMenu'
import { useLayoutCommands } from './layout-commands'
import { useLayoutSession } from './layout-session'
import { LayoutGrid, LayoutLayer, LayoutSpace, type TileDimensions } from './LayoutLayer'
import { LayoutFieldContent, LayoutFieldDrag, useFieldHover } from './LayoutFieldDrag'
import { Activity, useActivityCounts } from './Activity'
import { CardActionWidget } from './CardActionWidget'
import { taskFieldSchema } from './task-fields'
import { useBookingAccess } from './useBookingAccess'
import { bookingBoard, useBoardResources } from './useBoardResources'
import { useTaskContexts } from './task-context-model'
import { useCardDisplay } from './useCardRelations'
import { UserAccess, UserMembership } from './UserAccess'

type Props = Screen & Pick<RecordInputProps, 'onOpen' | 'onInvalid' | 'onChange' | 'revision' | 'relatedDrafts' | 'onDraftPreview' | 'taskPlacement'> & {
  member?: { source: NonNullable<RecordInputProps['candidateSource']>; pending: boolean; inverse?: string; owner: RecordProjection }
  draftContext?: DraftContext
  relatedInputs?: readonly DraftNode[]
  onPatchMember?: (patch: MemberPatch) => Promise<void>
  row: RecordProjection; admin: boolean; version?: number; writable: boolean; canRelate?: boolean
  issues: RecordRequestError['issues']; editing: boolean; configure: (active: boolean) => void
  onLayoutChange?: (dirty: boolean) => void
  onRelatedFieldsChange?: (selection: string) => void
  timingFields?: ReadonlySet<string>
  taskOwner?: string
  tasksEnabled?: boolean
  historyEnabled?: boolean
  disabled?: boolean; publishing?: (busy: boolean) => void; focusComments?: string; stages?: ReactNode; assignment?: ReactNode
}

const CardAnalyticsWidget = lazy(() => import('./CardAnalyticsWidget'))
const TaskResources = lazy(() => import('./TaskResources'))
const sensors = [PointerSensor, SlotKeyboard]
function activityWidget(widget: string) {
  return widget === 'comments' || activityTabs.some(id => id === widget)
}
// The common layout can load alongside the record. A task may select a
// template by context, so it needs the first authorized record version.
export function useCardLayoutSource({ schema, csrfToken, id, draft, version, editing }: {
  schema: Screen['schema']; csrfToken: string; id: string; draft: boolean; version?: number; editing: boolean
}) {
  const variant = draft ? 'create' : 'compact'
  const task = schema.object === 'Task' && !draft
  const contexts = useTaskContexts(csrfToken, id, task ? version : undefined, editing)
  const contextPages = useCardDisplay(task ? [id, schema.revision] : undefined,
    contexts.isSuccess ? contexts.data.pages : undefined, contexts.isPending)
  const template = task ? contextPages?.[0].templates?.compact : undefined
  const { queryKey, queryFn } = layoutQuery(schema, variant, template)
  const current = useQuery({
    ...quiet, queryKey, queryFn, enabled: !task || !contexts.isPending,
    refetchOnWindowFocus: !editing, refetchOnReconnect: !editing, refetchOnMount: !editing,
  })
  return { current, contexts, contextPages, queryKey, variant, pending: current.isPending || task && contexts.isPending } as const
}

export function CardLayout(props: Props) {
  const source = useCardLayoutSource({ schema: props.schema, csrfToken: props.csrfToken, id: props.row.id,
    draft: !props.version, version: props.version, editing: props.editing })
  return <CardLayoutContent {...props} source={source} />
}

export function CardLayoutContent({ source, fieldRef: bind, ...props }: Props & {
  source: ReturnType<typeof useCardLayoutSource>
  fieldRef?: (name: string, attributes: string[]) => (node: HTMLElement | null) => void
}) {
  const session = useLayoutSession(props)
  const counts = useActivityCounts(props)
  const { dark, schema: local, csrfToken, admin, editing: mode, configure, row, version, writable, issues, onRelatedFieldsChange } = props
  const { t, action, i18n, problem } = useLabels(dark)
  const { t: input } = useInputLabels()
  const { t: pipeline } = usePipelineLabels(dark)
  const display = useFieldDisplay()
  const creation = useMemberCreation(props)
  const [lastTab, rememberTab] = useWorkspaceState('card.tab.' + local.object,
    z.object({ record: z.string(), tab: z.string() }).optional(), undefined)
  const [previewTab, previewPage] = useState<string>()
  const active = mode ? previewTab : lastTab?.record === row.id ? lastTab.tab : undefined
  function switchTab(tab?: string) {
    if (mode) previewPage(tab)
    else rememberTab(tab === undefined ? undefined : { record: row.id, tab })
  }
  const preferences = useContext(CardSectionsContext)
  const [preview, setPreview] = useState<Record<string, boolean>>({})
  const [dismissed, dismiss] = useState<Set<string>>()
  const [revealedFields, revealFields] = useState('')
  const [discussionDenied, denyDiscussion] = useState<string>()
  const [dialog, openDialog] = useState<'relation' | 'analytics'>()
  const [dragging, setDragging] = useState<FieldLocation>()
  const { publish, valid } = session
  const canvas = useRef<HTMLDivElement>(null)
  const hover = useFieldHover(canvas, !!dragging)
  const moved = useRef<string | undefined>(undefined)
  const { variant, contexts, contextPages, queryKey, current } = source
  const selectedTemplate = current.data?.template
  const path = layoutPath(local, variant, selectedTemplate)
  const [widgetColumns, setWidgetColumns] = useWorkspaceState('card.columns.' + path,
    z.object({ version: z.number(), fields: z.record(z.string(), z.string().array().min(1)) }).optional(), undefined)
  // Prepare the same geometry for both modes. Opening the editor should
  // only add controls, even for imported rows and narrow card panels.
  const sourceLayout = useMemo(() => {
    const source = current.data?.layout ?? describeLayout(local)
    const main = hasMainBlock(source)
    return normalizeLinearBlocks(prepareLayout(source, main, local), main, local)
  }, [current.data?.layout, local])
  const draft = session.draft(path)
  const copy = useMemo(() => {
    if (!mode || !admin || !current.data?.layout) return
    if (draft) return draft.revision === local.revision ? draft : undefined
    const main = hasMainBlock(sourceLayout)
    const layout = structuredClone(sourceLayout)
    // Keep the primary group pinned when a tab gets a name or a sibling.
    if (main) layout[0].sections ??= sections(layout[0])
    return { layout, version: current.data.version }
  }, [admin, mode, current.data, draft, local.revision, sourceLayout])
  const layout = copy?.layout ?? sourceLayout
  const placements = useMemo(() => layoutFields(layout), [layout])
  const paths = useMemo(() => placements.filter(key => key.includes('.')).sort(), [placements])
  // Narrow the display only. All placements, including those from other
  // scopes, are retained and validated against the original schema on save.
  const listId = row.ruleStates?.list?.visible !== false && typeof row.values.listId === 'string' ? row.values.listId : undefined
  const boardId = row.ruleStates?.board?.visible !== false && typeof row.values.boardId === 'string' ? row.values.boardId : undefined
  // An imported workspace can differ from the linked record. A missing
  // scope on an existing row may also mean that its list is unreadable.
  const location = contextPages?.[0].scope
  const crmObject = props.taskOwner ?? (!listId && location?.startsWith('crm:') ? location.slice(4) : undefined)
  const inbox = !listId && !crmObject && (!version || location === 'inbox')
  const displaySchema = useMemo(() => {
    const fields = taskFieldSchema(local, { listId, boardId, crmObject, inbox })
    return variant === 'compact' ? cardFieldSchema(fields, i18n.locale) : fields
  }, [local, listId, boardId, crmObject, inbox, variant, i18n.locale])
  const displayedPaths = useMemo(() => paths.filter(path => displaySchema.fields[path.split('.', 1)[0]]), [displaySchema, paths])
  const related = useRelatedFields(displaySchema, displayedPaths)
  const { schema } = related
  // Share one display projection across tabs. A missing target must not
  // invalidate an otherwise usable card or become a write dependency.
  const selectedPaths = displayedPaths.filter(key => Object.hasOwn(schema.fields, key) &&
    !schema.fields[key].componentOnly && fieldVisible(schema.fields[key], variant))
  const selection = selectedPaths.join(',')
  useLayoutEffect(() => onRelatedFieldsChange?.(selection), [onRelatedFieldsChange, selection])
  const editing = !!copy
  const canBook = useBookingAccess()
  const booking = useBoardResources(local.object === 'Task' && version && canBook && !editing ? bookingBoard(row) : undefined, csrfToken)
  const showResources = editing || canBook && booking.ids.size > 0
  useLayoutEffect(() => {
    if (!editing) setDragging(undefined)
  }, [editing, path])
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
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  // The selector is create-only. Imported layouts can predate this
  // field and the chosen graph, not a free stage choice, supplies its start.
  const primary = schema.pipelines?.[0]
  const selector = !version ? primary?.selector : undefined
  const canChoose = selector && schema.fields[selector]?.create && fieldVisible(schema.fields[selector], 'create') &&
    row.ruleStates?.[selector]?.visible !== false
  const chosenPipeline = schema.pipelines?.find(item => selector && item.key === row.values[selector]) ?? primary
  function visible(name: string) {
    if (props.taskOwner && (name === 'list' || name === 'parentTask')) return false
    if (name === selector || name === primary?.field || local.object === 'Task' && !showResources && taskRequests.includes(name)) return false
    const field = schema.fields[name]
    return field && !field.componentOnly && !field.schedule && row.ruleStates?.[name.split('.', 1)[0]]?.visible !== false && fieldVisible(field, variant)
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
  const layoutCommands = mode || admin && !current.isError && current.data?.layout ? {
    editing: mode, disabled: !!props.disabled || !mode && current.isFetching || publish.isPending,
    canSave: admin && valid && !current.isFetching && !!current.data?.layout,
    start() {
      if (!admin || !current.data?.layout) return
      if (!session.shared) publish.reset()
      previewPage(activeId)
      setPreview(state)
      configure(true)
    },
    cancel: session.cancel,
    save() { return valid && admin ? publish.mutateAsync().then(() => true, () => false) : Promise.resolve(false) },
  } : undefined
  const activeCommands = useLayoutCommands(layoutCommands)
  if (current.isError && !copy) return <><Alert tone="error" dark={dark} title={problem(current.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void current.refetch()} /></>
  if (!current.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const card = frameLabels[i18n.locale === 'ru' ? 'ru' : 'en']
  const showThread = !!version && (discussionDenied !== row.id || !!props.focusComments)
  const task = schema.object === 'Task'
  const showTasks = !!version && !!props.tasksEnabled
  const pages = layoutTabs(layout, activityTabs, {
    tasks: showTasks && !task,
    files: !!version && !counts.filesDenied,
    history: !!version && props.historyEnabled !== false,
  }, t).filter(page => {
    if (!task || showResources || page.service) return true
    const tab = layout[page.index]
    if (tab.titleKey !== 'resources' && !tab.groups.some(group => group.widget === 'resources')) return true
    return tab.groups.some(group => group.widget === 'fields'
      ? group.rows.some(keys => keys.some(key => !taskRequests.includes(key)))
      : group.widget !== 'resources')
  })
  const invalid = new Set(revealedFields && !editing ? revealedFields.split(',').filter(visible) : [])
  const hasError = (group: Layout[number]['groups'][number]) => group.rows.some(keys => keys.some(key => invalid.has(key)))
  const errorTab = invalid.size ? layout.findIndex(page => page.groups.some(hasError)) : -1
  const firstTab = startTab(layout, pages)
  const initial = errorTab >= 0 ? errorTab : firstTab
  const selected = pages.find(page => page.id === active) ?? pages.find(page => page.index === initial) ?? pages[0]
  const activeId = selected?.id ?? ''
  const primaryPage = pages.find(page => !page.service)?.index ?? 0
  const index = selected && !selected.service ? selected.index : primaryPage
  const tab = layout[index]
  const inherited = current.data.inheritedVersion
  const scope = schema.object + '.' + (selectedTemplate ?? (inherited === undefined ? variant : 'create.compact'))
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
  const main = hasMainBlock(layout)
  // Extra columns hold whole blocks. The fields within a block keep their grid.
  const capacity = 4
  function change(updated: WorkingCopy, createMain = false) {
    const next = updated.layout
    if (sourceLayout[0].formatVersion) next[0].formatVersion = sourceLayout[0].formatVersion
    // In the legacy format the first unnamed expanded section marks the
    // pinned block. Materializing sections or reordering tabs must never
    // turn an existing tile row into that block and discard its widths.
    if (!main && !createMain && hasMainBlock(next)) {
      const first = next[0]
      const parts = first.sections ??= sections(first)
      parts[0].title = t('section') + ' 1'
    }
    if (!main && createMain) {
      // withMainBlock inserts a section and group before the existing ones.
      // Keep the open source section visible even if it starts collapsed.
      setPreview(state => Object.fromEntries(Object.entries(state).map(([key, open]) => [
        key.replace(/^0\.(section|widget)\.(\d+)$/, (_, kind, index) => '0.' + kind + '.' + (Number(index) + 1)), open,
      ])))
    }
    normalizeLinearBlocks(next, hasMainBlock(next), schema)
    session.change(path, { ...updated, queryKey, template: selectedTemplate, revision: schema.revision }, copy?.layout)
  }
  function apply(next: Layout, page: number, createMain = false) {
    if (!copy || publish.isPending) return
    change({ ...copy, layout: next }, createMain)
    if (page !== index) previewPage(String(page))
  }
  const tabOptions = { layout, tabs: pages, selected, apply, pinned: main, initial: selected?.index === firstTab }
  const tabMenu = editing && copy ? layoutTabMenu(tabOptions, addSection, t, {
    add: addSpecial, relations: availableRelations(schema, tab).length > 0,
  }) : layoutCommands && activeCommands && !mode ? { commands: [{
    id: 'layout', label: t('layoutSettings'), icon: <IconLayoutDashboard />,
    disabled: activeCommands.disabled, onClick: activeCommands.start,
  }] } : undefined
  function reorderTabs(ids: string[]) {
    if (!copy || publish.isPending) return
    const next = reorderLayoutTabs(layout, pages, ids)
    if (!next) return
    change({ ...copy, layout: next })
    previewPage(activeId)
  }
  function reorderSections(from: number, to: number) {
    const next = moveLayoutPosition(layout, { kind: 'section', tab: index, index: from },
      { kind: 'section', tab: index, index: to }, main)
    if (!next) return
    // Preview disclosure keys are positional. Follow the section's groups
    // across a move, without writing the reader's saved preferences.
    setPreview(current => {
      const updated = { ...current }
      for (const { s, groups } of bodySections) {
        const previous = index + '.section.' + s
        const destination = index + '.section.' + (next[index].groups[groups[0]].section ?? 0)
        if (previous in current) updated[destination] = current[previous]
        else delete updated[destination]
      }
      return updated
    })
    apply(next, index)
  }
  function tools(kind: LayoutToolsProps['kind'], location: Location, caption: string) {
    if (!editing) return
    const source = kind === 'main' && !main ? withMainBlock(layout) : layout
    const s = layout[location.tab].groups[location.group].section ?? 0
    return <LayoutTools creation={session.creation} dark={dark} csrfToken={csrfToken} schema={schema}
      key={kind + ':' + location.tab} caption={caption} kind={kind}
      location={location} layout={source} main={main || kind === 'main'} capacity={capacity}
      order={kind === 'section' ? { position: sortable.findIndex(item => item.s === s), length: sortable.length,
        move: position => reorderSections(s, sortable[position].s) } : undefined}
      onApply={(next, page) => apply(next, kind === 'main' ? index : page, kind === 'main')} />
  }
  function editHeading(kind: 'section' | 'widget', g: number, title: string, hidden = false) {
    const s = tab.groups[g].section ?? 0
    const move: SectionEdit['move'] = kind === 'section' && sortable.length > 1 ? {
      label: t('moveCardSection'),
      wrap: caption => <LayoutPosition kind="section" location={{ tab: index, group: g }}
        main={main} layout={layout} order={sortable.findIndex(item => item.s === s)}>{caption}</LayoutPosition>,
    } : undefined
    return {
      label: t(kind === 'section' ? 'sectionName' : 'widgetName'),
      move,
      menu: <>
        {/* Titleless sections still occupy a drop slot and move via their order menu. */}
        {hidden && move?.wrap(<span hidden />)}
        {tools(kind, { tab: index, group: g }, t(kind === 'section' ? 'sectionMenu' : 'widgetMenu') + ' · ' + title)}
      </>,
      rename(name: string) {
        const next = structuredClone(layout)
        const page = next[index]
        const item = kind === 'section' ? (page.sections ??= sections(page))[s] : page.groups[g]
        item.title = name
        delete item.titleKey
        if ('analytics' in item && item.analytics) item.analytics.title = name
        if (kind === 'section' && sectionKind(page, s) === 'analytics') page.groups[g].analytics!.title = name
        apply(next, index)
      },
    }
  }
  function finishSection(next: Layout) {
    openDialog(undefined)
    apply(next, index)
    const number = sections(next[index]).length - 1
    requestAnimationFrame(() => canvas.current?.querySelector<HTMLElement>('[data-layout-section="' + number + '"]')
      ?.scrollIntoView({ block: 'nearest' }))
  }
  function addSection() {
    const next = structuredClone(layout)
    const page = next[index]
    const parts = page.sections ??= sections(page)
    const number = parts.push({ title: t('section') + ' ' + (parts.length + 1), columns: 1 }) - 1
    page.groups.push(tiles(number))
    finishSection(next)
  }
  function addSpecial(kind: AddSectionKind) {
    if (kind === 'linear') {
      finishSection(appendSection(layout, index, t('linearBlock'), { ...blank(0), linearBlock: true, hideTitle: true }))
    } else openDialog(kind)
  }
  const tagField = schema.tagField && schema.fields[schema.tagField]?.type === 'multi_enum' ? schema.tagField : undefined
  const description = descriptionKey(schema)
  const checklist = primaryChecklistKey(schema)
  const items = checklist && row.values[checklist]
  const showChecklist = !!checklist && visible(checklist) && (
    !!version && Array.isArray(items) && items.length > 0 ||
    (!version || writable) && canEditInput(schema.fields[checklist], version ? 'saved' : 'create', row.ruleStates?.[checklist]?.editable)
  )
  const showDescription = !!description && visible(description) && (!!version || schema.fields[description].create)
  const tagAdd = tagField && layout.some(page => page.groups.some(group => group.settings?.[tagField]?.allowAdd === false))
    ? false : undefined
  const priority = disabledPriorityKey(schema) ?? priorityKey(schema)
  const userCard = !!version && schema.object === 'User' && !editing
  const editMembership = (name: string) => userCard && admin && row.values.userType !== 'system' &&
    (name === 'roles' || name === 'groups') && visible(name) && fieldVisible(schema.fields[name], 'inlineEditable') &&
    row.ruleStates?.[name]?.editable !== false
  function outsideBody(name: string) {
    return name === tagField || name === priority || name === description || name === checklist || editMembership(name)
  }
  function visibleBodyField(name: string) {
    return !outsideBody(name) && visible(name)
  }
  const bodySections = sections(tab).flatMap((section, s) => {
    const groups = sectionGroups(tab, s).filter(g => visibleWidget(tab.groups[g]))
    return groups.length ? [{ section, s, groups }] : []
  })
  // A standalone relation owns its whole disclosure, even while collapsed.
  const relationSections = new Map(bodySections.filter(({ groups }) => groups.length === 1)
    .map(({ groups: [g] }) => [g, singleRelation(tab.groups[g])]))
  const sortable = bodySections.filter(({ s }) => !(main && index === 0 && s === 0))
  const heading = (title && display(schema.fields[title], row.values, title)) || (version ? schema.object : t('new'))
  const copyLabels = { copy: input('copyField'), copied: input('fieldCopied'), failed: input('fieldCopyFailed') }
  // Candidate queries select logical fields, but a compound field returns
  // separate attributes. Project only the ones placed on this card.
  function candidatePreview(name: string) {
    if (!Object.hasOwn(related.titles, name)) return
    const title = related.titles[name]
    const paths = selectedPaths.filter(path => path.startsWith(name + '.'))
    if (!paths.length) return
    const fields = [...new Set([title, ...paths.map(path => path.slice(name.length + 1))])]
    if (fields.length > 1000) return
    const attributes = paths.flatMap(path => {
      const field = schema.fields[path]
      return field.multiple ? [path] : field.attributes.map(attr => attr.key)
    })
    return { title, fields, attributes: attributes.map(key => key.slice(name.length + 1)) }
  }
  function fieldRef(name: string) {
    return bind?.(name, displayAttributes(name, schema.fields[name]))
  }
  function renderField(name: string, cell?: { tab: number; group: number; row: number; dimensions?: TileDimensions },
    slot?: 'main' | 'tags' | 'editor' | 'checklist', heading?: RecordInputProps['relationSection']) {
    const group = cell && layout[cell.tab].groups[cell.group]
    const definition = schema.fields[name]
    const options = group?.settings?.[name]
    const caption = options?.title || (options?.titleKey && i18n._('tasks.' + options.titleKey)) || (options?.relationView === 'table' && group && !group.hideTitle && !group.collapsed && layoutTitle(group, t))
    const field = caption ? { ...definition, settings: { ...definition.settings, label: caption } } : definition
    const feedback = fieldFeedback(issues, {
      object: row.object, id: row.id, field: name, attributes: field.attributes.map(attr => attr.key),
      fieldLabel: key => Object.hasOwn(schema.fields, key) && visible(key) ? label(key, schema.fields[key]) : undefined,
    }, labels)
    const linear = slot === 'main' || !!group?.linearBlock
    const dimensions = cell?.dimensions
    const style = {
      ...(group && linear ? { '--spacing-field-label': (options?.labelWidth ?? group.labelWidth) + 'px' } : {}),
      ...(dimensions ? { '--tile-units': dimensions.current[dimensions.index] } : {}),
    } as CSSProperties
    const dedicatedTable = cell && group && options?.relationView === 'table' &&
      sectionKind(layout[cell.tab], group.section ?? 0) === 'table'
    const placement = cell && slot !== 'editor' && group && !dedicatedTable ? { tab: cell.tab, group: cell.group, row: cell.row, field: name } : undefined
    const configurable = editing && placement && group && eligible(schema, group, name)
    return <div key={name} ref={cell?.tab === index && relationSections.get(cell.group) === name ? undefined : fieldRef(name)}
      data-placement={name} data-placement-id={placement && placementId(placement)}
      className={'relative min-w-0 ' + (dimensions ? '@min-[480px]/widget:col-[span_var(--tile-units)] ' : '') +
        (dedicatedTable ? 'w-full ' : '') +
        (configurable && !relationBlock(group) && !dragging
          ? 'group/placement cursor-grab hover:rounded-md hover:outline hover:-outline-offset-1 hover:outline-accent/70 [&_label]:cursor-text [&_dt>span]:cursor-text'
          : '')} style={style}>
      <LayoutFieldContent id={placement && placementId(placement)} linear={linear}>
        {asLine => <CardFieldSlot layout={!cell && !slot ? 'title' : asLine ? 'linear' : 'tile'}>
          <FieldSet copy={copyLabels}>
            <RecordInput {...props} name={name} cardSchema={schema} cardTitle={!cell && !slot} cardTags={slot === 'tags'}
              taskContext={task && version ? { version, query: contexts, pages: contextPages } : undefined}
              cardDescription={slot === 'editor' && name === description}
              hideLabel={slot === 'tags' || slot === 'editor' || slot === 'checklist' || !!dedicatedTable && !heading?.title || heading?.title === label(name, field)}
              relationSection={options?.relationView === 'table' ? heading : undefined}
              mode={version ? 'saved' : props.member ? 'createMember' : 'create'}
              candidateSource={field.relation && props.member?.pending ? undefined : props.member?.source}
              pinnedMember={props.member?.inverse === name ? props.member.owner : undefined}
              relatedDrafts={props.member?.inverse === name ? [...(props.relatedDrafts ?? []), props.member.owner] : props.relatedDrafts}
              tables={options?.tables} allowAdd={slot === 'tags' ? tagAdd : options?.allowAdd}
              relationScope={mode ? undefined : scope}
              candidatePreview={field.relation === 'one' ? candidatePreview(name) : undefined}
              onTableChange={editing && copy && cell && options?.relationView === 'table' ? (target, settings) => {
                const next = structuredClone(layout)
                setPlacement(next[cell.tab].groups[cell.group], name, {
                  ...options, tables: { ...options.tables, [target]: settings },
                })
                apply(next, index)
              } : undefined}
              createMember={field.relation && options?.allowAdd !== false ? (target, choices) => creation.command(name, target, choices) : undefined}
              onEditMember={props.onPatchMember ? (target, id) => creation.command(name, target, [target], id)?.open() : undefined}
              relationView={asLine && (field.relation === 'many' || field.relation === 'parents') ? 'tags' :
                options?.relationView ?? (group?.widget === 'relations' ? 'rows' : undefined)}
              field={!version || writable ? field : { ...field, update: false }} {...feedback} />
          </FieldSet>
        </CardFieldSlot>}
      </LayoutFieldContent>
      {configurable && <>
        <LayoutFieldActions creation={session.creation} dark={dark} csrfToken={csrfToken} schema={schema} location={placement} main={main}
          layout={layout} caption={label(name, field)} apply={next => apply(next, index)} />
        {!relationBlock(group) && <LayoutLayer dark={dark} caption={label(name, field)} linearGrip={linear}
          accepts={source => linear ? canAppend(layout, source, placement, schema) : canSwap(layout, source, placement, schema)}
          location={placement} dimensions={dimensions}
          resize={widths => {
            if (!dimensions) return
            const next = structuredClone(layout)
            const item = next[placement.tab].groups[placement.group]
            dimensions.names.forEach((key, i) => setPlacement(item, key, {
              ...item.settings?.[key], units: widths[i],
            }))
            apply(next, index)
          }} />}
      </>}
    </div>
  }
  const fields: ReactNode[] = []
  const afterEditor: ReactNode[] = []
  const editor = showDescription && renderField(description, undefined, 'editor')
  let legacyEditor: ReactNode
  const tags = tagField && row.ruleStates?.[tagField]?.visible !== false &&
    renderField(tagField, undefined, 'tags')
  if (main) {
    let rows = fields
    for (const [r, keys] of first.rows.entries()) {
      if (showDescription && keys.includes(description)) rows = afterEditor
      const rowFields: string[] = []
      for (const key of keys) {
        if (!visibleBodyField(key) || !current.data.version && props.timingFields?.has(key)) continue
        const field = schema.fields[key]
        if (!description && key === 'description' && ['rich_text', 'long_text'].includes(field.component ?? field.type)) {
          legacyEditor = renderField(key, { tab: 0, group: 0, row: r }, 'editor')
        } else rowFields.push(key)
      }
      if (rowFields.length) rows.push(fieldRow(0, 0, r, rowFields))
    }
  }
  if (userCard) {
    for (const name of ['roles', 'groups'] as const) {
      if (editMembership(name)) fields.push(<div key={name} ref={fieldRef(name)}>
        <UserMembership {...props} name={name} caption={label(name, schema.fields[name])} />
      </div>)
    }
    fields.push(<UserAccess key={row.id} {...props} />)
  }
  function widgetOrder(page: number, g: number) {
    const tab = layout[page]
    return sectionGroups(tab, tab.groups[g].section ?? 0)
      .filter(i => !(main && page === 0 && i === 0) && visibleWidget(tab.groups[i]))
  }
  function fieldRow(page: number, g: number, r: number, names: string[], heading?: RecordInputProps['relationSection']) {
    const group = layout[page].groups[g]
    const primary = main && group === first
    const location = { tab: page, group: g, row: r }
    if (primary || group.linearBlock) return <div key={names[0]} data-layout-row={r}
      className="group/row relative w-full min-w-0">
      {renderField(names[0], location, primary ? 'main' : undefined, heading)}
    </div>
    const widths = rowWidths(group, names, capacity)
    const free = Math.max(0, capacity - widths.reduce((a, b) => a + b, 0))
    const flat = isTileRow(group)
    const peers = editing && flat ? widgetOrder(page, g) : []
    const order = flat ? peers.indexOf(g) : r
    return <div key={names[0]} data-layout-row={r} className="group/row @container/widget relative w-full min-w-0">
      {editing && (flat ? peers.length : group.rows.length) > 1 &&
        <LayoutPosition kind={flat ? 'widget' : 'row'} main={main} layout={layout} location={location} order={order}>
        <button type="button" aria-label={t('move') + ' ' + t('row') + ' ' + (order + 1)}
          className="absolute start-0 top-1/2 z-10 flex w-3 -translate-y-1/2 text-muted opacity-0
            group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100">
          <IconGripVertical aria-hidden className="h-5 w-3" />
        </button>
      </LayoutPosition>}
      <LayoutGrid capacity={capacity}>{(preview, show) => <>
        {names.map((name, i) => renderField(name, { ...location,
          dimensions: { current: preview ?? widths, index: i, capacity, names, widths, preview: show },
        }, undefined, heading))}
        {editing && !preview && free > 0 && names.length < 4 && <LayoutSpace location={location} free={free}
          accepts={source => canDropInRow(layout, source, location, schema)} />}
      </>}</LayoutGrid>
    </div>
  }
  function nextRow(page: number, group: number, block: boolean, descriptionSide?: Location['descriptionSide']) {
    const target = { tab: page, group, row: layout[page].groups[group]?.rows.length ?? 0, descriptionSide }
    if (!dragging || !canAppend(layout, dragging, target, schema)) return
    const zone = descriptionSide ? 'block:description:' + descriptionSide : (block ? 'block:' : 'section:') + page + ':' + group
    return <LayoutSpace location={target} free={capacity} append={block ? 'block' : 'section'}
      zone={zone} visible={hover.zone === zone}
      accepts={source => canAppend(layout, source, target, schema)}>
      {t('dropField')}
    </LayoutSpace>
  }
  function mainRows(content: ReactNode[], side?: Location['descriptionSide']) {
    const target = nextRow(0, main ? 0 : -1, true, side)
    if (!content.length) return target
    return <FieldSet layout="linear" usage="card">
      <FieldLayoutGroup labelWidth={first.labelWidth}>{content}{target}</FieldLayoutGroup>
    </FieldSet>
  }
  function visibleWidget(group: Layout[number]['groups'][number]) {
    if (group.widget === 'resources' && !showResources) return false
    if (group.widget === 'subtasks' && !showTasks && !editing) return false
    if (activityWidget(group.widget) || main && group === first) return false
    // A record rule can hide every value without hiding the section or
    // its menu. Only fields that live outside the body suppress a group.
    return !group.rows.length || group.rows.some(keys => keys.some(key => !outsideBody(key) && schema.fields[key]))
  }
  function singleRelation(group: Layout[number]['groups'][number]) {
    if (group.linearBlock || main && group === first || group.widget !== 'fields' && group.widget !== 'relations') return
    const keys = group.rows.flat().filter(visibleBodyField)
    if (keys.length === 1 && ['many', 'parents'].includes(schema.fields[keys[0]].relation ?? '')) return keys[0]
  }
  // A reader's selection belongs to this tab and layout version. Editing
  // always starts from the published columns, including for hidden headings.
  const columns = !editing && widgetColumns?.version === layoutVersion ? widgetColumns.fields : {}
  function analyticsTable(g: number) {
    const widget = tab.groups[g].analytics
    if (!widget || widget.kind !== 'table' && widget.kind !== 'list' || !Object.hasOwn(columns, widget.id)) return widget
    return { ...widget, fields: columns[widget.id] }
  }
  function analyticsMenu(g: number) {
    const widget = analyticsTable(g)
    if (editing || !version || !widget || widget.kind !== 'table' && widget.kind !== 'list') return
    return <AnalyticsTableMenu dark={dark} widget={widget}
      change={fields => setWidgetColumns({ version: layoutVersion, fields: { ...columns, [widget.id]: fields } })} />
  }
  function renderWidget(g: number, section?: RecordInputProps['relationSection']) {
    const group = tab.groups[g]
    const standalone = !layoutTitle(tab, t) && !tab.sections && tab.groups.length === 1 && !layoutTitle(group, t) && !group.collapsed
    const table = group.rows.length === 1 && group.rows[0].length === 1 &&
      group.settings?.[group.rows[0][0]]?.relationView === 'table'
    const relation = singleRelation(group)
    let widgetTitle = layoutTitle(group, t)
    if (group.hideTitle || standalone || table && !group.collapsed || relation && section) widgetTitle = ''
    else if (!widgetTitle && relation) widgetTitle = group.collapsed ? label(relation, schema.fields[relation]) : ''
    else if (!widgetTitle && (group.widget !== 'fields' || group.collapsed)) widgetTitle = t(group.widget)
    const editWidget = editing && sectionKind(tab, group.section ?? 0) === 'ordinary' && !(main && group === first) && !isTileRow(group) && !relationBlock(group)
    const heading = widgetTitle ? { title: widgetTitle, height: metrics.sectionHeight,
      disclosure: disclosure(index + '.widget.' + g, !group.collapsed, revealWidget(group)) } : undefined
    const analytics = analyticsTable(g)
    const menu = sectionKind(tab, group.section ?? 0) === 'ordinary' && analyticsMenu(g)
    const tableHeading = relation && group.settings?.[relation]?.relationView === 'table'
    const content = group.widget === 'fields' || group.widget === 'relations' ?
      <FieldSet layout={group.linearBlock ? 'linear' : 'tile'} usage="card">
        <FieldLayoutGroup labelWidth={group.labelWidth}>
          {group.rows.map((keys, r) => {
            const fields = keys.filter(visibleBodyField)
            if (fields.length === 1 && relationBlock(group)) {
              return renderField(fields[0], { tab: index, group: g, row: r }, undefined, section ?? heading)
            }
            return fields.length ? fieldRow(index, g, r, fields, relation ? section ?? heading : undefined) : null
          })}
          {group.linearBlock && nextRow(index, g, true)}
        </FieldLayoutGroup>
      </FieldSet> : group.widget === 'subtasks' ?
        showTasks ? <div data-widget="tasks" className="min-w-0 p-1.25"><Activity {...props} id={row.id} widget="tasks" /></div> : null :
      group.widget === 'resources' ? <div className="grid min-w-0 gap-2 p-1">
        {version && !editing ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <TaskResources dark={dark} csrfToken={csrfToken} task={{ ...row, version }}
            writable={writable} pending={props.disabled} />
        </Suspense> : <p className="text-sm text-muted">{t(editing ? 'resources' : 'saveFirst')}</p>}
      </div> : <div>{!version ? <p className="p-2 text-sm text-muted">{t('saveFirst')}</p> :
        group.widget === 'analytics' ? analytics && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <CardAnalyticsWidget widget={analytics} object={schema.object} id={row.id}
            csrfToken={csrfToken} dark={dark} onOpen={props.onOpen} />
        </Suspense> : group.widget === 'recordActions' && <CardActionWidget {...props} id={row.id} />}</div>
    const key = widgetKey(tab, g)
    const unnamedSection = !layoutTitle(sections(tab)[group.section ?? 0], t)
    const view = <section key={key} data-widget={group.widget}
      className={'@container/widget relative min-w-0 rounded-lg bg-surface ' +
        (group.linearBlock && !heading ? 'min-h-control-md' : '')}>
      {editWidget && !heading && <div className={'absolute top-0 z-10 ' + (unnamedSection ? 'end-12' : 'end-7')}>
        {tools('widget', { tab: index, group: g }, t('widgetMenu') + ' · ' + (layoutTitle(group, t) || t(group.widget)))}
      </div>}
      {!heading && menu && <div className="flex justify-end">{menu}</div>}
      {heading && !tableHeading ? <CardSection {...heading} dark={dark} actions={menu}
        edit={editWidget ? editHeading('widget', g, widgetTitle) : undefined}>
        {content}
      </CardSection> : content}
    </section>
    if (!editing || group === first && main || isTileRow(group)) return view
    const peers = widgetOrder(index, g)
    return peers.length > 1 ? <LayoutPosition key={key} kind="widget" main={main} layout={layout}
      location={{ tab: index, group: g }} order={peers.indexOf(g)}>{view}</LayoutPosition> : view
  }
  return <div ref={canvas} className="@container relative flex min-h-0 min-w-0 flex-1 flex-col"
    style={{ '--spacing-control-md': metrics.rowHeight + 'px' } as CSSProperties}>
    {!current.data.layout && <Alert dark={dark} tone="warning" title={t('invalidLayout')} />}
    {related.failed && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} />
      <ButtonControl appearance={action} label={t('retry')} onClick={related.retry} />
    </div>}
    {!!preferences?.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(preferences.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void preferences.reload()} />
    </div>}
    {mode && !session.shared && (publish.isError || !valid) && <Alert dark={dark} tone="error"
      title={publish.isError ? problem(publish.error) : t('layoutInvalid')} />}
    <DragDropProvider sensors={sensors} onCollision={layoutCollisions} onDragMove={hover.onDragMove} onDragOver={hover.onDragOver}
      onDragStart={({ operation }) => setDragging(operation.source?.data.location)}
      onDragEnd={({ canceled, operation }, manager) => {
        setDragging(undefined)
        hover.reset()
        const { source, target, activatorEvent } = operation
        if (!copy || canceled || !source) return
        if (source.data.position) {
          const at = positionTarget(operation, manager)
          if (at?.kind === 'section' && source.data.position.kind === 'section') {
            reorderSections(source.data.position.index, at.index)
            return
          }
          const next = moveLayoutPosition(copy.layout, source.data.position, at, main)
          if (next) apply(next, index)
          return
        }
        if (!target?.data.location || !source.data.location || source.id === target.id) return
        const from: FieldLocation = source.data.location
        const to = target.data.location
        const next = target.data.append || target.data.insert ?
          appendField(layout, from, to, schema, main, target.data.insert || target.data.append === 'block', capacity)
          : target.data.free !== undefined ? dropInRow(layout, from, to, schema, target.data.free, capacity)
            : swapFields(layout, from, to, schema)
        if (!next) return
        const section = layout[to.tab].groups[to.group]?.section ?? 0
        if (target.data.free !== undefined && !target.data.append) cleanRows(next[from.tab], main && from.tab === 0)
        if (activatorEvent instanceof KeyboardEvent) {
          const group = sectionGroups(next[to.tab], section).find(g => next[to.tab].groups[g].rows.some(row => row.includes(from.field)))
          if (group !== undefined) moved.current = placementId({ tab: to.tab, group, field: from.field })
        }
        apply(next, index, to.group === -1)
    }}>
      <CardBody layout={metrics} dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'} label={t('tabs')}
        titleSlot={title ? <CardTitleFrame layout={metrics} heading={heading}
          actions={tools('main', { tab: 0, group: 0 }, t('mainBlock'))}>
          {renderField(title)}
        </CardTitleFrame> : editing && <div className="relative h-0">
          <div className="absolute end-7 top-0 z-10">{tools('main', { tab: 0, group: 0 }, t('mainBlock'))}</div>
        </div>}
        stages={!version && chosenPipeline ? <div inert={props.disabled}>
          {canChoose && schema.pipelines && <div className="p-3">
            <Choice label={pipeline('title')} dark={dark} value={chosenPipeline.key} items={schema.pipelines.map(item => item.key)}
            display={key => schema.pipelines?.find(item => item.key === key)?.label ?? key}
            change={key => props.onChange?.({ [selector]: key })} />
          </div>}
          {schema.fields[chosenPipeline.field] && fieldVisible(schema.fields[chosenPipeline.field], 'create') &&
            row.ruleStates?.[chosenPipeline.field]?.visible !== false &&
            <DraftPipelineStrip dark={dark} schema={schema} graph={chosenPipeline} />}
        </div> : props.stages} tags={tags}
        checklist={showChecklist && renderField(checklist, undefined, 'checklist')}
        editor={editor} afterEditor={showDescription && mainRows(afterEditor, 'after')}
        active={activeId} select={switchTab} commentsLabel={card('comments')}
        commentsDisclosure={disclosure('comments', true, !!props.focusComments)}
        comments={showThread && <>
          <div className="flex min-h-0 flex-col">
            <Activity {...props} id={row.id} widget="comments"
              onDiscussionDenied={denied => denyDiscussion(denied ? row.id : undefined)} />
          </div>
        </>}
        reorderTabs={editing ? reorderTabs : undefined} tabMenu={tabMenu}
        tabs={pages.map(({ id, name, service }) => service ? {
          id, name, count: counts[service], surface: true,
          content: id === activeId && <div data-widget={id} className="min-w-0 p-1.25">
            <Activity {...props} id={row.id} widget={service} />
          </div>,
        } : {
          id, name,
          content: id === activeId && <>
            {bodySections.map(({ section, s, groups }) => {
              const editSection = editing && !(main && index === 0 && s === 0)
              const anchor = groups[0]
              // Only a table that owns the whole section can put its commands
              // beside the section disclosure. Shared sections keep local toolbars.
              const group = tab.groups[anchor]
              const special = sectionKind(tab, s)
              const relation = relationSections.get(anchor)
              const table = relation && group.settings?.[relation]?.relationView === 'table'
              const fallback = t('section') + ' ' + (s + 1)
              const empty = groups.length === 1 && isTileRow(group) && !group.rows.length
              const title = section.hideTitle ? '' : layoutTitle(section, t) ||
                (table && relation ? label(relation, schema.fields[relation]) : section.collapsed || empty ? fallback : '')
              const menu = special === 'analytics' && analyticsMenu(anchor)
              const edit = editSection ? editHeading('section', anchor, title || fallback, !title) : undefined
              const heading = title || table ? { title, color: section.color, height: metrics.sectionHeight, edit,
                count: groups.some(g => tab.groups[g].widget === 'subtasks') ? counts.tasks : undefined,
                disclosure: disclosure(index + '.section.' + s, !section.collapsed, groups.some(g => revealWidget(tab.groups[g]))) } : undefined
              const content = <div className="grid min-w-0 grid-cols-1 items-start gap-1.25">
                {groups.map(g => renderWidget(g, relation ? heading : undefined))}
                {special === 'ordinary' && nextRow(index, anchor, false)}
              </div>
              return <div key={anchor} ref={relation ? fieldRef(relation) : undefined} data-layout-section={s} data-section-kind={special} className="relative min-w-0">
                {!heading && edit && <div className="absolute end-7 top-0 z-10 flex items-center">{edit.menu}</div>}
                {!heading && menu && <div className="flex justify-end">{menu}</div>}
                {heading && !table ? <CardSection {...heading} dark={dark} actions={menu}>{content}</CardSection> : content}
              </div>
            })}
          </>,
        })}>
        {props.assignment}
        {mainRows(fields, showDescription ? 'before' : undefined)}
        {legacyEditor && <div style={{ paddingInline: metrics.padding }}>{legacyEditor}</div>}
      </CardBody>
      <LayoutFieldDrag layout={layout} capacity={capacity} />
    </DragDropProvider>
    {editing && dialog && <SectionDialog dark={dark} csrfToken={csrfToken} schema={schema} layout={layout} tab={index}
      kind={dialog} close={() => openDialog(undefined)} add={finishSection} />}
    {creation.card}
  </div>
}
