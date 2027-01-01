import { afterEach, expect, it, vi } from 'vitest'
import {
  createRecordPatcher, draftMembers, getRecord, linkedMemberPatch, queryAttachmentTree, queryCardTasks, queryRecords,
  recordDraft, recordNeedsReload, RecordRequestError, request, requestRaw, searchRecords, UnconfirmedWrite,
} from './records'

const record = {
  object: 'Project', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', version: 3, csrfToken: 'session-csrf',
}
const path = '/api/web/records/Project/' + record.id
const saved = (version: number) => Response.json({ id: record.id, version, values: {} })

afterEach(() => { vi.unstubAllGlobals() })

it('preserves numeric tokens in configuration exports and imported request bodies', async () => {
  const rawJSON = '{"value":1234567890123456789.0123400}'
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(rawJSON))
    .mockResolvedValueOnce(Response.json({ revision: 'v1' }))
    .mockResolvedValueOnce(Response.json({ error: 'invalid_import' }, { status: 400 }))
  vi.stubGlobal('fetch', fetch)
  const options = { method: 'POST', csrfToken: 'token' } as const
  const file = await requestRaw('admin/configuration/export', { ...options, body: { objects: ['Order'] } })
  expect(await file.text()).toBe(rawJSON)
  const value = await request('admin/configuration/preview', { ...options, rawJSON })
  expect(value).toEqual({ revision: 'v1' })
  expect(fetch.mock.calls[1][1]).toMatchObject({
    body: rawJSON, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'token' },
  })
  await expect(requestRaw('admin/configuration/apply', { ...options, rawJSON })).rejects.toMatchObject({ status: 400 })
})

it('retains the input and node identified by workflow publication errors', async () => {
  const issue = { node: 'waitForReview', input: 'seconds' }
  vi.stubGlobal('fetch', async () => Response.json({ error: 'invalid_record', issue }, { status: 400 }))
  await expect(request('admin/workflows/review/publish', {
    method: 'POST', body: { revision: 1, active: true }, csrfToken: 'token',
  })).rejects.toMatchObject({ status: 400, workflowIssue: issue })
})

it('sends a replacement or an empty delete and accepts a no-content response', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  await expect(request('views/v', { method: 'PUT', body: { name: 'A' }, csrfToken: 'token' })).resolves.toBeUndefined()
  await expect(request('views/v', { method: 'DELETE', csrfToken: 'token' })).resolves.toBeUndefined()
  await expect(request('records/Order/drafts', { method: 'POST', csrfToken: 'token' })).resolves.toBeUndefined()
  expect(fetch.mock.calls[0][1].body).toBe('{"name":"A"}')
  expect(fetch.mock.calls[1][1].headers).toEqual({ 'X-CSRF-Token': 'token' })
  expect(fetch.mock.calls[1][1].body).toBeUndefined()
  expect(fetch.mock.calls[2][1].body).toBeUndefined()
})

it('disposes of a paused queue on unmount without sending stale writes', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const scope = new AbortController()
  const patch = createRecordPatcher(record, scope.signal)
  patch.setPaused(true)
  const edit = patch({ name: 'West' })
  await Promise.resolve()
  scope.abort()
  await expect(edit).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).not.toHaveBeenCalled()
})

it('rechecks the queued field on reconnect before using the replacement version', async () => {
  let release!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = patch({ ownerId: null })
  const next = patch({ name: 'West' }, row => row.values.name === 'East')
  await Promise.resolve()
  patch.setPaused(true)
  release(saved(4))
  await first
  expect(fetch).toHaveBeenCalledOnce()
  patch.observe({ id: record.id, version: 5, values: { name: 'North' } })
  patch.setPaused(false)
  await expect(next).rejects.toMatchObject({ status: 409 })
  expect(fetch).toHaveBeenCalledOnce()
})

it('keeps thumbnails separate from projected attributes in collection queries and global search', async () => {
  const thumbnail = { id: '1ab9f7fe-b1a3-4f98-8577-595e578efe31', width: 128, height: 96 }
  const row = { id: record.id, version: 3, values: { avatar: 'ordinary field' } }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [{ ...row, avatar: thumbnail }], total: 1 }))
    .mockResolvedValueOnce(Response.json({ items: [{ object: 'Project', row: { ...row, cover: thumbnail } }] }))
  vi.stubGlobal('fetch', fetch)
  const page = await queryRecords('Project', { fields: [], includeTotal: true }, record.csrfToken)
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/web/records/Project/query', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ fields: [], includeTotal: true }),
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': record.csrfToken },
  }))
  expect(page).toEqual({ items: [{ ...row, object: 'Project', avatar: thumbnail }], total: 1 })
  const options = { search: 'North', includeAvatar: false, includeCover: true }
  expect(await searchRecords(options, record.csrfToken)).toEqual([{ ...row, object: 'Project', cover: thumbnail }])
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/web/search', expect.objectContaining({
    method: 'POST', body: JSON.stringify(options),
  }))
})

it('reads previews from a saved source or a single relation with explicit image options', async () => {
  const avatar = { id: '1ab9f7fe-b1a3-4f98-8577-595e578efe31', width: 128, height: 96 }
  const row = { id: record.id, version: 3, values: { ownerName: 'Alex' } }
  const access = { owner: { canOpen: false, avatar } }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...row, avatar }))
    .mockResolvedValueOnce(Response.json({ ...row, relationAccess: access }))
  vi.stubGlobal('fetch', fetch)
  expect(await getRecord(record.object, record.id)).toEqual({ ...row, object: 'Project', avatar })
  expect(fetch).toHaveBeenNthCalledWith(1, path, expect.objectContaining({ method: 'GET', credentials: 'same-origin' }))
  const options = { relation: 'owner', includeAvatar: true, includeCover: false }
  expect(await getRecord(record.object, record.id, options)).toEqual({ ...row, object: 'Project', relationAccess: access })
  expect(fetch).toHaveBeenNthCalledWith(2, path + '/relations/owner?includeAvatar=true&includeCover=false',
    expect.objectContaining({ method: 'GET' }))
  expect(fetch.mock.calls[1][1]).not.toHaveProperty('body')
})

it('serializes field snapshots against the last acknowledged version for this record', async () => {
  let acknowledge!: (response: Response) => void
  const first = new Promise<Response>(resolve => { acknowledge = resolve })
  const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(saved(12))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const name = patch({ name: 'North' })
  const values = { ownerId: null, amountValue: '10.00', amountCurrency: 'EUR' }
  const assignment = patch(values)
  values.amountValue = '20.00'
  await Promise.resolve()
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({
    method: 'PATCH', credentials: 'same-origin', redirect: 'error',
    headers: { 'Idempotency-Key': expect.any(String), 'Content-Type': 'application/json', 'X-CSRF-Token': record.csrfToken },
    body: JSON.stringify({ version: 3, values: { name: 'North' } }),
  }))
  acknowledge(saved(11))
  await Promise.all([name, assignment])
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({
    body: JSON.stringify({ version: 11, values: { ownerId: null, amountValue: '10.00', amountCurrency: 'EUR' } }),
  }))
})

it('reports a rejected value and allows a correction with the unchanged version', async () => {
  const issues = [{ object: record.object, field: 'name', code: 'min_length', severity: 'error',
    params: { minLength: 3 }, causedBy: [{ object: record.object, id: record.id, field: 'name', action: 'update' }] }]
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'invalid_record', action: 'update', issues }, { status: 400 }))
    .mockResolvedValueOnce(saved(4))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await expect(patch({ name: 'X' })).rejects.toMatchObject({ status: 400, code: 'invalid_record', action: 'update', issues })
  await patch({ name: 'Corrected' })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({
    body: JSON.stringify({ version: 3, values: { name: 'Corrected' } }),
  }))
})

it('requires a fresh record after a version conflict and never replays pending edits', async () => {
  const current = { id: record.id, version: 9, values: { name: 'Remote' } }
  const fetch = vi.fn(async () => Response.json({ error: 'record_version_conflict', current, action: 'update' }, { status: 409 }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = patch({ name: 'North' })
  const second = patch({ ownerId: null })
  await Promise.all([
    expect(first).rejects.toMatchObject({ status: 409, code: 'record_version_conflict', current, action: 'update' }),
    expect(second).rejects.toBeInstanceOf(RecordRequestError),
  ])
  expect(fetch).toHaveBeenCalledOnce()
})

it('preserves detail warnings separately when the live acknowledgement arrives first', async () => {
  const warnings = [{ code: 'invalid_when', field: 'name', severity: 'warning', params: { message: 'Unusual' } }]
  const fetch = vi.fn(async () => Response.json({ id: record.id, version: 4, values: { ownerName: 'Old' }, warnings }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const result = patch({ name: 'North' })
  await Promise.resolve()
  patch.observe({ id: record.id, version: 4, values: { ownerName: 'New' } })
  await expect(result).resolves.toMatchObject({ values: { ownerName: 'New' }, warnings })
})

it('rejects invalid acknowledgements and preserves an HTTP failure without JSON', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ id: 'other', version: 10, values: {} }))
    .mockResolvedValueOnce(saved(1.5))
    .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  await expect(createRecordPatcher(record)({ name: 'A' })).rejects.toThrow()
  await expect(createRecordPatcher(record)({ name: 'B' })).rejects.toThrow()
  await expect(createRecordPatcher(record)({ name: 'C' })).rejects.toMatchObject({ status: 503 })
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('does not send an empty edit or coerce a non-finite number to a clear', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await patch({})
  await expect(patch({ amount: NaN })).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
})

const member = { object: 'Contact', id: '1ab9f7fe-b1a3-4f98-8577-595e578efe31', add: false }
const members = path + '/relations/people'

it('sends one atomic delta between patches without re-reading the relation', async () => {
  const values = { people: [{ name: 'Private', canOpen: false }] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(saved(7))
    .mockResolvedValueOnce(Response.json({ id: record.id, version: 19, values }))
    .mockResolvedValueOnce(saved(20))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const addition = { object: 'Company', id: '32cdcd38-78d8-4e31-b3c9-03d92f298866' }
  const edits = [{ ...addition, add: true }, member]
  const first = patch({ name: 'North' })
  const batch = patch.changeMembers('people', edits)
  const duplicate = patch.changeMembers('people', edits)
  const last = patch({ name: 'South' })
  edits[0].add = false
  await first
  await expect(batch).resolves.toEqual({ object: record.object, id: record.id, version: 19, values })
  await expect(duplicate).resolves.toEqual(await batch)
  await last
  expect(fetch.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
    ['PATCH', path], ['POST', members + '/delta'], ['PATCH', path],
  ])
  const keys = fetch.mock.calls.map(([, init]) => init.headers['Idempotency-Key'])
  expect(keys).toEqual([expect.any(String), expect.any(String), expect.any(String)])
  expect(new Set(keys).size).toBe(3)
  const init = fetch.mock.calls[1][1]
  expect(init.credentials).toBe('same-origin')
  expect(init.headers['X-CSRF-Token']).toBe(record.csrfToken)
  expect(init.headers['Content-Type']).toBe('application/json')
  expect(JSON.parse(init.body)).toEqual({
    version: 7, add: [addition], remove: [{ object: member.object, id: member.id }],
  })
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ version: 19, values: { name: 'South' } })
})

it('validates every member before starting and skips empty batches', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await expect(patch.changeMembers('people', [])).resolves.toBeUndefined()
  await expect(patch.changeMembers('bad/key', [member])).rejects.toThrow()
  await expect(patch.changeMembers('people', [member, { ...member, object: '../' }])).rejects.toThrow()
  await expect(patch.changeMembers('people', [member, { ...member, id: 'bad' }])).rejects.toThrow()
  await expect(patch.changeMembers('people', [member, { ...member, object: 'Company', add: true }])).rejects.toThrow()
  await expect(patch.changeMembers('people', Array(2049).fill(member))).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
})

it('allows a correction after a rejected delta and returns the projected membership', async () => {
  const values = { people: [{ id: member.id, canOpen: true }] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'validation_failed' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ id: record.id, version: 3, values }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await expect(patch.changeMembers('people', [member])).rejects.toMatchObject({ status: 400, code: 'validation_failed' })
  await expect(patch.changeMembers('people', [{ ...member, add: true }])).resolves.toMatchObject({ object: record.object, values })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[1][0]).toBe(members + '/delta')
  const target = { object: member.object, id: member.id }
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ version: 3, add: [], remove: [target] })
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ version: 3, add: [target], remove: [] })
})

it.each(['network', 'malformed', 'stale', 'conflict', 'unavailable'])('blocks the queue on %s without assuming the write succeeded', async failure => {
  const fetch = vi.fn()
  if (failure === 'network') fetch.mockRejectedValue(new TypeError('Connection lost'))
  if (failure === 'malformed') fetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
  if (failure === 'stale') fetch.mockResolvedValueOnce(saved(2))
  if (failure === 'conflict') fetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
  if (failure === 'unavailable') fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const edit = failure === 'network' ? patch({ name: 'West' }) : patch.changeMembers('people', [member])
  const queued = patch({ name: 'North' })
  const failureReason = await edit.catch((error: unknown) => error)
  expect(recordNeedsReload(failureReason)).toBe(true)
  if (failure === 'conflict') expect(failureReason).toMatchObject({ status: 409 })
  await expect(queued).rejects.toBe(failureReason)
  patch.observe({ id: record.id, version: 6, values: {} })
  await expect(patch.changeMembers('people', [member])).rejects.toBe(failureReason)
  expect(fetch).toHaveBeenCalledTimes(failure === 'network' ? 2 : 1)
})

it.each([5, 6])('keeps the complete live row at version %i when HTTP arrives late', async version => {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(accept => { resolve = accept })
  const fetch = vi.fn().mockReturnValueOnce(promise).mockResolvedValueOnce(saved(7))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = patch({ ownerId: member.id })
  const second = patch({ name: 'North' })
  await Promise.resolve()
  const live = {
    id: record.id, version, values: { ownerName: 'Restricted' },
    relatedValues: { 'owner.email': null }, ruleStates: { name: { required: true } },
    relationAccess: { owner: { canOpen: false, avatar: { id: member.id, width: 10, height: 10 } } },
  }
  patch.observe(live)
  patch.observe({ id: record.id, version: 4, values: {} })
  patch.observe({ id: member.id, version: 15, values: {} })
  resolve(Response.json({ id: record.id, version: 5, values: { ownerId: member.id, ownerName: 'Before' },
    relationAccess: { owner: { canOpen: true } } }))
  await expect(first).resolves.toEqual({ ...live, object: record.object })
  await expect(second).resolves.toMatchObject({ version: 7 })
  expect(JSON.parse(fetch.mock.calls[1][1].body).version).toBe(version)
})

it('checks a queued field against intervening changes before using the latest version', async () => {
  let finish!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  patch.observe({ id: record.id, version: 3, values: { name: 'Old' } })
  const first = patch({ amount: 10 })
  const queued = patch({ name: 'Local' }, row => row.values.name === 'Old')
  await Promise.resolve()
  patch.observe({ id: record.id, version: 5, values: { name: 'Remote' } })
  finish(saved(4))
  await first
  await expect(queued).rejects.toMatchObject({ status: 409 })
  expect(fetch).toHaveBeenCalledOnce()
})

it('combines duplicate pending commits without swallowing a deliberate revert', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(saved(4)).mockResolvedValueOnce(saved(5)).mockResolvedValueOnce(saved(6))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = patch({ amountCurrency: 'EUR', amountValue: '8' })
  const duplicate = patch({ amountValue: '8', amountCurrency: 'EUR' })
  const second = patch({ amountValue: '10' })
  const revert = patch({ amountCurrency: 'EUR', amountValue: '8' })
  const results = await Promise.all([first, duplicate, second, revert])
  expect(results.map(row => row?.version)).toEqual([4, 4, 5, 6])
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('preserves related fields including null and rule state overrides on card and query reads', async () => {
  const row = {
    id: record.id, version: 2, values: {}, relatedValues: { 'owner.phone': null, 'owner.office.city': 'Moscow' },
    ruleStates: { stage: { visible: false, editable: false, required: true, optionKeys: [] } },
  }
  const scope = new AbortController()
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(row)).mockResolvedValueOnce(Response.json({ items: [row] }))
  vi.stubGlobal('fetch', fetch)
  const relatedFields = ['owner.phone', 'owner.office.city']
  const result = await getRecord(record.object, record.id, { relatedFields }, scope.signal)
  expect(result).toEqual({ ...row, object: record.object })
  const [url, init] = fetch.mock.calls[0]
  expect(new URL(url, 'http://localhost').searchParams.get('relatedFields')).toBe(relatedFields.join(','))
  expect(init.signal).toBe(scope.signal)
  const query = { fields: [], relatedFields }
  const page = await queryRecords(record.object, query, record.csrfToken, scope.signal)
  expect(page.items).toEqual([result])
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(query)
  expect(fetch.mock.calls[1][1].signal).toBe(scope.signal)
})

it('cancels the queue when its editing session ends', async () => {
  const scope = new AbortController()
  const fetch = vi.fn().mockResolvedValueOnce(saved(5))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record, scope.signal)
  const edit = patch({ name: 'North' })
  const second = patch({ name: 'South' })
  await Promise.resolve()
  expect(fetch.mock.calls[0][1].signal).toBe(scope.signal)
  scope.abort()
  const result = await Promise.allSettled([edit, second])
  expect(result.map(item => item.status)).toEqual(['rejected', 'rejected'])
  expect(fetch).toHaveBeenCalledOnce()
})

it('keeps the root when paging linked discussion files and distinguishes missing and zero totals', async () => {
  const comments = { kind: 'comments', field: '$comment' }
  const file = { kind: 'file', id: '1ab9f7fe-b1a3-4f98-8577-595e578efe31', name: 'Note.txt', size: 0 }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [comments], total: 1, maxDepth: 4 }))
    .mockResolvedValueOnce(Response.json({ items: [file], maxDepth: 4, nextOffset: 3 }))
    .mockResolvedValueOnce(Response.json({ items: [], total: 0 }))
    .mockResolvedValueOnce(Response.json({ items: [] }))
  vi.stubGlobal('fetch', fetch)
  expect(await queryAttachmentTree(record, { includeTotal: true })).toEqual({ items: [comments], total: 1, maxDepth: 4 })
  const folder = { path: [{ field: 'client', object: 'Company', id: '34bc6faf-0524-456e-a9a8-b213a9ef767a' }],
    field: comments.field, offset: 2, limit: 1 }
  expect(await queryAttachmentTree(record, folder)).toEqual({ items: [file], maxDepth: 4, nextOffset: 3 })
  expect(fetch).toHaveBeenNthCalledWith(2, path + '/attachment-tree', expect.objectContaining({
    method: 'POST', body: JSON.stringify(folder),
  }))
  expect(await queryCardTasks(record, { includeTotal: true })).toEqual({ items: [], total: 0 })
  expect(await queryCardTasks({ ...record, object: 'Task' }, {})).toEqual({ items: [] })
  expect(fetch).toHaveBeenNthCalledWith(3, '/api/web/tasks/query', expect.objectContaining({
    body: JSON.stringify({ scope: 'card', object: record.object, id: record.id, includeTotal: true }),
  }))
  expect(fetch).toHaveBeenNthCalledWith(4, '/api/web/tasks/query', expect.objectContaining({
    body: JSON.stringify({ scope: 'subtree', id: record.id }),
  }))
})

it('replays an unacknowledged graph write with the original key and body', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('connection lost')).mockResolvedValueOnce(saved(4))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const child = { object: 'Person', id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', values: { name: 'Anna' } }
  await patch.createMember(3, linkedMemberPatch({ field: 'people', members: [], polymorphic: false }, child))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[0][1].headers['Idempotency-Key']).toBeTruthy()
  const [url, options] = fetch.mock.calls[0]
  expect(fetch.mock.calls[1]).toEqual([url, { ...options, headers: { ...options.headers, Prefer: 'return=minimal' } }])
})

it('creates and links a member in one versioned graph and rejects obsolete membership', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(saved(4))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = '27bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const child = { object: 'Person', id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', values: { name: 'Anna' } }
  await patch.createMember(3, linkedMemberPatch({ field: 'people', members: [{ id: first }], polymorphic: false }, child))
  expect(fetch.mock.calls[0][0]).toBe(path)
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    version: 3, values: { people: [{ id: first }, { id: child.id }] }, related: [child],
  })
  await expect(patch.createMember(3, linkedMemberPatch({ field: 'people', members: [], polymorphic: false }, child))).rejects.toMatchObject({ status: 409 })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('projects only matching draft preview and rule states and does not submit those values with a polymorphic child', () => {
  const child = { object: 'Person', id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', values: { name: 'Anna' } }
  const draft = recordDraft.parse({ id: record.id, revision: 3, values: {}, related: [child],
    preview: [{ ...child, object: 'Team', values: { code: 'Wrong' } }, { ...child, values: { code: 'P1' } }],
    relatedRuleStates: [{ object: child.object, id: child.id, ruleStates: { name: { required: true } } }] })
  expect(draftMembers(draft)).toEqual([{ ...child, values: { ...child.values, code: 'P1' }, ruleStates: { name: { required: true } } }])
  const link = { id: child.id, parentType: 'Person' }
  const binding = { field: 'contacts', members: [], polymorphic: true }
  expect(linkedMemberPatch(binding, child)).toEqual({ values: { contacts: [link] }, related: [child] })
  expect(linkedMemberPatch({ ...binding, members: [link] }, child)).toEqual({ values: { contacts: [link] }, related: [child] })
  expect(linkedMemberPatch({ idKey: 'buyerId' }, child)).toEqual({ values: { buyerId: child.id }, related: [child] })
  expect(linkedMemberPatch({ idKey: 'customerId', typeKey: 'customerType' }, child))
    .toEqual({ values: { customerId: child.id, customerType: child.object }, related: [child] })
  expect(recordDraft.safeParse({ ...draft, related: [{ ...child, version: 1 }] }).success).toBe(false)
})

it('retries a confirmed task reassignment within the same version queue', async () => {
  const values = { assigneeId: '160305a4-7c2f-4858-a90e-1615afca8b6b' }
  const rebook = { booking: { id: 'e8fabc04-75ac-4168-9273-4483cbce7eee', version: 6 },
    performer: { id: 'c758b98a-8e0c-442d-8c6f-37e0bb859772', version: 4 } }
  const requests: RequestInit[] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    requests.push(init)
    if (requests.length === 1) return Response.json({ error: 'INVALID_RECORD',
      issues: [{ object: 'Task', id: record.id, field: 'assignee', code: 'task_rebook' }] }, { status: 400 })
    return saved(requests.length + 2)
  })
  const choose = vi.fn(async () => rebook)
  const patch = createRecordPatcher({ ...record, object: 'Task' }, undefined, choose)
  await Promise.all([patch(values), patch({ name: 'Rehearsal' })])
  expect(choose).toHaveBeenCalledTimes(1)
  expect(requests.map(item => JSON.parse(String(item.body)))).toEqual([
    { version: 3, values }, { version: 3, values, rebook }, { version: 4, values: { name: 'Rehearsal' } },
  ])
  expect(new Set(requests.map(item => new Headers(item.headers).get('Idempotency-Key'))).size).toBe(3)
})

it('retains the server event with all addressed reasons and nested messages', async () => {
  const target = { scope: 'record', objectKey: 'Project', id: record.id, path: ['price'] }
  const reason = { code: 'required', target, message: { key: 'required' } }
  const diagnostic = {
    eventId: record.id, action: 'update', code: 'VALIDATION_FAILED', truncated: true, additional: 3,
    reasons: [reason, { ...reason, row: 2, causedBy: [{ target }], message: {
      key: 'relatedIssue', params: { field: { kind: 'label', target }, reason: { kind: 'message', key: 'required' } },
    } }],
  }
  vi.stubGlobal('fetch', async () => Response.json({ error: 'validation_failed', diagnostic }, { status: 400 }))
  await expect(requestRaw('records/Project', { method: 'GET' })).rejects.toMatchObject({ diagnostic })
})

it.each([undefined, { eventId: 'malformed' }])('keeps legacy issues without a usable event (%j)', async diagnostic => {
  const issues = [{ field: 'name', code: 'required' }]
  vi.stubGlobal('fetch', async () => Response.json({ error: 'validation_failed', issues, diagnostic }, { status: 400 }))
  await expect(requestRaw('records/Project', { method: 'GET' })).rejects.toMatchObject({ issues, diagnostic: undefined })
})

it('projects record targets once while retaining the full event and escaped collection path', async () => {
  const target = { scope: 'record', objectKey: 'Project', id: record.id, path: ['phones', '1', 'a/b~'] }
  const diagnostic = { eventId: record.id, code: 'VALIDATION_FAILED', reasons: [
    { code: 'required', target, message: { key: 'required' }, causedBy: [{ target }] },
    { code: 'required', target: { ...target, scope: 'workflow' }, message: { key: 'required' } },
  ] }
  vi.stubGlobal('fetch', async () => Response.json({ error: 'validation_failed', diagnostic }, { status: 400 }))
  await expect(requestRaw('records/Project', { method: 'GET' })).rejects.toMatchObject({ diagnostic, issues: [{
    object: 'Project', id: record.id, field: 'phones', path: '/phones/1/a~1b~0', code: 'required',
    causedBy: [{ field: 'phones' }],
  }] })
})


it('uses a new command after an explicit denial and the original receipt after a lost answer', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(new TypeError('lost')).mockResolvedValueOnce(saved(4))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = patch({ name: 'West' })
  const queued = patch({ name: 'North' })
  await expect(first).rejects.toMatchObject({ status: 403 })
  await expect(queued).rejects.toMatchObject({ status: 403 })
  expect(fetch).toHaveBeenCalledOnce()
  await expect(patch({ name: 'West' })).resolves.toMatchObject({ version: 4 })
  const [denied, retried, replayed] = fetch.mock.calls.map(call => call[1])
  expect(denied.headers['Idempotency-Key']).not.toBe(retried.headers['Idempotency-Key'])
  expect(retried.headers['Idempotency-Key']).toBeTruthy()
  expect(replayed).toEqual({ ...retried, headers: { ...retried.headers, Prefer: 'return=minimal' } })
})

it('accepts only an explicitly confirmed replay without a projection and retires stale versions', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('lost'))
    .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'Preference-Applied': 'return=minimal' } }))
    .mockResolvedValueOnce(saved(5))
  vi.stubGlobal('fetch', fetch)
  const confirm = vi.fn()
  const patch = createRecordPatcher(record, undefined, undefined, confirm)
  const first = patch({ name: 'North' })
  const queued = patch({ name: 'South' })
  await expect(first).resolves.toBeUndefined()
  await expect(queued).rejects.toMatchObject({ status: 403 })
  expect(confirm).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledTimes(2)
  patch.observeVersion(4)
  await expect(patch({ name: 'West' })).resolves.toMatchObject({ version: 5 })
})

it('keeps a lost write uncertain when a retry lacks the receipt marker', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('lost')).mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const confirm = vi.fn()
  const patch = createRecordPatcher(record, undefined, undefined, confirm)
  await expect(patch({ name: 'West' })).rejects.toBeInstanceOf(UnconfirmedWrite)
  expect(confirm).not.toHaveBeenCalled()
})

it('replays the final rebooking without another confirmation when its receipt is lost', async () => {
  const values = { assigneeId: '160305a4-7c2f-4858-a90e-1615afca8b6b' }
  const rebook = { booking: { id: 'e8fabc04-75ac-4168-9273-4483cbce7eee', version: 6 },
    performer: { id: 'c758b98a-8e0c-442d-8c6f-37e0bb859772', version: 4 } }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'INVALID_RECORD',
    issues: [{ object: 'Task', id: record.id, field: 'assignee', code: 'task_rebook' }] }, { status: 400 }))
    .mockRejectedValueOnce(new TypeError('lost')).mockResolvedValueOnce(saved(4))
  vi.stubGlobal('fetch', fetch)
  const choose = vi.fn(async () => rebook)
  const patch = createRecordPatcher({ ...record, object: 'Task' }, undefined, choose)
  await expect(patch(values)).resolves.toMatchObject({ version: 4 })
  expect(choose).toHaveBeenCalledOnce()
  const [first, final, replay] = fetch.mock.calls.map(call => call[1])
  expect(JSON.parse(final.body)).toEqual({ version: 3, values, rebook })
  expect(first.headers['Idempotency-Key']).not.toBe(final.headers['Idempotency-Key'])
  expect(replay).toEqual({ ...final, headers: { ...final.headers, Prefer: 'return=minimal' } })
})

it('rebases a compound field once after an independent edit and keeps the accepted version', async () => {
  const current = { id: record.id, version: 4, values: { name: 'Colleague', amount: '10', currency: 'RUB' } }
  const values = { amount: '20', currency: 'RUB' }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'record_version_conflict', current }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...current, version: 5, values: { ...current.values, ...values } }))
  vi.stubGlobal('fetch', fetch)
  const choose = vi.fn()
  const patch = createRecordPatcher(record)
  await expect(patch(values, { base: { amount: '10', currency: 'RUB' }, choose })).resolves.toMatchObject({
    version: 5, values: { ...values, name: 'Colleague' },
  })
  expect(fetch.mock.calls.map(call => JSON.parse(call[1].body))).toEqual([{ version: 3, values }, { version: 4, values }])
  expect(choose).not.toHaveBeenCalled()
})

it('asks again only for changed conflicts and accepts an identical final value without writing', async () => {
  const patch = createRecordPatcher(record)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const publish = (version: number, amount: string) =>
    patch.observe({ id: record.id, version, values: { amount, currency: 'USD', name: String(version) } })
  publish(4, '10')
  const choose = vi.fn().mockImplementationOnce(() => { publish(5, '12'); return 'local' })
    .mockImplementationOnce(() => { publish(6, '20'); return 'local' })
  const local = { amount: '20', currency: 'USD' }
  const base = { amount: '10', currency: 'RUB' }
  await expect(patch(local, { base, choose })).resolves.toMatchObject({ version: 6, values: local })
  expect(choose.mock.calls.map(([choice]) => choice)).toEqual([
    { local, remote: { amount: '10', currency: 'USD' } },
    { local, remote: { amount: '12', currency: 'USD' } },
  ])
  expect(fetch).not.toHaveBeenCalled()
})

it('compares the next queued edit with the accepted row after a rebase without a socket update', async () => {
  const current = { id: record.id, version: 4, values: { name: 'Remote', amount: '10' } }
  const saved = { ...current, version: 5, values: { ...current.values, amount: '20' } }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'record_version_conflict', current }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(saved))
    .mockResolvedValueOnce(Response.json({ ...saved, version: 6, values: { ...saved.values, name: 'Local' } }))
  vi.stubGlobal('fetch', fetch)
  const choose = vi.fn().mockResolvedValue('remote')
  const patch = createRecordPatcher(record)
  const first = patch({ amount: '20' }, { base: { amount: '10' }, choose })
  const next = patch({ name: 'Local' }, { base: { name: 'Original' }, choose })
  await expect(first).resolves.toMatchObject(saved)
  await expect(next).resolves.toMatchObject(saved)
  expect(choose).toHaveBeenCalledWith({ local: { name: 'Local' }, remote: { name: 'Remote' } })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('sends the next edit after a partial acknowledgement in a version-only editor', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ id: record.id, version: 4, values: { ownerId: null } }))
    .mockResolvedValueOnce(Response.json({ id: record.id, version: 5, values: { name: 'Local' } }))
  vi.stubGlobal('fetch', fetch)
  const choose = vi.fn()
  const patch = createRecordPatcher(record)
  const clear = patch({ ownerId: null })
  const title = patch({ name: 'Local' }, { base: { name: 'Old' }, field: 'name', choose })
  await clear
  await expect(title).resolves.toMatchObject({ version: 5, values: { name: 'Local' } })
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ version: 4, values: { name: 'Local' } })
  expect(choose).not.toHaveBeenCalled()
})

it('blocks a queued field omitted after an authorized snapshot', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: record.id, version: 4, values: { ownerId: null } }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  patch.observe({ id: record.id, version: 3, values: { ownerId: record.id, name: 'Old' } })
  const clear = patch({ ownerId: null })
  const title = patch({ name: 'Local' }, { base: { name: 'Old' }, field: 'name', choose: vi.fn() })
  await clear
  await expect(title).rejects.toMatchObject({ status: 403 })
  expect(fetch).toHaveBeenCalledOnce()
})

it.each([
  { values: { ownerId: null }, ruleStates: { price: { editable: false } } },
  { values: { ownerId: null, priceValue: '10' } },
])('rejects a denied or incomplete compound field after an acknowledgement', async response => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: record.id, version: 4, ...response }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await patch({ ownerId: null })
  const base = { priceValue: '10', priceCurrency: 'EUR' }
  await expect(patch({ ...base, priceValue: '20' }, { base, field: 'price', choose: vi.fn() })).rejects.toMatchObject({ status: 403 })
  expect(fetch).toHaveBeenCalledOnce()
})

it('reads the authorized record when the conflict reply has no projection', async () => {
  const current = { id: record.id, version: 4, values: { name: 'Other', price: 8 } }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'record_version_conflict' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(Response.json({ ...current, version: 5, values: { ...current.values, price: 10 } }))
  vi.stubGlobal('fetch', fetch)
  const signal = new AbortController().signal
  const choose = vi.fn()
  await expect(createRecordPatcher(record, signal)({ price: 10 }, { base: { price: 8 }, choose }))
    .resolves.toMatchObject({ version: 5, values: { name: 'Other', price: 10 } })
  expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'GET', signal })
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({ version: 4, values: { price: 10 } })
  expect(choose).not.toHaveBeenCalled()
})

it.each([403, 404])('stops a conflicting edit when the fallback read returns %s', async status => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'record_version_conflict' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({}, { status }))
  vi.stubGlobal('fetch', fetch)
  await expect(createRecordPatcher(record)({ price: 10 }, { base: { price: 8 }, choose: vi.fn() }))
    .rejects.toMatchObject({ status })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('keeps one conflicting task type property and writes the remaining changes atomically', async () => {
  const current = { id: record.id, version: 4, values: { name: 'Other', personMode: 'wip' } }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: 'record_version_conflict', current }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...current, version: 5, values: { ...current.values, personMode: 'none' } }))
  vi.stubGlobal('fetch', fetch)
  const choose = vi.fn().mockResolvedValue('remote')
  const save = createRecordPatcher({ ...record, object: 'TaskType' })
  await save({ name: 'Mine', personMode: 'none' }, { base: { name: 'Initial', personMode: 'wip' }, choose,
    independent: { name: { field: 'name', label: 'Name' }, personMode: { field: 'personMode', label: 'Workload' } } })
  expect(choose).toHaveBeenCalledWith({ label: 'Name', local: 'Mine', remote: 'Other' })
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ version: 4, values: { personMode: 'none' } })
})
