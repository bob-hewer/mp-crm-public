import { useContext, useEffect, useMemo, useState } from 'react'
import { z } from 'zod'
import { draftMembers, linkedMemberPatch, type MemberBinding, recordDraft, recordNeedsReload, RecordRequestError, request,
  type DraftNode, type RecordProjection, type RecordValues } from '../records'
import { relationBinding } from '../relations'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CardHeader } from '../ui/card/CardHeader'
import { initialCardLayout, type CardLayout } from '../ui/card/card-layout'
import { frameLabels } from '../ui/card/card-frame-labels'
import { useCardSize } from '../ui/card/card-columns'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { RelationObjectSelect } from '../ui/RelationObjects'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { cardRules } from './card-rules'
import { CardLayoutContent, useCardLayoutSource } from './CardLayout'
import { CreationFrame, CreationHeader } from './CreationFrame'
import { PreferencesContext } from './preferences'
import type { RecordInputProps } from './RecordInput'
import { useInputLabels } from './input-labels'
import { useFieldDisplay } from './field-display'
import { LayoutCommandHost } from './layout-commands'
import { LayoutDraftsContext } from './layout-session'
import { type Screen, useLabels } from './runtime'
import { fieldVisible, type Schema } from './schema'
import { draftBranch, mergeNodes, type DraftContext, type MemberEdits, type MemberPatch } from './useMemberCreation'
import { useTaskHeader } from './useTaskHeader'

type Props = Screen & {
  choices: { key: string; label: string }[]
  select: (key: string, edits: MemberEdits) => void
  initialEdits?: MemberEdits
  child: RecordProjection
  modal: boolean
  owner: RecordProjection
  ownerSchema: Schema
  ownerDraft: boolean
  inverse?: string
  context?: DraftContext
  binding: MemberBinding
  inputs?: readonly DraftNode[]
  projections?: readonly RecordProjection[]
  initialName?: string
  title: string
  submitLabel: string
  disabled?: boolean
  stale: boolean
  error: Error | null
  issues: RecordRequestError['issues']
  close: () => void
  submit: (edits: MemberEdits) => void
  onOpen?: RecordInputProps['onOpen']
}

type Draft = z.infer<typeof recordDraft>

// A graph node is not a saved record or a draft root. Use a private draft for
// defaults, rules and candidate queries only. The source owns the only save.
function previewDraft(object: string, csrfToken: string) {
  const path = 'records/' + object + '/drafts'
  const idempotencyKey = crypto.randomUUID()
  let current: Draft | undefined
  let uncertain = false
  let queue = Promise.resolve()
  async function reconcile() {
    if (!uncertain || !current) return
    current = recordDraft.extend({ id: z.literal(current.id) }).parse(await request(path + '/' + current.id, { method: 'GET' }))
    uncertain = false
  }
  function sync(values: RecordValues, graph: (id: string) => DraftNode[], fields: string) {
    const job = queue.then(async () => {
      await reconcile()
      const query = fields ? '?' + new URLSearchParams({ relatedFields: fields }) : ''
      current ??= recordDraft.parse(await request(path + query, { method: 'POST', csrfToken, idempotencyKey }))
      const related = graph(current.id)
      const removeRelated = current.related?.filter(item => !related.some(node => node.id === item.id)).map(item => item.id)
      const update = Object.keys(values).length || related.length || removeRelated?.length
      if (update || fields) {
        const url = path + '/' + current.id + query
        const options = update ? { method: 'PATCH' as const, csrfToken, body: { revision: current.revision, values,
          related: related.length ? related : undefined, removeRelated: removeRelated?.length ? removeRelated : undefined } }
          : { method: 'GET' as const }
        current = recordDraft.extend({ id: z.literal(current.id) }).parse(await request(url, options))
      }
      return current
    })
    queue = job.then(() => {}, error => { uncertain = !(error instanceof RecordRequestError) || recordNeedsReload(error) })
    return job
  }
  function close() {
    void queue.then(async () => {
      await reconcile()
      if (current) await request(path + '/' + current.id + '?revision=' + current.revision, { method: 'DELETE', csrfToken })
    }).catch(() => { /* An unreachable private draft expires on the server. */ })
  }
  return { sync, close, snapshot: () => current }
}

function initialValues({ schema, initialName }: Props): RecordValues {
  const title = schema.titleField && schema.fields[schema.titleField]
  const key = title && title.attributes.find(attr => attr.role === 'value')?.key
  if (key && title && title.create && !title.multiple && fieldVisible(title, 'create') &&
    (title.component ?? title.type) === 'short_text' && initialName?.trim()) return { [key]: initialName.trim() }
  return {}
}

// Only the published pair identifies the reverse field. Two relations to
// the same object can represent completely different roles.
function sourceLink({ schema, owner, inverse }: Props, name: string) {
  const field = inverse && schema.fields[inverse]
  if (!inverse || !field || !field.targets?.includes(owner.object)) return
  const values: RecordValues = {}
  if (field.relation === 'many' || field.relation === 'parents') {
    const member = { id: owner.id, ...field.relation === 'parents' && { parentType: owner.object } }
    values[inverse] = [member]
    return { field, key: inverse, values, show(row: RecordProjection) {
      const current = row.values[inverse]
      const others = Array.isArray(current) ? current.filter(item =>
        item && typeof item === 'object' && !Array.isArray(item) && item.id !== owner.id) : []
      row.values[inverse] = [{ ...member, name, canOpen: true }, ...others]
    } }
  }
  if (field.relation !== 'one' && field.relation !== 'parent') return
  const binding = relationBinding(inverse, { ...field, relation: field.relation })
  if (!binding.id || binding.parent && !binding.type) return
  values[binding.id] = owner.id
  if (binding.type) values[binding.type] = owner.object
  return { field, key: inverse, values, show(row: RecordProjection) {
    Object.assign(row.values, values)
    if (binding.name) row.values[binding.name] = name
    row.relationAccess = { [inverse]: { canOpen: true } }
  } }
}

// The private preview uses its own root ID. Rebind only the selected edge,
// preserving the position of an existing member and all sibling assignments.
function surroundingNodes(props: Props, id: string) {
  const { context, binding, child, owner, ownerSchema } = props
  if (!context) return []
  const target = 'members' in binding ? { ...binding, members: binding.members.map(member =>
    member.id === child.id ? { ...member, id } : member) } : binding
  const patch = linkedMemberPatch(target, { object: child.object, id, values: {} })
  const values = { ...context.values, ...patch.values }
  const siblings = draftBranch(ownerSchema, values, props.inputs?.filter(node => node.id !== child.id) ?? [])
  return mergeNodes(context.surrounding, [{ object: owner.object, id: owner.id, values }, ...siblings])
}

export default function MemberCard(props: Props) {
  const { i18n } = useLabels(props.dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const size = useCardSize()
  const { cardWidth } = useContext(PreferencesContext)
  const width = props.modal ? initialCardLayout.width : cardWidth ?? initialCardLayout.width
  const layout = { ...initialCardLayout, modal: props.modal, width }
  return <FieldSet usage="card" locale={locale}>
    <CreationFrame label={props.title} resizeLabel={frameLabels[locale]('resizeCard')} layout={layout} size={size}>
      <MemberForm key={props.child.id} {...props} layout={layout} locale={locale} />
    </CreationFrame>
  </FieldSet>
}

function MemberForm(props: Props & { layout: CardLayout; locale: keyof typeof frameLabels }) {
  const { schema, child, owner, ownerSchema, dark, csrfToken, stale, disabled, close, layout, locale } = props
  const { t, primary, action, problem } = useLabels(dark)
  const labels = frameLabels[locale]
  const input = useInputLabels(locale)
  const source = useCardLayoutSource({ schema, csrfToken, id: child.id, draft: true, editing: false })
  const display = useFieldDisplay()
  const title = ownerSchema.titleField
  const ownerName = title && ownerSchema.fields[title] && owner.ruleStates?.[title]?.visible !== false &&
    display(ownerSchema.fields[title], owner.values, title)
  const link = sourceLink(props, ownerName || t('new'))
  const [edits, setEdits] = useState<MemberEdits>(() => props.initialEdits ?? { values: initialValues(props), related: [] })
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const [publishing, setPublishing] = useState(false)
  const [fields, setFields] = useState('')
  const [preview] = useState(() => previewDraft(schema.object, csrfToken))
  const [accepted, accept] = useState<{ draft: Draft; edits?: MemberEdits }>()
  const [failure, fail] = useState<unknown>()
  const [attempt, retry] = useState(0)
  const [initial] = useState(() => props.inputs?.find(node => node.id === child.id)?.values)
  const [descendants] = useState(() => draftBranch(schema, initial ?? {}, props.inputs?.filter(node => node.id !== child.id) ?? []))
  const inputs = draftBranch(schema, { ...initial, ...edits.values }, mergeNodes(descendants, edits.related))
  useEffect(() => () => preview.close(), [preview])
  useEffect(() => {
    let active = true
    const timer = setTimeout(() => {
      // The owner assignment establishes both ends for a draft pair.
      const values = { ...initial, ...edits.values }
      if (link && !props.ownerDraft && link.field.create) {
        for (const [key, value] of Object.entries(link.values)) values[key] ??= value
      }
      const members = link && values[link.key]
      if (link && props.ownerDraft && Array.isArray(members)) {
        values[link.key] = members.filter(item => !item || typeof item !== 'object' || Array.isArray(item) || item.id !== owner.id)
      }
      void preview.sync(values, id => mergeNodes(surroundingNodes(props, id), inputs), fields).then(draft => {
        if (active) { accept({ draft, edits }); fail(undefined) }
      }, error => {
        if (!active) return
        // A rejected first patch (for example an invalid suggested title)
        // must leave the opened form available for corrections.
        const draft = preview.snapshot()
        if (draft) accept({ draft })
        fail(error)
      })
    }, accepted ? 160 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [edits, fields, attempt, preview])
  const server = accepted?.draft
  const defaults = { ...server?.preview?.find(item => item.object === schema.object && item.id === server.id)?.values }
  // Generated IDs and numbers belong to a specific draft root. Only the
  // source graph can provide the reservation for this child.
  for (const field of Object.values(schema.fields)) {
    if (field.type === 'auto_number' || field.type === 'uuid') {
      for (const attribute of field.attributes) delete defaults[attribute.key]
    }
  }
  const rules = useMemo(() => cardRules(schema, true), [schema])
  const row: RecordProjection = rules.project({ ...child, values: { ...child.values, ...defaults, ...server?.values, ...initial, ...edits.values },
    ruleStates: server?.ruleStates ?? child.ruleStates, relatedValues: server?.relatedValues })
  link?.show(row)

  function change(values: RecordValues, patch?: MemberPatch) {
    setEdits(previous => {
      const next = { ...previous.values, ...values }
      if (!previous.related.length && !patch) return { ...previous, values: next }
      const updated = mergeNodes(previous.related, patch?.related ?? [])
      const reachable = draftBranch(schema, { ...initial, ...next }, mergeNodes(descendants, updated))
      const linked = new Set(reachable.map(node => node.id))
      return { values: next, related: updated.filter(node => linked.has(node.id)) }
    })
  }
  const busy = !!disabled || publishing
  const timing = useTaskHeader({ schema, row, dark, csrfToken, draft: true, locale, grants: [], disabled: busy,
    pending: busy, onChange: change, refresh: () => retry(previous => previous + 1) })
  const error = props.error ?? failure
  // The preview contains surrounding nodes too. An incompatible sibling
  // must not prevent this member from repairing its own selection.
  const linkIssues = server?.issues?.filter(issue => issue.code === 'relation_filtered' && issue.id === server.id) ?? []
  const issues = (error instanceof RecordRequestError ? error.issues :
    [...props.issues.filter(issue => issue.code !== 'relation_filtered' || issue.id !== child.id), ...linkIssues])
    .map(issue => server && issue.id === server.id ? { ...issue, id: child.id } : issue)
  const related = new Map(props.projections?.map(node => [node.id, node]))
  for (const node of server ? draftMembers(server) : []) related.set(node.id, node)
  for (const node of edits.related) related.set(node.id, { ...node, values: { ...related.get(node.id)?.values, ...node.values } })
  const ready = !!server && !!source.current.data
  return <>
    <CreationHeader close={() => { if (!busy) close() }} header={
      <CardHeader nested layout={layout} dark={dark} locale={locale} t={labels} task={timing.task}
        close={busy ? undefined : close} closeLabel={t('close')} disableZoom={busy}
        zoomLabels={{ expand: t('expand'), collapse: t('collapse') }}
        actions={<>
          {props.choices.length > 1 && <RelationObjectSelect concrete value={schema.object} appearance={action}
            config={{ locale, objectLabel: input.t('objectType'), allLabel: input.t('allObjects'),
              objects: props.choices.map(choice => ({ ...choice, palette: 'sky' })) }}
            {...busy || stale ? { locked: true } : { onChange: key => props.select(key, edits) }} />}
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} disabled={busy} onClick={close} />
          <ButtonControl appearance={primary} label={props.submitLabel} onClick={() => props.submit(edits)}
            disabled={!ready || stale || busy || linkIssues.length > 0 || Object.values(invalid).some(Boolean)} />
        </>} />
    } />
    {props.ownerDraft && <p className="px-3 text-sm text-muted">{t('memberDraftHint')}</p>}
    {timing.feedback}
    {(stale || !!error) && <Alert tone="error" dark={dark} title={error ? problem(error) : t('conflict')}
      description={issues.map(issue => describeIssue(issue, feedbackLabels(locale))).join(' ')} />}
    {!!failure && <ButtonControl appearance={action} label={t('retry')} onClick={() => retry(previous => previous + 1)} />}
    {!server && !failure && <ShellLoading>{t('loading')}</ShellLoading>}
    {server && <div className="relative flex min-h-0 flex-1 flex-col" inert={busy}>
      <LayoutCommandHost.Provider value="covered">
        <LayoutDraftsContext.Provider value={undefined}>
          <CardLayoutContent schema={schema} source={source} dark={dark} csrfToken={csrfToken} row={row}
            revision={server.revision} issues={issues} timingFields={timing.fields}
            member={{ source: { object: schema.object, id: server.id, draftRevision: server.revision },
              pending: accepted?.edits !== edits || !!failure, owner, inverse: link?.key }}
            draftContext={{ values: { ...initial, ...edits.values }, surrounding: surroundingNodes(props, child.id),
              limit: (props.context?.limit ?? 127) - 1 - (props.inputs?.length ?? 0) + descendants.length + (initial ? 1 : 0) }}
            relatedInputs={inputs} relatedDrafts={[...related.values()]}
            onPatchMember={async patch => change(patch.values, patch)}
            onRelatedFieldsChange={setFields} onChange={change} onOpen={props.onOpen}
            onInvalid={(key, message) => setInvalid(previous => ({ ...previous, [key]: message }))}
            admin={false} editing={false} configure={() => {}} writable={false} disabled={busy || stale} publishing={setPublishing} />
        </LayoutDraftsContext.Provider>
      </LayoutCommandHost.Provider>
    </div>}
  </>
}
