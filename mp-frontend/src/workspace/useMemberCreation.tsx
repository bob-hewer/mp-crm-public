import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useState } from 'react'
import { z } from 'zod'
import {
  linkedMemberPatch, recordDraft, recordNeedsReload, RecordRequestError, request,
  type DraftNode, type MemberLink, type RecordProjection, type RecordValues,
} from '../records'
import { readRelationMembers } from '../relations'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CardSchedule } from '../ui/card/CardSchedule'
import { cardSchedule } from './card-schedule'
import { scheduleText } from './schedule'
import { PreferencesContext } from './preferences'
import { Modal } from '../ui/Modal'
import { Alert } from '../ui/feedback/Feedback'
import { feedbackLabels, fieldFeedback } from '../ui/feedback/messages'
import { useRecordEditor } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { useDraftGuard } from '../unsaved'
import { RecordInput, type RecordInputProps } from './RecordInput'
import { fieldVisible, type catalog, type Schema } from './schema'
import { quiet, type Screen, useLabels, useSubject } from './runtime'

export type MemberPatch = ReturnType<typeof linkedMemberPatch> & { revision: number }

// Remove only a node unlinked by this edit. A second relation may still use it.
export function detachedMembers(schema: Schema, draft: z.infer<typeof recordDraft>, changes: RecordValues) {
  const changed = Object.keys(changes).filter(name => ['many', 'parents'].includes(schema.fields[name]?.relation ?? ''))
  if (!changed.length || !draft.related?.length) return []
  const after = { ...draft.values, ...changes }
  const links = Object.entries(schema.fields).flatMap(([name, field]) => {
    if (!field.relation) return []
    if (field.relation === 'many' || field.relation === 'parents') return [name]
    return field.attributes.filter(attribute => attribute.role === 'id').map(attribute => attribute.key)
  })
  const referenced = (value: RecordValues[string], id: string) => value === id || Array.isArray(value) &&
    value.some(item => !!item && typeof item === 'object' && !Array.isArray(item) && item.id === id)
  return draft.related.filter(({ id }) =>
    changed.some(name => referenced(draft.values[name], id)) &&
    !links.some(key => referenced(after[key], id)) &&
    // Other nodes can have different schemas. Retain the node if another
    // accepted input could be a back-reference.
    !draft.related?.some(other => other.id !== id && Object.values(other.values).some(value => referenced(value, id))),
  ).map(node => node.id)
}

// Candidate filters are evaluated against a server-side source. A graph
// node's UUID is neither a saved record nor a root draft. Keep a separate
// private draft for queries only, serializing revisions and final disposal.
function candidateDraft(object: string, csrfToken: string, initial?: RecordValues) {
  const path = 'records/' + object + '/drafts'
  const idempotencyKey = crypto.randomUUID()
  let current: z.infer<typeof recordDraft> | undefined
  let uncertain = false
  let queue = Promise.resolve()
  async function reconcile() {
    if (!uncertain || !current) return
    current = recordDraft.extend({ id: z.literal(current.id) }).parse(await request(path + '/' + current.id, { method: 'GET' }))
    uncertain = false
  }
  function sync(changes: RecordValues) {
    const job = queue.then(async () => {
      await reconcile()
      current ??= recordDraft.parse(await request(path, { method: 'POST', csrfToken, idempotencyKey }))
      const values = { ...initial, ...changes }
      if (Object.keys(values).length) {
        current = recordDraft.extend({ id: z.literal(current.id) }).parse(await request(path + '/' + current.id,
          { method: 'PATCH', csrfToken, body: { revision: current.revision, values } }))
      }
      return { object, id: current.id, draftRevision: current.revision }
    })
    // A lost PATCH response may have advanced the revision. Read it again
    // before retrying or discarding this private source.
    queue = job.then(() => {}, error => { uncertain = !(error instanceof RecordRequestError) || recordNeedsReload(error) })
    return job
  }
  function close() {
    void queue.then(async () => {
      await reconcile()
      if (current) await request(path + '/' + current.id + '?revision=' + current.revision, { method: 'DELETE', csrfToken })
    }).catch(() => { /* An unreachable private draft expires on the server. */ })
  }
  return { sync, close }
}

type Draft = {
  field: string
  version: number
  target: Schema
  polymorphic: boolean
  members: MemberLink[]
  child: RecordProjection
  existing: boolean
  changes: RecordValues
  candidates?: ReturnType<typeof candidateDraft>
  invalid: Record<string, string | undefined>
}

function useMemberCandidates({ candidates, changes }: Partial<Draft>) {
  const [attempt, retry] = useState(0)
  const [status, report] = useState<{
    changes: RecordValues
    source?: RecordInputProps['candidateSource']
    error?: unknown
  }>()
  useEffect(() => () => candidates?.close(), [candidates])
  useEffect(() => {
    if (!candidates || !changes) return
    let active = true
    const timer = setTimeout(() => {
      void candidates.sync(changes).then(
        source => { if (active) report({ changes, source }) },
        error => { if (active) report({ changes, error }) },
      )
    }, Object.keys(changes).length ? 160 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [candidates, changes, attempt])
  const current = status?.changes === changes ? status : undefined
  return { ...current, retry: () => retry(previous => previous + 1) }
}

type Props = Screen & {
  row: RecordProjection
  revision?: number
  relatedDrafts?: readonly RecordProjection[]
  relatedInputs?: readonly DraftNode[]
  onPatchMember?: (patch: MemberPatch) => Promise<void>
  issues: RecordRequestError['issues']
  disabled?: boolean
  writable: boolean
}

const draftLink = z.object({ id: z.guid(), parentType: z.string().optional(), canOpen: z.literal(true).optional() })

// A new linked row and its link must commit together. The picker for existing
// records can still use deltas when some saved identities are unavailable.
export function useMemberCreation(props: Props) {
  const { schema, dark, csrfToken, disabled, writable, revision, relatedDrafts, onPatchMember } = props
  const { t, i18n, primary, problem } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const editor = useRecordEditor()
  const catalogData = useQueryClient().getQueryData<z.infer<typeof catalog>>(['crm', 'catalog', useSubject()])
  const [draft, setDraft] = useState<Draft>()
  const candidates = useMemberCandidates(draft ?? {})
  useDraftGuard(!!draft)
  const save = useMutation({
    ...quiet,
    mutationFn: async ({ field, version, members, child, changes, polymorphic }: Draft) => {
      const node = { object: child.object, id: child.id, values: changes }
      if (onPatchMember) {
        await onPatchMember({ ...linkedMemberPatch(field, members, node, polymorphic), revision: version })
        return
      }
      if (!editor || editor.paused) throw new RecordRequestError(409)
      const release = editor.track()
      try {
        const saved = await editor.save.createMember(field, version, members, node, polymorphic)
        if (saved) editor.diagnostics(saved)
      } finally {
        release()
      }
    },
    onSuccess: () => setDraft(undefined),
    onError: reason => { if (recordNeedsReload(reason)) editor?.failure(reason) },
  })
  function membership(field: string, target: Schema, existing?: string) {
    const row = onPatchMember ? props.row : editor?.snapshot
    const source = schema.fields[field]
    const hints = row?.ruleStates?.[field]
    if (!row || !source || !(onPatchMember ? source.create : writable && source.update) || source.settings?.allowCreate === false ||
      !source.targets?.includes(target.object) || !['many', 'parents'].includes(source.relation ?? '') ||
      hints?.visible === false || hints?.editable === false || target.revision !== schema.revision ||
      !catalogData?.items.some(item => item.object === target.object && item.actions.includes('create'))) return
    const polymorphic = source.relation === 'parents'
    if (onPatchMember) {
      // Raw draft links contain only IDs. Carry them through without turning
      // them into a navigation grant for saved records.
      const members = draftLink.array().safeParse(row.values[field] ?? []).data
      if (!revision || !members || polymorphic && members.some(item => !item.parentType)) return
      if (existing ? !members.some(item => item.id === existing && (!polymorphic || item.parentType === target.object)) :
        members.length >= 2048 || (relatedDrafts?.length ?? 0) >= 127) return
      return { version: revision, members, polymorphic }
    }
    const values = readRelationMembers(row, field, polymorphic ? 'parents' : 'many', '')
    if (!editor?.snapshot || existing || !values || values.length >= 2048) return
    const members: MemberLink[] = []
    for (const member of values) {
      if (!member.canOpen || !member.id || polymorphic && !member.object) return
      members.push({ id: member.id, parentType: member.object })
    }
    return { version: editor.snapshot.version, members, polymorphic }
  }
  function command(field: string, target: Schema, existing?: string) {
    const links = membership(field, target, existing)
    if (!links) return
    const same = (node: DraftNode | RecordProjection) => node.id === existing && node.object === target.object
    const child = relatedDrafts?.find(same)
    if (existing && !child) return
    const filters = Object.values(target.fields).some(field => field.create && field.relation && fieldVisible(field, 'create'))
    // Keep an authorized command in place during an unrelated autosave.
    // Always use the current membership and version when the guard lifts.
    const pending = !!(disabled || editor?.paused)
    return { pending, open() {
      if (pending) return
      save.reset()
      setDraft({ field, ...links, target, invalid: {}, existing: !!child, changes: {},
        candidates: filters ? candidateDraft(target.object, csrfToken, props.relatedInputs?.find(same)?.values) : undefined,
        child: child ?? { object: target.object, id: crypto.randomUUID(), values: {} } })
    } }
  }

  if (!draft) return { command }
  const { target, child, invalid, existing } = draft
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = feedbackLabels(locale)
  const dates = cardSchedule({ schema: target, row: child, draft: true, grants: [] }, timeZone)
  function change(values: RecordValues) {
    setDraft(prev => prev ? { ...prev, changes: { ...prev.changes, ...values },
      child: { ...prev.child, values: { ...prev.child.values, ...values } } } : prev)
  }
  // A permissions change may alter the projection without advancing the source version.
  const current = membership(draft.field, target, existing ? child.id : undefined)
  const stale = !current || draft.version !== current.version || recordNeedsReload(save.error) ||
    current.members.length !== draft.members.length || current.members.some((item, index) =>
      item.id !== draft.members[index].id || item.parentType !== draft.members[index].parentType)
  function close() { if (!save.isPending) setDraft(undefined) }
  const title = t(existing ? 'edit' : onPatchMember ? 'addToDraft' : 'create')
  const issues = save.error instanceof RecordRequestError ? save.error.issues : props.issues
  const dialog = <Modal open onClose={close} title={title}>
    <FieldSet usage="admin" layout="tile">
      <div className="grid w-xl max-w-full grid-cols-1 gap-2 p-3" inert={save.isPending}>
        <h2 className="font-semibold">{title}</h2>
        {onPatchMember && <p className="text-sm text-muted">{t('memberDraftHint')}</p>}
        {dates && <CardSchedule dark={dark} locale={locale} value={dates.value} available={dates.available}
          disabled={!dates.available.interval && !dates.available.deadline}
          summary={scheduleText(dates.parts, dates.display, locale, timeZone)}
          onChange={next => change(dates.changes(next))} />}
        <div className="flex flex-wrap">
          {Object.entries(target.fields).map(([name, field]) => {
            if (!field.create || field.componentOnly || !fieldVisible(field, 'create')) return null
            const feedback = fieldFeedback(issues, {
              object: child.object, id: child.id, field: name, attributes: field.attributes.map(attr => attr.key),
            }, labels)
            return <RecordInput key={name} mode="createMember" field={field} name={name}
              row={child} csrfToken={csrfToken} dark={dark} {...feedback} candidateSource={candidates.source}
              onInvalid={(key, message) => setDraft(prev => prev?.child.id === child.id ?
                { ...prev, invalid: { ...prev.invalid, [key]: message } } : prev)}
              onChange={values => setDraft(prev => prev?.child.id === child.id ? { ...prev,
                changes: { ...prev.changes, ...values },
                child: { ...prev.child, values: { ...prev.child.values, ...values } } } : prev)} />
          })}
        </div>
        {!!candidates.error && <>
          <Alert tone="error" dark={dark} title={problem(candidates.error)} />
          <ButtonControl appearance={dialogSecondary(dark)} label={t('retry')} onClick={candidates.retry} />
        </>}
        {(stale || save.isError) && <Alert tone="error" dark={dark} title={stale ? t('conflict') : problem(save.error)} />}
        <div className="flex justify-end gap-2">
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} onClick={close} />
          <ButtonControl appearance={primary} label={existing ? t('apply') : title}
            disabled={disabled || stale || Object.values(invalid).some(Boolean)} onClick={() => save.mutate(draft)} />
        </div>
      </div>
    </FieldSet>
  </Modal>
  return { command, dialog }
}
