import { z } from 'zod'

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
const projection = z.object({
  values: attributes,
  relationAccess: z.record(z.string(), z.object({ canOpen: z.boolean() })).optional(),
})
export type RecordProjection = z.infer<typeof projection>

export class RecordRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly issues: z.infer<typeof issue>[] = [],
  ) {
    super('Record request failed')
  }
}

// Share one patcher across all fields of the loaded record. Each field supplies
// only its writable attributes, including explicit nulls for a cleared value.
export function createRecordPatcher(source: z.infer<typeof record>) {
  const { object, id, csrfToken, version: initialVersion } = record.parse(source)
  const acknowledgement = projection.extend({ id: z.literal(id), version })
  let currentVersion = initialVersion
  let pending: Promise<unknown> = Promise.resolve()

  return async (changes: RecordValues): Promise<RecordProjection | undefined> => {
    // Capture the edit now, but read its version only when it reaches the queue head.
    const values = attributes.parse(changes)
    if (!Object.keys(values).length) return

    async function send() {
      const response = await fetch(`/api/web/records/${object}/${id}`, {
        method: 'PATCH', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ version: currentVersion, values }),
      })
      if (!response.ok) {
        const { data } = problem.safeParse(await response.json().catch(() => null))
        throw new RecordRequestError(response.status, data?.error, data?.issues)
      }
      const saved = acknowledgement.parse(await response.json())
      currentVersion = saved.version
      return saved
    }

    const request = pending.then(send, error => {
      // A stale version requires a fresh snapshot. Other failed edits leave the
      // version untouched and do not prevent a separate correction.
      if (error instanceof RecordRequestError && error.status === 409) throw error
      return send()
    })
    pending = request
    return request
  }
}
