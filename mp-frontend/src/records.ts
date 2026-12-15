import { hashKey } from '@tanstack/react-query'
import { z } from 'zod'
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
  warnings: z.array(issue).optional(),
  ruleStates: z.record(z.string(), z.object({
    visible: z.boolean().optional(), required: z.boolean().optional(), editable: z.boolean().optional(),
    optionKeys: z.array(z.string()).optional(),
  })).optional(),
  relationAccess: z.record(z.string(), recordImages.extend({ canOpen: z.boolean() })).optional(),
})
export type RecordRow = z.infer<typeof recordRow>
export type RecordProjection = Omit<RecordRow, 'version'> & { object: string }

const problem = z.object({
  error: z.string(), issues: z.array(issue).optional(), action: z.string().optional(), current: recordRow.optional(),
  issue: z.object({ node: z.string().optional(), input: z.string() }).optional(),
})

export class RecordRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly issues: z.infer<typeof issue>[] = [],
    readonly current?: RecordRow,
    readonly action?: string,
    readonly workflowIssue?: { node?: string; input: string },
  ) {
    super('Record request failed')
  }
}

class UnconfirmedWrite extends Error {}

export function recordNeedsReload(reason: unknown) {
  if (reason instanceof UnconfirmedWrite) return true
  return reason instanceof RecordRequestError && (reason.status >= 500 || [401, 403, 404, 408, 409].includes(reason.status))
}

type ImageOptions = { includeAvatar?: boolean; includeCover?: boolean }

type PageQuery = ImageOptions & {
  fields?: readonly string[]
  relatedFields?: readonly string[]
  limit?: number
  cursor?: string
  search?: string
  includeTotal?: boolean
  source?: { object: string; id: string; draftRevision?: number }
  candidateField?: string
}

export const page = z.object({
  items: z.array(recordRow),
  nextCursor: z.string().optional(),
  total: z.int().nonnegative().optional(),
})
const results = z.object({
  items: z.array(z.object({ object: record.shape.object, row: recordRow })),
})

type RequestOptions =
  | { method: 'GET' }
  | { method: 'PATCH'; body: object; rawJSON?: never; csrfToken: string; idempotencyKey?: string }
  | { method: 'POST' | 'PUT' | 'DELETE'; body?: object; rawJSON?: never; csrfToken: string; idempotencyKey?: string }
  | { method: 'POST'; body: Blob; contentType: 'application/zip'; rawJSON?: never; csrfToken: string; idempotencyKey?: never }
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
    throw new RecordRequestError(response.status, data?.error, data?.issues, data?.current, data?.action, data?.issue)
  }
  return response
}

const relationKey = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)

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
export const taskPage = offsetPage.extend({ items: recordRow.array(), unseen: record.shape.id.array().optional() })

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

export async function queryCardTasks(root: CardSource, query: OffsetQuery, signal?: AbortSignal) {
  const id = record.shape.id.parse(root.id)
  const scope = root.object === 'Task' ? { scope: 'children', id } : { scope: 'context', object: record.shape.object.parse(root.object), id }
  const response = await request('tasks/query', {
    method: 'POST', body: { ...scope, ...query }, csrfToken: root.csrfToken,
  }, signal)
  return taskPage.parse(response)
}

export async function searchRecords(
  query: ImageOptions & { search: string; limit?: number }, csrfToken: string, signal?: AbortSignal,
) {
  const result = results.parse(await request('search', { method: 'POST', body: query, csrfToken }, signal))
  return result.items.map(({ object, row }) => ({ ...row, object }))
}

const memberChange = z.object({ object: record.shape.object, id: record.shape.id, add: z.boolean() })
export type MemberChange = z.infer<typeof memberChange>

const membershipChanges = memberChange.array().max(2048).refine(
  changes => new Set(changes.map(member => member.id)).size === changes.length,
)

// Share one patcher across all fields of the loaded record. Each field supplies
// only its writable attributes, including explicit nulls for a cleared value.
export function createRecordPatcher(source: z.infer<typeof record>, signal?: AbortSignal) {
  const { object, id, csrfToken, version: initialVersion } = record.parse(source)
  const acknowledgement = recordRow.extend({ id: z.literal(id) })
  const path = `records/${object}/${id}`
  let currentVersion = initialVersion
  let live: RecordRow | undefined
  let pending: Promise<(RecordRow & { object: string }) | undefined> = Promise.resolve(undefined)
  let pendingKey: string | undefined
  let paused: Promise<void> | undefined
  let resume: (() => void) | undefined

  function setPaused(value: boolean) {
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
  }

  function enqueue(method: 'PATCH' | 'POST', url: string, changes: object, unchanged?: (row: RecordProjection) => boolean, expectedVersion?: number) {
    // Only collapse adjacent pending duplicates. A → B → A is a real revert.
    const key = hashKey([method, url, changes, expectedVersion])
    if (key === pendingKey) return pending
    pendingKey = key

    async function send() {
      // An earlier write may finish during reconnect. Recheck the field on
      // the replacement snapshot before dispatching any queued edits.
      while (paused && !signal?.aborted) await paused
      signal?.throwIfAborted()
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) throw new RecordRequestError(409)
      if (live && unchanged && !unchanged({ ...live, object })) throw new RecordRequestError(409)
      // Capture values at submission but use the version at the head of the queue.
      const body = { version: currentVersion, ...changes }
      const idempotencyKey = crypto.randomUUID()
      try {
        const response = await request(url, { method, body, csrfToken, idempotencyKey }, signal)
        signal?.throwIfAborted()
        const saved = acknowledgement.parse(response)
        // Related names, visibility and thumbnails may change without bumping the
        // root version. Keep the whole live projection, never mix the two rows.
        if (live && live.version >= saved.version) {
          // A socket omits detail diagnostics. Carry the corresponding write's
          // warnings only while both responses still refer to the same version.
          if (live.version === saved.version) return { ...live, object, warnings: saved.warnings }
          return { ...live, object }
        }
        if (saved.version < currentVersion) throw new Error('Outdated record acknowledgement')
        currentVersion = saved.version
        live = undefined
        return { ...saved, object }
      } catch (error) {
        if (error instanceof RecordRequestError || signal?.aborted) throw error
        throw new UnconfirmedWrite('Refresh the record before continuing', { cause: error })
      }
    }

    const queued = pending.then(send, error => {
      if (recordNeedsReload(error)) throw error
      return send()
    }).finally(() => {
      if (pending === queued) pendingKey = undefined
    })
    pending = queued
    return queued
  }

  async function patch(changes: RecordValues, unchanged?: (row: RecordProjection) => boolean) {
    const values = attributes.parse(changes)
    if (!Object.keys(values).length) return
    return enqueue('PATCH', path, { values }, unchanged)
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
    return enqueue('POST', `${path}/relations/${relation}/delta`, { add, remove })
  }

  // The graph endpoint replaces the link set. Unlike a membership delta this
  // command is safe only with the complete membership at the observed version.
  async function createMember(field: string, expectedVersion: number, members: { id: string; parentType?: string }[],
    child: { object: string; id: string; values: RecordValues }, polymorphic: boolean) {
    const link = { id: record.shape.id, ...(polymorphic && { parentType: record.shape.object }) }
    const values = { [relationKey.parse(field)]: z.object(link).array().parse([...members, { id: child.id, parentType: child.object }]) }
    const related = [record.pick({ object: true, id: true }).extend({ values: attributes }).parse(child)]
    return enqueue('PATCH', path, { values, related }, undefined, expectedVersion)
  }

  return Object.assign(patch, { changeMembers, createMember, observe, observeVersion, setPaused })
}
