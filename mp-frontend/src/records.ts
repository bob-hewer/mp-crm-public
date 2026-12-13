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
const issue = z.object({
  code: z.string(), object: z.string().optional(), id: z.string().optional(),
  field: z.string().optional(), attribute: z.string().optional(), path: z.string().optional(),
  params: attributes.optional(),
})
const problem = z.object({ error: z.string(), issues: z.array(issue).optional() })

export type RecordValues = z.infer<typeof attributes>
export const recordRow = recordImages.extend({
  id: record.shape.id,
  version,
  values: attributes,
  relationAccess: z.record(z.string(), recordImages.extend({ canOpen: z.boolean() })).optional(),
})
export type RecordProjection = Omit<z.infer<typeof recordRow>, 'version'> & { object: string }

export class RecordRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly issues: z.infer<typeof issue>[] = [],
  ) {
    super('Record request failed')
  }
}

type ImageOptions = { includeAvatar?: boolean; includeCover?: boolean }

type PageQuery = ImageOptions & {
  fields?: readonly string[]
  limit?: number
  cursor?: string
  search?: string
  includeTotal?: boolean
  source?: { object: string; id: string; draftRevision?: number }
  candidateField?: string
}

const page = z.object({
  items: z.array(recordRow),
  nextCursor: z.string().optional(),
  total: z.int().nonnegative().optional(),
})
const results = z.object({
  items: z.array(z.object({ object: record.shape.object, row: recordRow })),
})

async function request(path: string, method: 'POST' | 'PATCH', body: object, csrfToken: string, signal?: AbortSignal) {
  const response = await fetch('/api/web/' + path, {
    method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const { data } = problem.safeParse(await response.json().catch(() => null))
    throw new RecordRequestError(response.status, data?.error, data?.issues)
  }
  return response.json()
}

// Preserve the source object for later thumbnail requests through a relation.
export async function queryRecords(object: string, query: PageQuery, csrfToken: string, signal?: AbortSignal) {
  const path = 'records/' + record.shape.object.parse(object) + '/query'
  const result = page.parse(await request(path, 'POST', query, csrfToken, signal))
  return { ...result, items: result.items.map(row => ({ ...row, object })) }
}

export async function searchRecords(
  query: ImageOptions & { search: string; limit?: number }, csrfToken: string, signal?: AbortSignal,
) {
  const result = results.parse(await request('search', 'POST', query, csrfToken, signal))
  return result.items.map(({ object, row }) => ({ ...row, object }))
}

// Share one patcher across all fields of the loaded record. Each field supplies
// only its writable attributes, including explicit nulls for a cleared value.
export function createRecordPatcher(source: z.infer<typeof record>) {
  const { object, id, csrfToken, version: initialVersion } = record.parse(source)
  const acknowledgement = recordRow.extend({ id: z.literal(id) })
  let currentVersion = initialVersion
  let pending: Promise<unknown> = Promise.resolve()

  return async (changes: RecordValues): Promise<RecordProjection | undefined> => {
    // Capture the edit now, but read its version only when it reaches the queue head.
    const values = attributes.parse(changes)
    if (!Object.keys(values).length) return

    async function send() {
      const body = { version: currentVersion, values }
      const saved = acknowledgement.parse(await request(`records/${object}/${id}`, 'PATCH', body, csrfToken))
      currentVersion = saved.version
      return { ...saved, object }
    }

    const queued = pending.then(send, error => {
      // A stale version requires a fresh snapshot. Other failed edits leave the
      // version untouched and do not prevent a separate correction.
      if (error instanceof RecordRequestError && error.status === 409) throw error
      return send()
    })
    pending = queued
    return queued
  }
}
