import { compareEdit, EditCancelled, type ChooseEdit } from './compare-edit'
import { diagnosticEvent, reportDiagnostic, type DiagnosticEvent } from './diagnostics'
import { hashKey } from '@tanstack/react-query'
import { z } from 'zod'
import { beginWrite } from './record-writes'
import { recordImages } from './record-images'

const version = z.int().positive()
const record = z.object({
  object: z.string().regex(/^[A-Z][A-Za-z0-9]{0,127}$/),
  id: z.guid().lowercase().refine(id => id !== '00000000-0000-0000-0000-000000000000'),
  version,
  csrfToken: z.string().min(1),
})
const attributes = z.record(z.string(), z.json())
const target = z.object({ object: z.string().optional(), id: z.string().optional(), field: z.string().optional() })
export const issue = target.extend({
  code: z.string(), severity: z.string().optional(), attribute: z.string().optional(), path: z.string().optional(),
  causedBy: target.extend({ action: z.string().optional() }).array().optional(),
  params: attributes.optional(),
})

export type RecordValues = z.infer<typeof attributes>
export const recordRow = recordImages.extend({
  id: record.shape.id,
  version,
  values: attributes,
  relatedValues: attributes.optional(),
  workflowTask: z.object({ runId: z.guid().optional(), canCancel: z.boolean().optional() }).optional(),
  bookingActions: z.array(z.enum(['update', 'delete'])).optional(),
  bookingRestricted: z.boolean().optional(),
  warnings: z.array(issue).optional(),
  ruleStates: z.record(z.string(), z.object({
    visible: z.boolean().optional(), required: z.boolean().optional(), editable: z.boolean().optional(),
    allowCreateRelation: z.boolean().optional(), optionKeys: z.array(z.string()).optional(), requiresOutcome: z.boolean().optional(),
  })).optional(),
  relationAccess: z.record(z.string(), recordImages.extend({ canOpen: z.boolean() })).optional(),
})
export type RecordRow = z.infer<typeof recordRow>
export type RecordProjection = Omit<RecordRow, 'version'> & { object: string }

const draftRef = record.pick({ object: true, id: true })
const draftNode = draftRef.extend({ values: attributes, version: z.never().optional() })
export const recordDraft = recordRow.pick({ id: true, values: true, ruleStates: true, relatedValues: true }).extend({
  revision: z.int().positive(), issues: issue.array().optional(),
  related: draftNode.array().optional(),
  preview: draftRef.extend({ values: attributes }).array().optional(),
  relatedRuleStates: draftRef.extend({ ruleStates: recordRow.shape.ruleStates }).array().optional(),
})
export type DraftNode = z.infer<typeof draftNode>
export type MemberLink = { id: string; parentType?: string }
export type MemberBinding =
  | { field: string; members: MemberLink[]; polymorphic: boolean }
  | { idKey: string; typeKey?: string }

// Keep computed values and visibility hints in the projection only. A draft
// PATCH sends the user's changed attributes, never this merged snapshot.
export function draftMembers(draft: z.infer<typeof recordDraft>): RecordProjection[] {
  return (draft.related ?? []).map(node => {
    const same = (item: z.infer<typeof draftRef>) => item.id === node.id && item.object === node.object
    return { ...node, values: { ...draft.preview?.find(same)?.values, ...node.values },
      ruleStates: draft.relatedRuleStates?.find(same)?.ruleStates }
  })
}

const problem = z.object({
  diagnostic: diagnosticEvent.optional().catch(undefined),
  error: z.string(), issues: z.array(issue).optional(), action: z.string().optional(), current: recordRow.optional(),
  issue: z.object({ node: z.string().optional(), input: z.string() }).optional(),
})

// Keep the original event for nested messages and correlation. Older field
// consumers expect JSON Pointer paths and record-only causes.
function recordIssues(event?: DiagnosticEvent): z.infer<typeof issue>[] {
  const address = (target: DiagnosticEvent['reasons'][number]['target']) =>
    ({ object: target.objectKey, id: target.id, field: target.path[0] })
  return (event?.reasons ?? []).filter(reason => reason.target.scope === 'record').map(reason => ({
    ...address(reason.target), code: reason.code, severity: reason.severity, attribute: reason.attribute,
    path: reason.target.path.map(key => '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')).join(''),
    params: attributes.safeParse(reason.message.params).data,
    causedBy: reason.causedBy?.filter(cause => cause.target.scope === 'record')
      .map(cause => ({ ...address(cause.target), action: cause.action })),
  }))
}

export class RecordRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly issues: z.infer<typeof issue>[] = [],
    readonly current?: RecordRow,
    readonly action?: string,
    readonly workflowIssue?: { node?: string; input: string },
    readonly diagnostic?: DiagnosticEvent,
  ) {
    super('Record request failed')
  }
}

export class UnconfirmedWrite extends Error {}

export function recordNeedsReload(reason: unknown) {
  if (reason instanceof UnconfirmedWrite) return true
  return reason instanceof RecordRequestError && (reason.status >= 500 || [401, 403, 404, 408, 409].includes(reason.status))
}

type ImageOptions = { includeAvatar?: boolean; includeCover?: boolean }

export type TaskPlacement = {
  listId?: string | null
  parentTaskId?: string | null
  taskTypeId?: string | null
  taskContext?: { object: string; id: string }
}

type PageQuery = ImageOptions & {
  filter?: object
  id?: string
  fields?: readonly string[]
  relatedFields?: readonly string[]
  limit?: number
  cursor?: string
  search?: string
  includeTotal?: boolean
  source?: { object: string; id: string; draftRevision?: number; taskPlacement?: TaskPlacement }
  candidateField?: string
}

export const page = z.object({
  items: z.array(recordRow),
  nextCursor: z.string().optional(),
  total: z.int().nonnegative().optional(),
})
const searchSnippet = z.object({ before: z.string(), match: z.string().min(1), after: z.string() })
export type SearchHit = RecordProjection & { snippet?: z.infer<typeof searchSnippet> }
const results = z.object({
  totals: z.object({ records: z.int().nonnegative(), tasks: z.int().nonnegative() }).optional(),
  items: z.array(z.object({ object: record.shape.object, row: recordRow, snippet: searchSnippet.optional() })),
  nextCursor: z.string().optional(),
})

const searchTable = results.required({ totals: true })
type SearchTerms = { search: string; phone?: string; tag?: never } | { tag: string; search?: never }
export type SearchSnapshot = { records: SearchHit[]; tasks: SearchHit[] }

// A submission is complete or fails as a whole. Never expose a truncated
// result as a complete table, even if its first page would look correct.
export async function searchSnapshot(terms: SearchTerms, csrfToken: string, signal: AbortSignal) {
  const body = { ...terms, group: 'snapshot', includeAvatar: false, includeCover: false }
  const response = await request('search', { method: 'POST', body, csrfToken }, signal)
  const { items, totals } = searchTable.parse(response)
  const snapshot: SearchSnapshot = { records: [], tasks: [] }
  for (const { object, row, snippet } of items) {
    const group = object === 'Task' ? snapshot.tasks : snapshot.records
    group.push({ ...row, object, ...snippet && { snippet } })
  }
  if (snapshot.records.length !== totals.records || snapshot.tasks.length !== totals.tasks) {
    throw new Error('Incomplete search snapshot')
  }
  return snapshot
}

type RequestOptions =
  | { method: 'GET' }
  | { method: 'PATCH'; body: object; rawJSON?: never; csrfToken: string; idempotencyKey?: string; minimalReceipt?: boolean }
  | { method: 'POST' | 'PUT' | 'DELETE'; body?: object; rawJSON?: never; csrfToken: string; idempotencyKey?: string }
  | { method: 'POST'; body: Blob; contentType: 'application/zip' | 'application/json'; rawJSON?: never; csrfToken: string; idempotencyKey?: never }
  | { method: 'POST'; rawJSON: string; body?: never; csrfToken: string; idempotencyKey?: never }

export async function request(path: string, options: RequestOptions, signal?: AbortSignal) {
  const response = await requestRaw(path, options, signal)
  if (response.status !== 204) return response.json()
}

// Configuration packages must retain their exact numeric tokens across installations.
export async function requestRaw(path: string, options: RequestOptions, signal?: AbortSignal) {
  const payload: RequestInit = {}
  if (options.method !== 'GET') {
    payload.headers = { 'X-CSRF-Token': options.csrfToken }
    if (options.method === 'PATCH' && options.minimalReceipt) payload.headers.Prefer = 'return=minimal'
    if (options.idempotencyKey) payload.headers['Idempotency-Key'] = options.idempotencyKey
    if (options.body instanceof Blob) {
      payload.headers['Content-Type'] = 'contentType' in options ? options.contentType : 'application/octet-stream'
      payload.body = options.body
    } else if (options.body instanceof FormData) {
      // The browser supplies the multipart boundary for worksheet uploads.
      payload.body = options.body
    } else if (options.body !== undefined || options.rawJSON !== undefined) {
      payload.headers['Content-Type'] = 'application/json'
      payload.body = options.rawJSON ?? JSON.stringify(options.body)
    }
  }
  const response = await fetch('/api/web/' + path, {
    method: options.method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, ...payload,
  })
  if (!response.ok) {
    const { data } = problem.safeParse(await response.json().catch(() => null))
    if (data?.diagnostic && options.method !== 'GET') reportDiagnostic(options.csrfToken, data.diagnostic)
    throw new RecordRequestError(response.status, data?.error, data?.issues?.length ? data.issues : recordIssues(data?.diagnostic), data?.current, data?.action, data?.issue, data?.diagnostic)
  }
  return response
}

const relationKey = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)

export function linkedMemberPatch(binding: MemberBinding, child: DraftNode, nested: DraftNode[] = []) {
  const related = draftNode.array().max(127).parse([child, ...nested])
  const values: RecordValues = {}
  if ('idKey' in binding) {
    values[relationKey.parse(binding.idKey)] = child.id
    if (binding.typeKey) values[relationKey.parse(binding.typeKey)] = child.object
    return { values, related }
  }
  const { field, members, polymorphic } = binding
  const link = record.pick({ id: true })
  const next = members.some(member => member.id === child.id) ? members : [...members, { id: child.id, parentType: child.object }]
  values[relationKey.parse(field)] = polymorphic ? link.extend({ parentType: record.shape.object }).array().parse(next) : link.array().parse(next)
  return { values, related }
}

type ReadOptions = ImageOptions & (
  | { relation?: never; relatedFields?: readonly string[] }
  | { relation: string; relatedFields?: never }
)

// A relation read returns a projection of its source, even if the target has no visible ID.
export async function getRecord(
  object: string, id: string, options: ReadOptions = {}, signal?: AbortSignal,
) {
  const sourceId = record.shape.id.parse(id)
  let path = 'records/' + record.shape.object.parse(object) + '/' + sourceId
  if (options.relation !== undefined) path += '/relations/' + relationKey.parse(options.relation)
  const query = new URLSearchParams()
  if (options.relatedFields?.length) query.set('relatedFields', options.relatedFields.join(','))
  if (options.includeAvatar !== undefined) query.set('includeAvatar', String(options.includeAvatar))
  if (options.includeCover !== undefined) query.set('includeCover', String(options.includeCover))
  if (query.size) path += '?' + query
  const row = recordRow.extend({ id: z.literal(sourceId) }).parse(await request(path, { method: 'GET' }, signal))
  return { ...row, object }
}

// Preserve the source object for later thumbnail requests through a relation.
export async function queryRecords(object: string, query: PageQuery, csrfToken: string, signal?: AbortSignal) {
  const path = 'records/' + record.shape.object.parse(object) + '/query'
  const result = page.parse(await request(path, { method: 'POST', body: query, csrfToken }, signal))
  return { ...result, items: result.items.map(row => ({ ...row, object })) }
}

// Fetch the editor's projection through the regular permission-aware query.
// Never fall back to a full record or accept another row on a stale selection.
export async function getRecordFields(object: string, id: string, fields: readonly string[], csrfToken: string, signal?: AbortSignal,
  images: ImageOptions & { relatedFields?: readonly string[] } = {}) {
  if (!fields.length && !images.relatedFields?.length) throw new RecordRequestError(403)
  const { items } = await queryRecords(object, {
    id: record.shape.id.parse(id), fields, limit: 1, includeAvatar: false, includeCover: false, ...images,
  }, csrfToken, signal)
  if (items.length !== 1 || items[0].id !== id) throw new RecordRequestError(404)
  return items[0]
}

const offsetPage = z.object({
  nextOffset: z.int().positive().optional(),
  total: z.int().nonnegative().optional(),
})
const fileItem = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['image', 'attachments', 'relation']), field: relationKey, label: z.string().optional() }),
  z.object({ kind: z.literal('comments'), field: z.literal('$comment') }),
  z.object({ kind: z.literal('record'), object: record.shape.object, id: record.shape.id, name: z.string().optional() }),
  z.object({ kind: z.literal('file'), id: record.shape.id, name: z.string(), size: z.int().nonnegative() }),
])
const treePage = offsetPage.extend({ items: fileItem.array(), maxDepth: z.int().nonnegative() })
export const taskPage = offsetPage.extend({
  items: recordRow.array(),
  unseen: record.shape.id.array().optional(),
  treeSections: z.record(record.shape.id, z.boolean()).optional(),
})

export type AttachmentItem = z.infer<typeof fileItem>
type CardSource = Pick<z.infer<typeof record>, 'object' | 'id' | 'csrfToken'>
type OffsetQuery = { limit?: number; offset?: number; includeTotal?: boolean }
type AttachmentQuery = OffsetQuery & (
  | { includeTotal: true; path?: never; field?: never }
  | { includeTotal?: false; path?: readonly { object: string; id: string; field: string }[]; field?: string }
)

// The URL always identifies the root, even for a discussion on a linked record.
export async function queryAttachmentTree(root: CardSource, query: AttachmentQuery, signal?: AbortSignal) {
  const path = 'records/' + record.shape.object.parse(root.object) + '/' + record.shape.id.parse(root.id) + '/attachment-tree'
  const response = await request(path, { method: 'POST', body: query, csrfToken: root.csrfToken }, signal)
  return treePage.parse(response)
}

export async function queryCardTasks(root: CardSource, query: OffsetQuery & { fields?: string[] }, signal?: AbortSignal) {
  const id = record.shape.id.parse(root.id)
  const scope = root.object === 'Task' ? { scope: 'subtree', id } : { scope: 'card', object: record.shape.object.parse(root.object), id }
  const response = await request('tasks/query', {
    method: 'POST', body: { ...scope, ...query }, csrfToken: root.csrfToken,
  }, signal)
  return taskPage.parse(response)
}

type SearchQuery = ImageOptions & { limit?: number } & (
  | { search: string; tag?: never; cursor?: never; group?: never }
  | { tag: string; cursor?: string; search?: never; group?: never }
  | (SearchTerms & {
      group: 'all' | 'records' | 'tasks'; offset?: number; object?: string; cursor?: never
    })
)

export async function searchRecordPage(query: SearchQuery, csrfToken: string, signal?: AbortSignal) {
  const schema = query.group === 'records' || query.group === 'tasks' ? searchTable : results
  const result = schema.parse(await request('search', { method: 'POST', body: query, csrfToken }, signal))
  return { ...result, items: result.items.map(({ object, row, snippet }) => ({ ...row, object, ...snippet && { snippet } })) }
}

export async function searchRecords(
  query: ImageOptions & { search: string; limit?: number }, csrfToken: string, signal?: AbortSignal,
) {
  return (await searchRecordPage(query, csrfToken, signal)).items
}

const memberChange = z.object({ object: record.shape.object, id: record.shape.id, add: z.boolean() })
export type MemberChange = z.infer<typeof memberChange>

const membershipChanges = memberChange.array().max(2048).refine(
  changes => new Set(changes.map(member => member.id)).size === changes.length,
)

type VersionedID = Pick<RecordRow, 'id' | 'version'>
export type Rebooking = { booking: VersionedID; performer: VersionedID }
export type ResolveRebooking = (error: RecordRequestError, task: Pick<RecordRow, 'id' | 'version' | 'values'>) => Promise<Rebooking | undefined>
export class RecordEditCancelled extends Error {}

type FieldEdit = {
  independent?: Record<string, { field: string; label: string }>
  base: RecordValues
  read?: (row: RecordProjection) => RecordValues
  display?: (values: RecordValues, row?: RecordProjection) => string | undefined
  choose: ChooseEdit
  field?: string
  label?: string
}
type Baseline = ((row: RecordProjection) => boolean) | FieldEdit

// Share one patcher across all fields of the loaded record. Each field supplies
// only its writable attributes, including explicit nulls for a cleared value.
export function createRecordPatcher(source: z.infer<typeof record>, signal?: AbortSignal, resolveRebooking?: ResolveRebooking,
  onReceipt?: () => void) {
  const { object, id, csrfToken, version: initialVersion } = record.parse(source)
  const acknowledgement = recordRow.extend({ id: z.literal(id) })
  const path = `records/${object}/${id}`
  let currentVersion = initialVersion
  let live: RecordRow | undefined
  let hasSnapshot = false
  let pending: Promise<(RecordRow & { object: string }) | undefined> = Promise.resolve(undefined)
  let pendingKey: string | undefined
  let paused: Promise<void> | undefined
  let resume: (() => void) | undefined
  let writable = true
  let receiptVersion: number | undefined

  function setPaused(value: boolean, allowed = true) {
    writable = allowed
    if (value && !paused && !signal?.aborted) {
      paused = new Promise<void>(resolve => { resume = resolve })
      signal?.addEventListener('abort', resume!, { once: true })
    } else if (!value && resume) {
      signal?.removeEventListener('abort', resume)
      resume()
      paused = resume = undefined
    }
  }

  function observeVersion(next: number) {
    if (next > currentVersion) {
      currentVersion = version.parse(next)
      live = undefined
    }
  }

  function observe(row: RecordRow) {
    if (row.id !== id || row.version < currentVersion) return
    currentVersion = row.version
    live = row
    hasSnapshot = true
  }

  function comparisonRow(edit: FieldEdit, fields: string[]) {
    if (!live) return
    for (const field of edit.field ? [edit.field] : fields) {
      const rule = live.ruleStates?.[edit.independent?.[field]?.field ?? field]
      if (rule?.visible === false || rule?.editable === false) throw new RecordRequestError(403)
    }
    // A version-only editor can receive just the attributes of its last
    // write. An unrelated field still goes through the server's grant check.
    // Never infer access from an incomplete tuple or a missing snapshot field.
    const values = live.values
    if (!hasSnapshot && fields.every(key => !Object.hasOwn(values, key))) return
    if (fields.some(key => !Object.hasOwn(values, key))) throw new RecordRequestError(403)
    return live
  }

  function enqueue(method: 'PATCH' | 'POST', url: string, changes: object, fields: string[],
    baseline?: Baseline, expectedVersion?: number) {
    const unchanged = typeof baseline === 'function' ? baseline : undefined
    const edit = typeof baseline === 'object' ? baseline : undefined
    // Only collapse adjacent pending duplicates. A → B → A is a real revert.
    const key = hashKey([method, url, changes, expectedVersion])
    if (key === pendingKey) return pending
    const alreadyQueued = pendingKey !== undefined
    pendingKey = key

    let approved: unknown = edit?.base
    const baselineValues = { ...edit?.base }
    let submittedVersion = currentVersion
    async function send() {
      for (;;) {
        try {
          return await attempt()
        } catch (reason) {
          if (!edit || !(reason instanceof RecordRequestError) || reason.status !== 409 ||
              reason.code !== 'record_version_conflict') throw reason
          signal?.throwIfAborted()
          const current = reason.current ?? await getRecord(object, id, {}, signal)
          signal?.throwIfAborted()
          if (current.id !== id || current.version <= submittedVersion || current.version < currentVersion && !live) throw reason
          observe(current)
        }
      }
    }

    async function attempt(): Promise<(RecordRow & { object: string }) | undefined> {
      // An earlier write may finish during reconnect. Recheck the field on
      // the replacement snapshot before dispatching any queued edits.
      while (paused && !signal?.aborted) await paused
      signal?.throwIfAborted()
      if (!writable || currentVersion === receiptVersion) throw new RecordRequestError(403)
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) throw new RecordRequestError(409)
      if (live && unchanged && !unchanged({ ...live, object })) throw new RecordRequestError(409)
      const row = edit && comparisonRow(edit, fields)
      if (row && edit?.independent && 'values' in changes) {
        // A form may submit several independent properties in one patch.
        // Resolve against one revision without publishing a partial edit.
        const values = attributes.parse(changes.values)
        for (const key of Object.keys(values)) {
          const local = values[key]
          const remote = row.values[key]
          const decision = compareEdit(baselineValues[key], local, remote)
          if (decision === 'remote') delete values[key]
          if (decision !== 'conflict') continue
          const answer = await edit.choose({ label: edit.independent[key].label, local, remote })
          if (answer === 'cancel') throw new EditCancelled()
          if (answer === 'remote') delete values[key]
          else baselineValues[key] = remote
          changes = { values }
          fields = Object.keys(values)
          return attempt()
        }
        if (!Object.keys(values).length) return { ...row, object }
        changes = { values }
        fields = Object.keys(values)
      } else if (row && edit && 'values' in changes) {
        const remote = edit.read?.({ ...row, object }) ?? Object.fromEntries(fields.map(key => [key, row.values[key]]))
        const local = attributes.parse(changes.values)
        const choice = compareEdit(approved, local, remote)
        if (choice === 'remote') return { ...row, object }
        if (choice === 'conflict') {
          const mine = edit.display?.(local)
          const current = edit.display?.(remote, { ...row, object })
          // Fall back to explicit attributes when two different values have
          // the same display label, such as links to namesakes.
          const answer = await edit.choose({
            label: edit.label,
            local: mine !== current && mine !== undefined ? mine : local,
            remote: mine !== current && current !== undefined ? current : remote,
          })
          if (answer === 'cancel') throw new EditCancelled()
          // A socket update can arrive during review. Replace only the exact
          // tuple the user saw. Keeping current follows the latest value.
          approved = answer === 'local' ? remote : local
          return attempt()
        }
      }
      // Capture values at submission but use the version at the head of the queue.
      submittedVersion = currentVersion
      const body = { version: currentVersion, ...changes }
      const finish = beginWrite(object, id, body.version, fields)
      let confirmed: RecordRow | undefined
      try {
        const receipt = Symbol()
        async function submit(body: object) {
          const idempotencyKey = crypto.randomUUID()
          const command = { method, body, csrfToken, idempotencyKey }
          try {
            return await request(url, command, signal)
          } catch (error) {
            // Replay only the exact command whose response was lost.
            if (!(error instanceof TypeError) || signal?.aborted) throw error
            try {
              if (method !== 'PATCH') return await request(url, command, signal)
              // A revocation can close the editor before the receipt arrives.
              // Finish this replay, but never apply a projection to a retired session.
              const replay = await requestRaw(url, { ...command, minimalReceipt: true }, onReceipt ? undefined : signal)
              if (replay.status !== 204) return await replay.json()
              if (replay.headers.get('Preference-Applied') === 'return=minimal') return receipt
              throw new Error('Missing receipt marker')
            } catch (cause) {
              // Access to a receipt can be revoked after the first commit.
              throw new UnconfirmedWrite('Unable to confirm the original write', { cause })
            }
          }
        }
        const response = await submit(body).catch(async error => {
          if (!resolveRebooking || object !== 'Task' || method !== 'PATCH' || !('values' in body) ||
            !(error instanceof RecordRequestError) || !error.issues.some(item => item.code === 'task_rebook' && item.id === id)) throw error
          const rebook = await resolveRebooking(error, { id, version: body.version, values: attributes.parse(body.values) })
          if (!rebook) throw new RecordEditCancelled()
          // Keep the original version while the user is choosing a role.
          while (paused && !signal?.aborted) await paused
          signal?.throwIfAborted()
          if (!writable || currentVersion === receiptVersion) throw new RecordRequestError(403)
          if (currentVersion !== body.version || live && unchanged && !unchanged({ ...live, object })) throw new RecordRequestError(409)
          return submit({ ...body, rebook })
        })
        if (response === receipt) {
          // The submitted version is obsolete. Only an authorized live row
          // can supply a new version for subsequent edits.
          receiptVersion = body.version
          onReceipt?.()
          return
        }
        signal?.throwIfAborted()
        const saved = acknowledgement.parse(response)
        confirmed = saved
        // Related names, visibility and thumbnails may change without bumping the
        // root version. Keep the whole live projection, never mix the two rows.
        if (live && live.version >= saved.version) {
          // A socket omits detail diagnostics. Carry the corresponding write's
          // warnings only while both responses still refer to the same version.
          if (live.version === saved.version) return { ...live, object, warnings: saved.warnings }
          return { ...live, object }
        }
        if (saved.version < currentVersion) throw new Error('Outdated record acknowledgement')
        // A successful retry may include another editor's change to a
        // queued field even if no socket event has arrived yet.
        currentVersion = saved.version
        live = saved
        return { ...saved, object }
      } catch (error) {
        if (error instanceof RecordRequestError || error instanceof RecordEditCancelled || signal?.aborted) throw error
        throw new UnconfirmedWrite('Refresh the record before continuing', { cause: error })
      } finally {
        finish(confirmed)
      }
    }

    const queued = pending.then(send, error => {
      if (!alreadyQueued && error instanceof RecordRequestError && error.status === 403) return send()
      if (recordNeedsReload(error)) throw error
      return send()
    }).finally(() => {
      if (pending === queued) pendingKey = undefined
    })
    pending = queued
    return queued
  }

  async function patch(changes: RecordValues, unchanged?: Baseline) {
    const values = attributes.parse(changes)
    if (!Object.keys(values).length) return
    return enqueue('PATCH', path, { values }, Object.keys(values), unchanged)
  }

  async function changeMembers(field: string, changes: readonly MemberChange[]) {
    const relation = relationKey.parse(field)
    const batch = membershipChanges.parse(changes)
    if (!batch.length) return
    const add: Array<{ object: string; id: string }> = []
    const remove: typeof add = []
    for (const member of batch) {
      const targets = member.add ? add : remove
      targets.push({ object: member.object, id: member.id })
    }
    return enqueue('POST', `${path}/relations/${relation}/delta`, { add, remove }, [relation])
  }

  // The graph endpoint replaces the link set. Unlike a membership delta this
  // command is safe only with the complete membership at the observed version.
  async function createMember(expectedVersion: number, patch: ReturnType<typeof linkedMemberPatch>) {
    return enqueue('PATCH', path, patch, Object.keys(patch.values), undefined, expectedVersion)
  }

  function keepBookingBacklog(expectedVersion: number, changes: RecordValues) {
    if (object !== 'Task') throw new RecordRequestError(400)
    return enqueue('PATCH', path, { values: attributes.parse(changes), bookingBacklog: true }, Object.keys(changes), undefined, expectedVersion)
  }

  return Object.assign(patch, { changeMembers, createMember, keepBookingBacklog, observe, observeVersion, setPaused })
}
