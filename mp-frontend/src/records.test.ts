import { afterEach, expect, it, vi } from 'vitest'
import { createRecordPatcher, getRecord, queryRecords, recordNeedsReload, RecordRequestError, searchRecords } from './records'

const record = {
  object: 'Project', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', version: 3, csrfToken: 'session-csrf',
}
const path = '/api/web/records/Project/' + record.id
const saved = (version: number) => Response.json({ id: record.id, version, values: {} })

afterEach(() => { vi.unstubAllGlobals() })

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
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': record.csrfToken },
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
  const issues = [{ field: 'name', code: 'required' }]
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'invalid_record', issues }, { status: 400 }))
    .mockResolvedValueOnce(saved(4))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await expect(patch({ name: null })).rejects.toMatchObject({ status: 400, code: 'invalid_record', issues })
  await patch({ name: 'Corrected' })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({
    body: JSON.stringify({ version: 3, values: { name: 'Corrected' } }),
  }))
})

it('requires a fresh record after a version conflict and never replays pending edits', async () => {
  const fetch = vi.fn(async () => Response.json({ error: 'record_version_conflict', version: 9 }, { status: 409 }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const first = patch({ name: 'North' })
  const second = patch({ ownerId: null })
  await expect(first).rejects.toMatchObject({ status: 409, code: 'record_version_conflict' })
  await expect(second).rejects.toBeInstanceOf(RecordRequestError)
  expect(fetch).toHaveBeenCalledOnce()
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

it('queues membership changes between patches, refreshing the version after each bodyless delete', async () => {
  const values = { people: [{ name: 'Private', canOpen: false }] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(saved(7))
    .mockResolvedValueOnce(saved(10))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ id: record.id, version: 19, values }))
    .mockResolvedValueOnce(saved(20))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const edits = [{ ...member, object: 'Company', add: true }, member]
  const first = patch({ name: 'North' })
  const batch = patch.changeMembers('people', edits)
  const last = patch({ name: 'South' })
  edits[0].add = false
  await first
  await expect(batch).resolves.toMatchObject({ object: record.object, id: record.id, values })
  await last
  expect(fetch.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
    ['PATCH', path],
    ['PUT', members + '/Company/' + member.id + '?version=7'],
    ['DELETE', members + '/Contact/' + member.id + '?version=10'],
    ['GET', members],
    ['PATCH', path],
  ])
  for (const [, init] of fetch.mock.calls.slice(1, 3)) {
    expect(init).not.toHaveProperty('body')
    expect(init.credentials).toBe('same-origin')
    expect(init.headers['X-CSRF-Token']).toBe(record.csrfToken)
  }
  expect(JSON.parse(fetch.mock.calls[4][1].body)).toEqual({ version: 19, values: { name: 'South' } })
})

it('validates every member before starting and skips empty batches', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await expect(patch.changeMembers('people', [])).resolves.toBeUndefined()
  await expect(patch.changeMembers('bad/key', [member])).rejects.toThrow()
  await expect(patch.changeMembers('people', [member, { ...member, object: '../' }])).rejects.toThrow()
  await expect(patch.changeMembers('people', [member, { ...member, id: 'bad' }])).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
})

it('allows a correction after a rejected first member and returns the PUT projection', async () => {
  const values = { people: [{ id: member.id, canOpen: true }] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'validation_failed' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ id: record.id, version: 3, values }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  await expect(patch.changeMembers('people', [member])).rejects.toMatchObject({ status: 400, code: 'validation_failed' })
  await expect(patch.changeMembers('people', [{ ...member, add: true }])).resolves.toMatchObject({ object: record.object, values })
  expect(fetch.mock.calls[1][0]).toBe(members + '/Contact/' + member.id + '?version=3')
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each(['refresh', 'partial', 'conflict'])('blocks all writes after a membership %s failure', async failure => {
  const fetch = vi.fn()
  const batch = [member]
  if (failure === 'refresh') fetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
  if (failure === 'partial') {
    batch.unshift({ ...member, object: 'Company', add: true })
    fetch.mockResolvedValueOnce(saved(5))
  }
  fetch.mockResolvedValueOnce(new Response(null, { status: failure === 'conflict' ? 409 : 400 }))
  vi.stubGlobal('fetch', fetch)
  const patch = createRecordPatcher(record)
  const edit = patch.changeMembers('people', batch)
  const queued = patch({ name: 'North' })
  const failureReason = await edit.catch((error: unknown) => error)
  expect(recordNeedsReload(failureReason)).toBe(true)
  if (failure === 'conflict') expect(failureReason).toMatchObject({ status: 409 })
  else expect(failureReason).toMatchObject({ cause: { status: 400 } })
  await expect(queued).rejects.toBe(failureReason)
  await expect(patch.changeMembers('people', [member])).rejects.toBe(failureReason)
  expect(fetch).toHaveBeenCalledTimes(failure === 'conflict' ? 1 : 2)
})
