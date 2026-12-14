import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Exchange } from './Exchange'

const field = { type: 'short_text', create: true, update: true, multiple: false, attributes: [] }
const schema = { object: 'Album', revision: 'r1', maxHops: 1, fields: {
  title: { ...field, settings: { label: 'Title' } }, internal: { ...field, create: false },
} }
const job = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', state: 'succeeded', processed: 1 }
const preview = { headers: ['Title'], sample: [['First']], rows: 1, invalidRows: 0, errors: [],
  matches: { matched: 0, missing: 0, ambiguous: 0 }, columns: [{ column: 0, suggestedType: 'short_text' }] }
const open = async () => {
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Exchange dark={false} csrfToken="csrf" schema={schema} criteria={{ search: 'spring' }} fields={['title']} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(screen.getByRole('button', { name: 'Import and export' }))
}
afterEach(() => vi.unstubAllGlobals())

it('exports the visible columns in order within the current search and exposes the finished file', async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json(job, { status: 202 }))
  vi.stubGlobal('fetch', fetcher)
  await open()
  await userEvent.click(await screen.findByRole('button', { name: 'Start export' }))
  expect(await screen.findByRole('button', { name: 'Download' })).toBeVisible()
  expect(fetcher.mock.calls[0][0]).toBe('/api/web/jobs/exports/file')
  const init = fetcher.mock.calls[0][1]
  expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
  expect(new Headers(init.headers).get('Idempotency-Key')).toBeTruthy()
  expect(JSON.parse(String(init.body))).toEqual({
    object: 'Album', format: 'xlsx', query: { search: 'spring' }, columns: [{ field: 'title', header: 'Title' }],
  })
})

it('validates a mapped CSV, applies its exact digest and reuses the write key after a lost response', async () => {
  const bodies: FormData[] = []
  const keys: (string | null)[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('csrf')
    expect(headers.has('Content-Type')).toBe(false)
    keys.push(headers.get('Idempotency-Key'))
    const body = init.body as FormData
    bodies.push(body)
    if (url.endsWith('preview')) return Response.json(bodies.length === 1 ? preview : { ...preview, digest: 'abc' })
    if (bodies.length === 3) throw new TypeError('network')
    return Response.json(job, { status: 202 })
  })
  vi.stubGlobal('fetch', fetcher)
  await open()
  await userEvent.click(await screen.findByRole('button', { name: 'Import' }))
  await userEvent.upload(screen.getByLabelText('Worksheet'), new File(['Title\nFirst'], 'albums.csv'))
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  expect(await screen.findByText('First')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Start import' })).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Validate rows' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Start import' }))
  await screen.findByRole('alert')
  await userEvent.click(screen.getByRole('button', { name: 'Start import' }))
  await waitFor(() => expect(bodies).toHaveLength(4))
  const options = bodies.map(body => JSON.parse(String(body.get('options'))))
  expect(options[0]).toMatchObject({ object: 'Album', format: 'csv' })
  expect(options[0].mapping).toBeUndefined()
  expect(options[1].mapping).toEqual([{ column: 0, field: 'title' }])
  expect(options[2]).toEqual({ ...options[1], digest: 'abc' })
  expect(options[3]).toEqual(options[2])
  expect(keys.slice(0, 2)).toEqual([null, null])
  expect(keys[2]).toBeTruthy()
  expect(keys[3]).toBe(keys[2])
  for (const body of bodies) {
    expect([...body.keys()]).toEqual(['options', 'file'])
    expect((body.get('file') as File).name).toBe('albums.csv')
  }
})
