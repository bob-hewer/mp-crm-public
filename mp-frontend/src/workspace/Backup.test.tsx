import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Backup } from './Backup'

const requestPath = '/api/web/admin/imports/legacy/'
const selected = ['entity:Invoice', 'records:Invoice']
const inventory = { selected, unsupported: ['permissions'] }
const review = { ...inventory, digest: 'c'.repeat(64), revision: 'v1', records: 3, objects: ['Invoice'] }
const imported = { ...review, revision: 'v2' }
const source = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
const target = '1c575f49-85c3-493f-9539-f04e01f3cbaf'

afterEach(() => vi.unstubAllGlobals())

const button = (name: string) => screen.getByRole('button', { name })
const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const check = async (name: string) => userEvent.click(await screen.findByRole('checkbox', { name }))

async function mount(...responses: (Response | Error)[]) {
  const file = new File(['archive'], 'customer.zip', { type: 'application/octet-stream' })
  const calls = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = responses.shift()
    if (next instanceof Error) throw next
    if (!next) throw new Error('Unexpected request')
    return next
  })
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  client.setQueryData(['crm', 'schema', 'Invoice'], { revision: 'v1' })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <MemoryRouter><Backup dark={false} csrfToken="csrf" /></MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  await userEvent.upload(screen.getByLabelText('Configuration ZIP'), file)
  await click('Inspect archive')
  return { calls, file, client }
}

it('requires explicit selection, preserves the ZIP and mapping, then verifies the accepted revision', async () => {
  const { calls, file, client } = await mount(Response.json(inventory), Response.json(review),
    Response.json(imported), Response.json({ revision: 'v2' }))
  expect(await screen.findByText(/permissions/)).toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'permissions' })).toBeNull()
  expect(button('Preview import')).toBeDisabled()
  await check('Records · Invoice')
  await check('Definition · Invoice')
  await click('Map a reference')
  expect(button('Preview import')).toBeDisabled()
  await userEvent.type(screen.getByRole('textbox', { name: /Source UUID/ }), source)
  await userEvent.type(screen.getByRole('textbox', { name: /Target UUID/ }), target)
  await click('Preview import')
  await screen.findByText('Catalog revision · ' + review.revision)
  expect(calls).toHaveBeenCalledTimes(2)
  await click('Import selection')
  await screen.findByText('Import verified')
  expect(screen.getByText('Catalog revision · ' + imported.revision)).toBeInTheDocument()
  expect(client.getQueryState(['crm', 'schema', 'Invoice'])?.isInvalidated).toBe(true)
  expect(calls).toHaveBeenCalledTimes(4)
  const query = new URLSearchParams()
  selected.forEach(key => query.append('section', key))
  query.append('replace', source + ':' + target)
  expect(calls.mock.calls.map(([url]) => url)).toEqual([
    requestPath + 'sections', requestPath + 'preview?' + query, requestPath + 'apply?' + query + '&digest=' + review.digest,
    '/api/web/admin/metadata',
  ])
  for (const [, init] of calls.mock.calls.slice(0, 3)) {
    expect(init.method).toBe('POST')
    expect(init.body).toBe(file)
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'csrf', 'Content-Type': 'application/zip' })
  }
  expect(calls.mock.calls[3][1].method).toBe('GET')
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
})

it('invalidates preview on edits and forces another preview after a stale digest', async () => {
  const unchanged = { ...review, unsupported: [] }
  const { calls } = await mount(Response.json(unchanged), Response.json(unchanged), Response.json(unchanged),
    Response.json({ error: 'import_conflict' }, { status: 409 }))
  await click('Preview import')
  await screen.findByRole('button', { name: 'Import selection' })
  await check('Records · Invoice')
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  await check('Records · Invoice')
  await click('Preview import')
  await click('Import selection')
  expect(await screen.findByRole('alert')).toHaveTextContent(/Preview again/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(button('Preview import')).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(4)
})

it('preserves the import receipt on a changed revision and retries only verification', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [] }), Response.json(review), Response.json(imported),
    Response.json({ revision: 'other' }), Response.json({ revision: 'v2' }))
  await click('Preview import')
  await click('Import selection')
  expect(await screen.findByRole('alert')).toHaveTextContent(/revision/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  await click('Retry verification')
  await screen.findByText('Import verified')
  expect(calls.mock.calls.slice(-2).map(([, init]) => init.method)).toEqual(['GET', 'GET'])
})

it('reports field-level import issues and rejects a preview of a different subset', async () => {
  await mount(Response.json(inventory), Response.json({ error: 'invalid_import',
    issues: [{ code: 'required', object: 'Invoice', field: 'name' }] }, { status: 400 }), Response.json(review))
  await check('Definition · Invoice')
  await click('Preview import')
  expect(await screen.findByRole('alert')).toHaveTextContent(/Invoice.*name/)
  await click('Preview import')
  expect(await screen.findByRole('alert')).toHaveTextContent(/selection/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
})

it('does not apply an archive with no supported sections', async () => {
  const { calls } = await mount(Response.json({ selected: [], unsupported: ['credentials'] }))
  await screen.findByText(/credentials/)
  expect(screen.queryByRole('button', { name: 'Preview import' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('link')).toHaveAttribute('href', '/crm/settings/transfer')
})

it('drops confirmation after a lost response and never retries a write automatically', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [] }), Response.json(review), new TypeError('Disconnected'))
  await click('Preview import')
  await click('Import selection')
  expect(await screen.findByRole('alert')).toHaveTextContent(/result is unknown/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(screen.queryByText('Import applied')).toBeNull()
  expect(button('Preview import')).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(3)
})

it('discards the reviewed digest on a mapping edit and clears all choices when removing the ZIP', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [] }), Response.json(review))
  await click('Preview import')
  await screen.findByRole('button', { name: 'Import selection' })
  await click('Map a reference')
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(button('Preview import')).toBeDisabled()
  await click('Remove customer.zip')
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(button('Inspect archive')).toBeDisabled()
  expect(calls).toHaveBeenCalledTimes(2)
})

it('groups incompatible objects by the returned reason without echoing archive contents', async () => {
  await mount(Response.json({ selected, unsupported: ['permissions', 'settings', 'layout', 'navigation'] }),
    Response.json({ error: 'invalid_import', issues: [
      { object: 'Invoice', field: 'agent', code: 'legacy_ownership', params: { message: 'private label' } },
      { object: 'Service', code: 'legacy_ownership' },
      { object: 'Event', code: 'legacy_managed' },
    ] }, { status: 400 }))
  await check('Definition · Invoice')
  expect(screen.getByText(/permissions/).closest('details')?.open).toBe(false)
  await click('Preview import')
  const error = await screen.findByRole('alert')
  expect(error).toHaveTextContent(/owner or group field.*Invoice.agent, Service/)
  expect(error).toHaveTextContent(/system module.*Event/)
  expect(error).not.toHaveTextContent(/UUID|private label/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
})
