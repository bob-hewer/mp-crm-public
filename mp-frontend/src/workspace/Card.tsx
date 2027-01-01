import { useFieldDisplay } from './field-display'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconTrash } from '@tabler/icons-react'
import { useIsPresent } from 'motion/react'
import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { z } from 'zod'
import { refreshLiveRecords, useLiveRecords } from '../record-live'
import { useLiveHighlight } from '../ui/live-highlight'
import { previewRelatedValues, type RelationPreview } from '../relations'
import {
  draftMembers, recordDraft, recordNeedsReload, RecordRequestError, UnconfirmedWrite, request, taskPage, type RecordRow, type RecordValues, type SearchSnapshot,
} from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { commandGroups, type Command } from '../ui/ActionMenu'
import { CardCommandRow, type CardCommandSlot } from '../ui/card/CardCommandRow'
import { RecordFields, type RecordPending } from '../ui/field-edit'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { frameLabels, type FrameLabels } from '../ui/card/card-frame-labels'
import { RecordCard } from '../ui/card/CardFrame'
import { CardHeader } from '../ui/card/CardHeader'
import { useCardSize, type CardDefault } from '../ui/card/card-columns'
import { RelationObjectSelect } from '../ui/RelationObjects'
import { useInputLabels } from './input-labels'
import type { CalendarPicker } from './calendar-creation'
import { useWorkspaceStorage } from './workspace-state'
import { proposedTaskPlacement } from './task-fields'
import type { RelationRecord } from '../ui/RelationControl'
import { TaskContextField } from './TaskContextField'
import { busyBookingTask } from './task-model'
import { useDraftSave } from './useDraftSave'
import { useTaskRebooking } from './TaskRebooking'
import { TaskTransitionAlert } from './TaskTransitionAlert'
import { TaskBookingConflict } from './TaskPlanReview'
import { AssignmentBlock } from './WorkflowAssignments'
import { useTaskHeader } from './useTaskHeader'
import { taskTimerFields } from './card-schedule'
import { projectionKeys } from './display-path'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { initialCardLayout, type CardLayout } from '../ui/card/card-layout'
import { useCardActions } from './Actions'
import { LaunchButton } from './WorkflowButton'
import { useIdentitySlots } from './Identity'
import { PreferencesContext } from './preferences'
import { PatchConfirmed, RetireCard, useLinkedCard, type recordOpening } from './card-navigation'
import { useFavoriteCommand } from './Personal'
import { Presence } from './Presence'
import { Lifecycle } from './Trash'
import { PipelineStrip } from './PipelineStrip'
import { CardLayoutContent, useCardLayoutSource } from './CardLayout'
import { CreationFrame, CreationHeader } from './CreationFrame'
import { useCalculationPreview } from './useCalculationPreview'
import { LayoutDraftsContext } from './layout-session'
import { LayoutCommandHost } from './layout-commands'
import { DatasetSubscriptions } from './DatasetSubscriptions'
import { useCardDisplay, useCardRelations } from './useCardRelations'
import { detachedMembers } from './useMemberCreation'
import { ResourceSchedule } from './ResourceSchedule'
import { quiet, schemaQuery, type Screen, useCapabilities, useLabels, useSubject } from './runtime'
import { fieldVisible, label, priorityKey } from './schema'

type DraftPatch = Pick<z.infer<typeof recordDraft>, 'revision' | 'values' | 'related'>

type Props = Screen & {
  calendarPicker?: CalendarPicker
  taskOwner?: string
  tasksEnabled?: boolean
  pendingSchema?: boolean
  covered?: boolean
  opening: ReturnType<typeof recordOpening>
  rowVersion?: number
  defaultSize?: CardDefault & { error?: unknown }
  requestLeave: Ref<(proceed: () => void) => void>
  id: string; draft: boolean; admin: boolean; canReadRoles?: boolean; previous?: string; next?: string; refresh: () => Promise<void>; onClose: () => void
}

function SavedCardCommands(props: Screen & {
  id: string; directory: CardCommandSlot[]
  row: RecordRow; layout: CardLayout; disabled: boolean; buttons: ReturnType<typeof useCardActions>['buttons']; more: Command[]
}) {
  const { dark, layout, disabled, buttons, more } = props
  const { t } = useLabels(dark)
  const favorite = useFavoriteCommand(props)
  function row(resource?: CardCommandSlot) {
    const slots = [...props.directory]
    if (resource) slots.push(resource)
    slots.push(favorite)
    const menu: Command[] = []
    for (const command of buttons) {
      if (command.button?.placement === 'menu') menu.push(command)
      else slots.push({
        position: command.button?.position, commands: [command],
        control: <LaunchButton dark={dark} {...command} />,
      })
    }
    slots.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    return <CardCommandRow dark={dark} layout={layout} label={t('recordActions')} disabled={disabled} slots={slots} more={commandGroups(menu, more)} />
  }
  return props.schema.object === 'PlanningResource'
    ? <ResourceSchedule dark={dark} csrfToken={props.csrfToken} row={props.row} disabled={disabled}>{row}</ResourceSchedule>
    : row()
}

export function Card(props: Props) {
  // Paging and converting a draft into a saved record replace content inside
  // the existing panel. The latter also reapplies the target’s viewing policy.
  const [slideIn, setSlideIn] = useState(props.opening.mode !== 'dialog' && !props.defaultSize?.expanded)
  // Opening a bookmarked record and then clicking a row can change the
  // navigation source without changing the panel. Keep that panel intact.
  // A background catalog refresh for the same source must not remount it.
  const [policy, setPolicy] = useState({ draft: props.draft, opening: props.opening, object: props.schema.object })
  if (!props.pendingSchema && (policy.draft !== props.draft || policy.opening.origin !== props.opening.origin ||
    policy.object !== props.schema.object || props.calendarPicker && policy.opening.mode !== props.opening.mode)) {
    setPolicy({ draft: props.draft, opening: props.opening, object: props.schema.object })
  }
  return <OpenedCard key={policy.draft + ':' + policy.opening.mode}
    {...props} opening={policy.opening} onEnter={slideIn ? () => setSlideIn(false) : undefined} />
}

// Keep the panel size while paging. Each address owns a fresh edit session.
function OpenedCard(props: Props & { onEnter?: () => void }) {
  const { i18n, t } = useLabels(props.dark)
  const labels = frameLabels[i18n.locale === 'ru' ? 'ru' : 'en']
  const { opening } = props
  const storage = useWorkspaceStorage()
  const size = useCardSize(props.defaultSize?.expanded,
    () => storage.read('cardColumns', z.literal([2, 3])),
    columns => storage.write('cardColumns', columns))
  const present = useIsPresent()
  const covered = props.covered || !present
  const { cardWidth } = useContext(PreferencesContext)
  const width = cardWidth ?? initialCardLayout.width
  // The next subscription and permission check run in their own session.
  // Keep the previous panel in place until the new session can replace it
  // in one commit, including the handoff of shared layout and tag queries.
  const target = { id: props.id, schema: props.schema, tasksEnabled: props.tasksEnabled }
  const [shown, show] = useState(props.pendingSchema ? undefined : target)
  const switching = !props.draft && (props.pendingSchema || shown?.id !== target.id || shown.schema.object !== target.schema.object)
  // A placeholder schema belongs to the retiring session only. Never request
  // the new ID with the previous object's schema or grants.
  const sessions = []
  if (switching && shown) sessions.push(shown)
  if (!props.pendingSchema) sessions.push(target)
  const modal = opening.mode === 'dialog'
  const panel = useRef<HTMLDivElement>(null)
  const beginClose = useRef<() => void>(null)
  const dismiss = useRef<() => void>(null)
  const [ready, setReady] = useState(false)
  function enter() {
    setReady(true)
    props.onEnter?.()
  }
  const frame = { label: t('record'), resizeLabel: labels('resizeCard'), canvas: panel, beginClose,
    layout: { ...initialCardLayout, width, modal }, size, defaultSize: props.defaultSize, slideIn: !!props.onEnter }
  const contents = sessions.map(session => <CardSession key={session.schema.object + ':' + session.id} {...props} {...session}
    opening={opening} card={labels} retiring={session !== target} onEnter={enter}
    onReady={switching && session === target ? () => show(target) : undefined}
    covered={covered || switching} requestLeave={present && !switching ? props.requestLeave : null}
    width={width} panel={panel} beginClose={beginClose} dismiss={switching ? null : dismiss} />)
  return <LayoutCommandHost.Provider value={covered || switching ? 'covered' : 'panel'}>
    {(switching || !ready && !modal && !props.calendarPicker) && !covered && <ShellLoading foreground>{t('loading')}</ShellLoading>}
    {props.calendarPicker ? <CreationFrame {...frame}>{contents}</CreationFrame> :
      <RecordCard {...frame} pending={!ready && !modal} close={() => dismiss.current?.()}>{contents}</RecordCard>}
  </LayoutCommandHost.Provider>
}

type Timing = ReturnType<typeof useTaskHeader>
function WithTaskHeader({ children, crm, ...props }: Parameters<typeof useTaskHeader>[0] & {
  crm?: boolean
  children: (timing: Timing) => ReactNode
}) {
  const { csrfToken, schema, locale, row, dark } = props
  const subject = useSubject()
  const enabled = !!crm && !props.draft && !!row
  const model = useQuery({ ...schemaQuery(subject, 'Task', locale), enabled })
  const headerFields = ['name', 'status', 'priority', ...Object.values(model.data?.schedule ?? {}), ...taskTimerFields, 'milestone', 'outcome']
    .filter(name => model.data?.fields[name])
  const root = useQuery({
    ...quiet, enabled: enabled && !!model.data,
    queryKey: ['crm', 'tasks', schema.object, row?.id, 'root', subject, model.data?.revision, row?.version],
    queryFn: async ({ signal }) => taskPage.parse(await request('tasks/query', {
      method: 'POST', csrfToken, body: { scope: 'root', object: schema.object, id: row!.id, limit: 1,
        fields: headerFields },
    }, signal)).items[0] ?? null,
  })
  const peer = enabled ? root.data : undefined
  const stream = useLiveRecords(peer && model.data ? {
    object: 'Task', id: peer.id, csrfToken, query: { fields: headerFields },
    onReset: () => void root.refetch(),
  } : null)
  const current = stream.status === 'ready' ? stream.rows[0] : stream.status === 'connecting' ? peer : undefined
  const rights = useCapabilities(enabled && model.data ? { schema: model.data, dark, csrfToken } : undefined,
    current ? [current.id] : [], false, current?.version)
  const grant = rights.data?.find(entry => entry.id === current?.id && entry.version === current.version)
  const timing = useTaskHeader(current && model.data ? {
    ...props, live: stream, schema: model.data, row: { ...current, object: 'Task' }, grants: grant?.actions ?? [],
    owner: row && { schema, row, draft: props.draft, grants: props.grants },
    pending: props.pending || rights.isFetching, linked: true,
  } : props)
  // The task's field keys never suppress unrelated placements on a CRM record.
  return children(current ? { ...timing, fields: new Set<string>(Object.values(schema.schedule ?? {})) } : timing)
}

function CardSession(props: Props & {
  onEnter?: () => void
  retiring: boolean
  onReady?: () => void
  beginClose: React.RefObject<(() => void) | null>
  dismiss: Ref<() => void>
  panel: React.RefObject<HTMLDivElement | null>
  card: FrameLabels; width: number
}) {
  const { card, retiring, onReady, onEnter } = props
  const { schema, id, csrfToken, dark, draft, refresh, onClose } = props
  const { t, action, primary, i18n, problem } = useLabels(dark)
  const { object } = schema
  const client = useQueryClient()
  const navigate = useNavigate()
  const { search, state } = useLocation()
  const relation = useLinkedCard('relation')
  const modal = props.opening.mode === 'dialog'
  const layout = { ...initialCardLayout, width: props.width, modal }
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const focusComments = retiring ? undefined : z.guid().safeParse(new URLSearchParams(search).get('comment')).data
  const [saving, setSaving] = useState<RecordPending>(false)
  const pending = !!saving
  const afterSave = useRef<() => void>(undefined)
  const cancelLeave = useCallback(() => { afterSave.current = undefined }, [])
  const [fieldIssues, countIssues] = useState(0)
  const onFieldIssue = useCallback(() => {
    cancelLeave()
    countIssues(count => count + 1)
    return () => countIssues(count => count - 1)
  }, [cancelLeave])
  const [failure, setFailure] = useState<unknown>()
  const rebooking = useTaskRebooking(dark, csrfToken)
  const [departure, confirmLeave] = useState<() => void>()
  const [discard, confirmDiscard] = useState(false)
  const [owner, selectOwner] = useState<RelationRecord | null>(null)
  const taskContext = props.taskOwner && owner?.object === props.taskOwner ? { object: props.taskOwner, id: owner.id } : undefined
  const input = useInputLabels(locale)
  const display = useFieldDisplay(locale)
  const picker = props.calendarPicker
  const [edits, setEdits] = useState<RecordValues>(picker?.initial?.edits ?? {})
  const [previews, setPreviews] = useState<Record<string, RelationPreview>>(picker?.initial?.previews ?? {})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const shared = useContext(LayoutDraftsContext)
  const [localEditing, configure] = useState(false)
  const editing = shared?.editing ?? localEditing
  const [layoutDirty, setLayoutDirty] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [last, remember] = useState<RecordRow>()
  const [resyncVersion, preserveQueue] = useState<number>()
  const [retry, remount] = useState(false)
  const confirmedLink = useRef<HTMLAnchorElement | null>(null)
  const [relatedFields, setRelatedFields] = useState('')
  const draftPath = 'records/' + object + '/drafts/' + id
  // The card session is keyed by record. Retain the mounted draft inputs
  // when a layout edit changes only the requested display projection.
  const readPath = relatedFields ? draftPath + '?' + new URLSearchParams({ relatedFields }) : draftPath
  const draftKey = ['crm', 'draft', readPath]
  const server = useQuery({
    ...quiet, queryKey: draftKey, enabled: draft, refetchOnWindowFocus: false, refetchOnReconnect: false,
    initialData: relatedFields ? undefined : picker?.initial.draft,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => recordDraft.extend({ id: z.literal(id) }).parse(await request(readPath, { method: 'GET' }, signal)),
  })
  const live = useLiveRecords(draft || retry ? null : {
    object, id, csrfToken, query: { fields: projectionKeys(Object.keys(schema.fields), schema),
      relatedFields: relatedFields ? relatedFields.split(',') : undefined },
    onReset(reason) {
      if (reason === 'revoked') {
        // The card is authoritative for access. Retire this hit from any
        // open search history without running the search again.
        const group = object === 'Task' ? 'tasks' : 'records'
        client.setQueriesData<SearchSnapshot>({ queryKey: ['search-snapshot'] }, data => {
          if (!data?.[group].some(row => row.object === object && row.id === id)) return data
          return { ...data, [group]: data[group].filter(row => row.object !== object || row.id !== id) }
        })
      }
      const refreshed = refresh()
      // Publishing an option can retire the subscription before POST returns.
      // Keep just the write queue, never the old projection. A rejected first
      // snapshot, revoked access or a protocol error still stops the session.
      if (reason === 'resync' && last) {
        preserveQueue(last.version)
        void refreshed.then(() => remount(true))
      } else {
        preserveQueue(undefined)
        setSaving(false)
      }
    },
  })
  const retireCard = useContext(RetireCard)
  const confirmPatch = useContext(PatchConfirmed)
  // A receipt can arrive while the list's optimistic panel is still becoming
  // the active route. Keep the denial in this record session so the committed
  // route can handle it, just like a live revocation.
  const [receiptDenied, setReceiptDenied] = useState(false)
  useEffect(() => {
    if (!draft && !props.covered && !retiring && (receiptDenied || live.status === 'revoked' || live.status === 'ready' && !live.rows.length)) {
      retireCard(object, id)
    }
  }, [draft, props.covered, retiring, receiptDenied, live.status, live.rows.length, retireCard, object, id])
  const memberVersions = useCardRelations(schema, live)
  const highlight = useLiveHighlight(editing ? undefined : live, object, memberVersions)
  const stage = schema.pipelines?.[0]?.field
  useLayoutEffect(() => { if (retry) remount(false) }, [retry])
  const paused = live.status === 'reconnecting'
  const snapshot = paused ? last : live.rows[0]
  useLayoutEffect(() => {
    remember(snapshot)
    if (snapshot || live.status === 'ready') preserveQueue(undefined)
    if (!snapshot && live.status === 'ready') setSaving(false)
  }, [snapshot, live.status])
  const [presented, setPresented] = useState<'ready' | 'recovery'>()
  // The table version only starts the request in parallel with the first
  // snapshot. Once available, the card's own version owns the query key.
  const fromTable = !draft && !retiring && !presented && live.status === 'connecting'
  const rightsVersion = snapshot?.version ?? (fromTable ? props.rowVersion : undefined)
  const rights = useCapabilities(props, rightsVersion === undefined ? [] : [id], false, rightsVersion)
  const currentGrants = rights.isSuccess && snapshot
    ? rights.data.find(row => row.id === id && row.version === snapshot.version)?.actions : undefined
  // A new live version needs a fresh grant check. Retain the controls, never
  // their authority: writes pause and versioned commands remain unavailable.
  const checking = !!snapshot && rights.isFetching && !rights.isError
  const grants = useCardDisplay(snapshot && [object, id, schema.revision], currentGrants, checking) ?? []
  // A fresh session must never briefly render every input as read-only.
  // Later version changes use the presentation bridge above, even if the
  // preceding version had no write grants.
  const waiting = !draft && presented !== 'ready' && (live.status === 'connecting' || !!snapshot && rights.isPending)
  const source = useCardLayoutSource({ schema, csrfToken, id, draft, version: snapshot?.version, editing })
  const dirty = Object.keys(edits).length > 0 || Object.values(invalid).some(Boolean)
  function writeProblem(reason: unknown) {
    if (reason instanceof RecordRequestError && reason.status === 403) return t('actionDenied')
    return reason instanceof UnconfirmedWrite ? t('unconfirmed') : problem(reason)
  }
  function receivedWithoutProjection(mounted: boolean) {
    confirmPatch()
    refreshLiveRecords({ object, id, csrfToken })
    if (!mounted) return
    setFailure(undefined)
    // The save is final. Check only whether this screen is still available.
    void rights.refetch({ cancelRefetch: false }).then(result => {
      if (result.isSuccess ? !result.data.some(row => row.id === id && row.actions.includes('read'))
        : result.error instanceof RecordRequestError && [403, 404].includes(result.error.status)) setReceiptDenied(true)
    })
  }
  function refreshAfterSave() {
    setFailure(undefined)
    if (object === 'User') {
      for (const key of ['memberships', 'administrator', 'rights', 'catalog']) {
        void client.invalidateQueries({ queryKey: ['crm', key] })
      }
    }
    if (object === 'ResourceSection' || object === 'PlanningResource') {
      void client.invalidateQueries({ queryKey: ['crm', 'planning', 'sections'] })
      void client.invalidateQueries({ queryKey: ['crm', 'planning', 'category'] })
      if (object === 'PlanningResource') void client.invalidateQueries({ queryKey: ['crm', 'planning', 'resources'] })
    }
  }
  const saveDraft = useDraftSave(csrfToken, object)
  const save = useMutation({
    mutationFn: async (operation: 'create' | 'backlog' | 'discard' | DraftPatch) => {
      if (!server.data) throw new RecordRequestError(404)
      let { revision } = server.data
      if (operation === 'discard') {
        try {
          await request(draftPath + '?revision=' + revision, { method: 'DELETE', csrfToken })
        } catch (error) {
          // An expired draft needs no cleanup. A revision saved by another
          // session belongs to that session and must never be retried here.
          if (!(error instanceof RecordRequestError) || ![404, 409].includes(error.status)) throw error
        }
        return
      }
      const patch = typeof operation === 'object' ? operation : undefined
      if (patch && patch.revision !== revision) throw new RecordRequestError(409)
      const values = patch?.values ?? edits
      if (Object.keys(values).length) {
        const related = patch?.related
        const removeRelated = detachedMembers(schema, server.data, values, related)
        const accepted = recordDraft.extend({ id: z.literal(id) }).parse(await request(readPath, {
          method: 'PATCH', csrfToken, body: { revision, values, related,
            removeRelated: removeRelated.length ? removeRelated : undefined },
        }))
        revision = accepted.revision
        client.setQueryData(draftKey, accepted)
        // Partial patches keep unrelated edits local. A mode from a former
        // category kind cannot follow it into the saved record.
        const hideMode = object === 'ResourceSection' && Object.hasOwn(values, 'kind') &&
          accepted.ruleStates?.requiresPresence?.visible === false
        setEdits(previous => patch ? Object.fromEntries(Object.entries(previous).filter(([key]) =>
          !Object.hasOwn(values, key) && !(hideMode && key === 'requiresPresence'))) : {})
        if (accepted.issues?.some(issue => issue.code === 'relation_filtered')) return
      }
      if (operation === 'create' || operation === 'backlog') {
        return saveDraft(id, revision, taskContext, operation === 'backlog')
      }
    },
    onSuccess(row, operation) {
      if (operation === 'discard' || row) picker?.discardOthers()
      if (row && props.opening.origin === 'calendar') {
        for (const key of ['calendar', 'workspace-calendar']) void client.invalidateQueries({ queryKey: ['crm', key] })
      }
      if (operation === 'discard') exitCard()
      if (row) {
        refreshAfterSave()
        void navigate('/crm/' + object + '/record/' + row.id, { replace: true, state })
      }
    },
  })
  const savingLayout = shared?.saving
  const locked = !!picker?.switching || draft && server.isPending || saving === 'command' || save.isPending || publishing || !!savingLayout
  const blocked = pending || locked
  const unsaved = !!(dirty || taskContext || layoutDirty || failure || picker?.hasOtherEdits)
  function requestLeave(proceed: () => void) {
    if (locked || fieldIssues && !failure) return
    if (pending) {
      afterSave.current ??= proceed
      return
    }
    if (!retiring && unsaved) confirmLeave(() => proceed)
    else proceed()
  }
  useImperativeHandle(props.requestLeave, () => requestLeave)
  useImperativeHandle(props.dismiss, () => close)
  const present = useIsPresent()
  useLayoutEffect(() => {
    if (!afterSave.current) return
    if (locked || fieldIssues || retiring || !present || props.covered || !snapshot || failure) {
      afterSave.current = undefined
    } else if (!pending) {
      const proceed = afterSave.current
      afterSave.current = undefined
      requestLeave(proceed)
    }
  }, [locked, fieldIssues, pending, retiring, present, props.covered, snapshot, failure])
  useDraftGuard(present && !retiring && (unsaved || blocked))
  useEffect(() => {
    if (props.covered || !unsaved && !blocked && !fieldIssues) return
    const guard = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest('[data-card-canvas]') ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return
      const link = event.target.closest<HTMLAnchorElement>('a[href]')
      if (!link || link === confirmedLink.current || link.target === '_blank' || link.hasAttribute('download')) return
      // RecordTitleLink's onOpen already asks this guard with the chosen
      // ID. Its table row may move or unmount before the write finishes.
      if (link.hasAttribute('data-record-open')) return
      event.preventDefault()
      event.stopPropagation()
      const href = link.href
      requestLeave(() => {
        // Replay the original router link only if it still points at the chosen destination.
        if (!link.isConnected || link.href !== href) return
        confirmedLink.current = link
        try { link.click() } finally { confirmedLink.current = null }
      })
    }
    document.addEventListener('click', guard, true)
    return () => document.removeEventListener('click', guard, true)
  }, [unsaved, locked, pending, fieldIssues, failure, props.covered])
  const current = server.data
  const defaults = current?.preview?.find(item => item.id === id && item.object === object)?.values
  // As soon as PATCH accepts a link its server projection replaces the
  // candidate preview. Pending choices never enter the draft payload.
  const pendingLinks = Object.entries(previews).flatMap(([key, preview]) => Object.hasOwn(edits, key) ? [preview] : [])
  const row = draft && current ? { ...current, values: { ...defaults, ...current.values, ...edits },
    relatedValues: pendingLinks.length ? previewRelatedValues(current.relatedValues, pendingLinks) : current.relatedValues,
  } : snapshot
  const error = server.error ?? save.error ?? (snapshot && rights.error) ?? failure
  const failed = !draft && !resyncVersion && (['invalid', 'resync', 'revoked'].includes(live.status) || live.status === 'ready' && !row)
  // Only the first paint waits for the record, grants and layout. Keep the
  // mounted editors during refreshes and always expose errors and recovery.
  const preparing = !presented && !failed && !error && !paused && (!row || waiting || source.pending)
  const leaving = retiring || !present
  useLayoutEffect(() => {
    if (leaving || preparing) return
    if (onReady) return onReady()
    if (!presented) onEnter?.()
    if (presented !== 'ready') setPresented(row && !waiting ? 'ready' : 'recovery')
  }, [leaving, preparing, presented, onReady, onEnter, id, row, waiting])
  // A view is a deliberate opening of a visible, authorized card. Live
  // refreshes, resizing and retries must never launch a second workflow.
  const observed = useRef(false)
  const { mutate: observe, error: observeError } = useMutation({
    ...quiet, retry: 1,
    mutationFn: (idempotencyKey: string) => request('records/' + object + '/' + id + '/view', {
      method: 'POST', csrfToken, idempotencyKey,
    }),
  })
  const visible = presented === 'ready' && !props.covered && !leaving && !draft && !failed && !!snapshot && !!currentGrants
  useEffect(() => {
    if (!visible || observed.current) return
    observed.current = true
    if (schema.observeView) observe(crypto.randomUUID())
  }, [visible, schema.observeView, observe])
  const linkIssues = current?.issues?.filter(issue => issue.code === 'relation_filtered') ?? []
  const inputIssues = save.error instanceof RecordRequestError ? save.error.issues : current?.issues ?? []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const invalidInput = Object.values(invalid).some(Boolean)
  const disabled = blocked || invalidInput
  const calculations = useCalculationPreview({
    schema, csrfToken, draft: draft ? current : undefined, edits, record: snapshot,
    enabled: !disabled && !paused && (draft ? !server.isError : !!currentGrants?.includes('update')),
  })
  // A catalog refresh can temporarily remove the row. The role editor must
  // keep its original draft until it can compare the new revision.
  const identity = useIdentitySlots({ ...props, row: paused ? undefined : snapshot, disabled: blocked || checking })
  const launches = useCardActions(props, !draft && !failed && !paused && grants.includes('read'), blocked || checking || retiring)
  const [removing, remove] = useState<number>()
  const operation = grants.includes('delete') ? 'delete' : grants.includes('archive') ? 'archive' : undefined
  // Before the handoff this session owns no inputs, actions or layout commands.
  if (onReady || !presented && leaving) return null
  if (!picker && !modal && preparing) return null
  const change = (values: RecordValues) => {
    save.reset()
    // Refresh the nested graph before the next picker reads its revision.
    // Corrections must remain available while final creation is blocked.
    const relationEdit = (current?.related?.length || linkIssues.length) && Object.entries(schema.fields).some(([key, field]) =>
      field.relation && (Object.hasOwn(values, key) || field.attributes.some(attr => Object.hasOwn(values, attr.key))))
    if (draft && current && (relationEdit || object === 'ResourceSection' && schema.fields.requiresPresence && Object.hasOwn(values, 'kind'))) {
      save.mutate({ revision: current.revision, values })
      return
    }
    setEdits(prev => ({ ...prev, ...values }))
  }
  const content = (projected: NonNullable<typeof row>, timing?: Timing) => <CardLayoutContent {...props} source={source} onLayoutChange={setLayoutDirty}
    fieldRef={snapshot && ((name, attributes) => highlight(snapshot, name, attributes))}
    onRelatedFieldsChange={setRelatedFields}
    onDraftPreview={(key, preview) => setPreviews(previous => ({ ...previous, [key]: preview }))}
    editing={editing} configure={configure} disabled={retiring || paused || blocked || checking} publishing={setPublishing}
    historyEnabled={schema.views?.historyEnabled !== false} focusComments={focusComments} timingFields={timing?.fields}
    assignment={object === 'Task' && snapshot?.workflowTask?.runId && !draft &&
      <AssignmentBlock dark={dark} id={snapshot.workflowTask.runId} taskId={snapshot.id} />}
    stages={snapshot && !draft && <div ref={stage ? highlight(snapshot, stage) : undefined} inert={pending} className="empty:hidden">
      <PipelineStrip {...props} paused={paused} row={{ ...snapshot, object }} version={snapshot.version} />
    </div>}
    row={{ ...projected, object, values: calculations.display(projected.values) }} version={snapshot?.version} revision={current?.revision}
    taskPlacement={draft && current && object === 'Task' ? proposedTaskPlacement(edits, current.values, taskContext) : undefined}
    relatedDrafts={current && draftMembers(current)} relatedInputs={current?.related}
    draftContext={current && { values: { ...current.values, ...edits }, surrounding: [], limit: 127 }}
    onPatchMember={draft ? async patch => { await save.mutateAsync(patch) } : undefined}
    writable={grants.includes('update')} canRelate={grants.includes('relate')} issues={inputIssues}
    onOpen={(target, key) => {
      // Following a relation pushes a level without leaving this edit session.
      const show = () => void navigate('/crm/' + target + '/record/' + key, { state: relation })
      if (draft && !blocked) show()
      else if (!draft) requestLeave(show)
    }}
    onChange={change}
    onInvalid={(key, message) => setInvalid(prev => ({ ...prev, [key]: message }))} />
  function neighbor(target?: string) {
    if (!target || modal || draft || paused || !snapshot) return
    return () => requestLeave(() => void navigate('/crm/' + object + '/record/' + target, { replace: true, state }))
  }
  function leaveLayout(proceed: () => void) {
    if (layoutDirty) requestLeave(proceed)
    else proceed()
  }
  function exitCard() {
    props.beginClose.current?.()
    if (props.opening.back) void navigate(-1)
    else onClose()
  }
  function close() {
    if (!draft || !current || save.isSuccess && save.data) return requestLeave(exitCard)
    if (blocked) return
    // A PATCH may already have stored the input when the final save fails.
    // Only the untouched preset can be discarded silently after a reload.
    const preset = picker?.initial.presetRevision ?? state?.presetRevision
    const persisted = current.revision !== preset && Object.keys(current.values).length > 0
    if (unsaved || persisted || current.related?.length || save.isError) confirmDiscard(true)
    else save.mutate('discard')
  }
  const actions = <div className="contents" inert={retiring}>
    {picker && <RelationObjectSelect concrete value={object} appearance={action}
      config={{ locale, objectLabel: input.t('objectType'), allLabel: input.t('allObjects'),
        objects: picker.choices.map(({ key, label }) => ({ key, label, palette: 'sky' })) }}
      disabled={disabled || !current} locked={picker.choices.length < 2}
      onChange={key => {
        if (current && !disabled) picker.select(key, { draft: current, presetRevision: picker.initial.presetRevision, edits, previews })
      }} />}
    {!draft && snapshot && !paused &&
      <Presence {...props} discussion={live.discussion} writable={!!currentGrants?.includes('update')} />}
    {!draft && !failed && identity.dialog}
    {!draft && !failed && snapshot && !paused &&
      <SavedCardCommands {...props} layout={layout} directory={identity.slots} row={snapshot} disabled={blocked || checking} buttons={launches.buttons}
        more={operation && (!snapshot.workflowTask || operation === 'delete' && snapshot.workflowTask.canCancel) ? [{ id: 'delete', label: labels('delete'), tone: 'danger', icon: <IconTrash className="size-icon-sm" />,
          disabled: blocked || checking || removing === snapshot.version,
          onClick: () => leaveLayout(() => remove(snapshot.version)) }] : []} />}
  </div>
  function contents(projected?: NonNullable<typeof row>, timing?: Timing) {
    const header = <CardHeader singleRow={!draft} layout={layout} t={card} dark={dark} locale={locale}
        zoomLabels={{ expand: t('expand'), collapse: t('collapse') }} closeLabel={t('close')}
        nested={props.opening.origin === 'relation'} previous={neighbor(props.previous)} next={neighbor(props.next)}
        pending={!draft && (locked || timing?.busy)}
        disableZoom={pending || draft && blocked}
        close={draft && blocked ? undefined : close} task={timing?.task} actions={actions} />
    return <>
      {picker ? <CreationHeader header={header} close={close} /> : header}
      {retiring && <span role="status" className="sr-only">{t('loading')}</span>}
      {timing?.feedback}
      {!error && linkIssues.length > 0 && <Alert dark={dark} tone="error" title={t('error')}
        description={linkIssues.map(item => describeIssue(item, labels)).join(' ')} />}
      {picker?.failed && <Alert dark={dark} tone="error" title={t('error')} />}
      {!!props.defaultSize?.error && <Alert dark={dark} tone="error" title={problem(props.defaultSize.error)} />}
      {!!observeError && <Alert dark={dark} tone="warning" title={problem(observeError)} />}
      {launches.controls}
      {!draft && !paused && snapshot && operation && removing === snapshot.version &&
        <Lifecycle {...props} row={snapshot} operation={operation} done={() => remove(undefined)} onDismiss={() => remove(undefined)} />}
      {paused && <Alert dark={dark} tone="warning" title={t('reconnect')} />}
      {draft && object === 'Task' && busyBookingTask(save.error) === id
        ? <TaskBookingConflict dark={dark} disabled={disabled} keep={() => save.mutate('backlog')} />
        : object === 'Task' && !draft && error === save.error && save.error && inputIssues.some(issue => issue.code === 'task_dependency')
          ? <TaskTransitionAlert id={id} status={typeof edits.status === 'string' ? edits.status : undefined}
              dark={dark} csrfToken={csrfToken} error={save.error} />
        : !!error && <Alert dark={dark} tone="error" title={error === failure ? writeProblem(error) : problem(error)}
        description={inputIssues.map(item => describeIssue(item, labels)).join(' ')} />}
      {failed && <Alert dark={dark} tone="warning" title={t('denied')} />}
      {(failed || !!error) && <ButtonControl appearance={action} label={t('reload')} onClick={() => requestLeave(() => {
        save.reset(); setFailure(undefined); setEdits({}); setInvalid({}); configure(false); setLayoutDirty(false)
        if (draft) void server.refetch()
        else { refresh(); remount(true) }
      })} />}
      {!failed && (!row || waiting) && !error && <ShellLoading foreground={preparing}>{t('loading')}</ShellLoading>}
      {projected && props.taskOwner && <div className="px-3">
        <TaskContextField required dark={dark} csrfToken={csrfToken} targets={[props.taskOwner]}
          value={owner} change={value => { save.reset(); selectOwner(value) }} disabled={blocked} />
      </div>}
      {projected && <div className="relative flex min-h-0 flex-1 flex-col" inert={retiring || picker?.switching || save.isPending || savingLayout}
        aria-busy={retiring || undefined}>
        <DatasetSubscriptions csrfToken={csrfToken} mode="changes">{content(projected, timing)}</DatasetSubscriptions>
      </div>}
    </>
  }
  function render(projected?: NonNullable<typeof row>) {
    if (projected) projected = calculations.project(projected)
    if (!projected || object !== 'Task' && !props.tasksEnabled && !schema.schedule && !priorityKey(schema)) return contents(projected)
    return <WithTaskHeader schema={schema} live={editing ? undefined : live} row={{ ...projected, object }} dark={dark} csrfToken={csrfToken}
      crm={object !== 'Task' && props.tasksEnabled}
      locale={locale} grants={grants} draft={draft} onChange={change} refresh={refresh}
      disabled={retiring || paused} pending={blocked || rights.isFetching}>
      {timing => contents(projected, timing)}
    </WithTaskHeader>
  }
  // User remains read-only. Only the two administrative membership
  // controls use the card queue for inverse relation deltas.
  const membership = object === 'User' && props.admin && currentGrants?.includes('read')
  const record = snapshot && !waiting ? { snapshot, children: render } : resyncVersion ? { id, version: resyncVersion, children: render() } : undefined
  return <>
    <FieldSet usage="card" locale={locale}>
      {!draft && record ? <RecordFields dark={dark} object={object} csrfToken={csrfToken} {...record} onSaved={refreshAfterSave} onReceipt={receivedWithoutProjection}
        resolveRebooking={object === 'Task' ? rebooking.resolveRebooking : undefined} previewValues={calculations.previewValues}
        display={(name, values) => schema.fields[name] && display(schema.fields[name], values, name)}
        fieldLabel={name => {
          if (!snapshot || !Object.hasOwn(schema.fields, name) || snapshot.ruleStates?.[name]?.visible === false) return
          const field = schema.fields[name]
          if (fieldVisible(field, 'compact')) return label(name, field)
        }}
        onPendingChange={setSaving} onFieldEdit={cancelLeave} onFieldIssue={onFieldIssue} onFailure={reason => {
          cancelLeave()
          if (recordNeedsReload(reason)) setFailure(reason)
        }}
        paused={retiring || !snapshot || paused} access={checking ? 'checking' : membership || currentGrants?.includes('update') ? 'granted' : 'denied'}
        error={t('error')} conflict={t('conflict')} problem={writeProblem} /> : render(waiting ? undefined : row)}
    </FieldSet>
    {draft && <footer className="flex shrink-0 justify-end px-2.5 py-1.25">
      <ButtonControl label={card('saveRecord')} appearance={{ ...primary, size: 'md' }}
        disabled={!current || disabled || linkIssues.length > 0 || !!props.taskOwner && !taskContext}
        onClick={() => leaveLayout(() => save.mutate('create'))} />
    </footer>}
    {rebooking.dialog}
    {departure && <MessageDialog open tone="warning" dark={dark} title={t('unsaved')} onClose={() => confirmLeave(undefined)}
      confirm={{ label: t('leave'), onClick: () => { confirmLeave(undefined); if (!blocked) departure() } }} cancelLabel={t('cancel')} />}
    {draft && current && <MessageDialog open={discard} tone="error" dark={dark} title={t('discardCheck')} onClose={() => confirmDiscard(false)}
      confirm={{ label: t('discard'), onClick: () => { confirmDiscard(false); save.mutate('discard') } }} cancelLabel={t('cancel')} />}
  </>
}
