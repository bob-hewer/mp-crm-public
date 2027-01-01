import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { useExchange } from './Exchange'

const field = { type: 'short_text', create: true, update: true, multiple: false, attributes: [] }
const schema = { object: 'Album', revision: 'r1', maxHops: 1, fields: {
  title: { ...field, settings: { label: 'Title' } }, internal: { ...field, create: false },
} }
const job = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', state: 'succeeded', processed: 1 }
const preview = { headers: ['Title'], sample: [['First']], rows: 1, invalidRows: 0, errors: [],
  matches: { matched: 0, missing: 0, ambiguous: 0 }, columns: [{ column: 0, suggestedType: 'short_text' }] }
type Options = { selected?: Map<string, number>; hasExclusions?: boolean; admin?: boolean; canImport?: boolean; fields?: string[] }
function Exchange(options: Options) {
  const { command, dialog, onImport, onExport } = useExchange({ dark: false, csrfToken: 'csrf', schema, criteria: { search: 'spring' },
    fields: ['title'], canImport: true, ...options })!
  return <>
    <button onClick={command.onClick}>{command.label}</button>
    {onImport && <button onClick={onImport}>Direct import</button>}
    <button onClick={onExport}>Direct export</button>
    {dialog}
  </>
}
const open = async (options: Options = {}, entry = 'Import and export') => {
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Exchange {...options} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(screen.getByRole('button', { name: entry }))
}
const reopen = async (entry: string) => {
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  await userEvent.click(await screen.findByRole('button', { name: entry }))
}
afterEach(() => vi.unstubAllGlobals())

it('provides export alone when import is not allowed', async () => {
  await open({ canImport: false }, 'Direct export')
  expect(await screen.findByRole('button', { name: 'Start export' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
  expect(screen.queryByText('Direct import')).toBeNull()
})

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
  await reopen('Direct import')
  expect(await screen.findByLabelText('Worksheet')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
  await reopen('Direct export')
  expect(await screen.findByRole('button', { name: 'Download' })).toBeVisible()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('does not silently export excluded records from an all-matching selection', async () => {
  await open({ hasExclusions: true })
  expect(await screen.findByRole('button', { name: 'Start export' })).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('exclusions')
})

it('exports explicit IDs with reordered and renamed columns instead of the criteria', async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json(job, { status: 202 }))
  vi.stubGlobal('fetch', fetcher)
  await open({ selected: new Map([[job.id, 3]]), fields: ['title', 'internal'] })
  await userEvent.click(await screen.findByRole('button', { name: 'Column order and headings' }))
  await userEvent.click(screen.getByRole('button', { name: 'Move down · Title' }))
  const input = screen.getByRole('textbox', { name: /Title/ })
  fireEvent.change(input, { target: { value: 'я'.repeat(256) } })
  expect(input).toHaveAccessibleDescription(/255/)
  expect(screen.getByRole('button', { name: 'Start export' })).toBeDisabled()
  await userEvent.clear(input)
  await userEvent.type(input, 'Album')
  await userEvent.click(screen.getByRole('button', { name: 'Start export' }))
  await screen.findByRole('button', { name: 'Download' })
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toEqual({
    object: 'Album', format: 'xlsx', ids: [job.id], columns: [{ field: 'internal', header: 'internal' }, { field: 'title', header: 'Album' }],
  })
})

it('uses a suggested type only after an administrator chooses to add a new field', async () => {
  const incoming = { ...preview, headers: ['score'], columns: [{ column: 0, suggestedType: 'integer' }] }
  const bodies: FormData[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(init.body as FormData)
    return Response.json(incoming)
  }))
  await open({ admin: true })
  await userEvent.click(await screen.findByRole('button', { name: 'Import' }))
  await userEvent.upload(screen.getByLabelText('Worksheet'), new File(['score\n123'], 'albums.csv'))
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  await userEvent.click(await screen.findByRole('combobox', { name: /score/ }))
  await userEvent.click(await screen.findByRole('option', { name: 'Create a field' }))
  const caption = screen.getByRole('textbox', { name: 'Field name' })
  fireEvent.change(caption, { target: { value: 'я'.repeat(256) } })
  expect(caption).toHaveAccessibleDescription(/255/)
  expect(screen.getByRole('button', { name: 'Validate rows' })).toBeDisabled()
  fireEvent.change(caption, { target: { value: 'score' } })
  const key = screen.getByRole('textbox', { name: 'Field key' })
  await userEvent.clear(key)
  await userEvent.type(key, 'groupIds')
  expect(screen.getByRole('tooltip')).toHaveTextContent('Invalid field key')
  expect(screen.getByRole('button', { name: 'Validate rows' })).toBeDisabled()
  await userEvent.clear(key)
  await userEvent.type(key, 'score')
  const name = screen.getByRole('textbox', { name: 'Field name' })
  await userEvent.clear(name)
  expect(screen.getByRole('tooltip')).toHaveTextContent('Fill in this field.')
  await userEvent.paste('X'.repeat(256))
  expect(screen.getByRole('tooltip')).toHaveTextContent('Enter at most 255 characters.')
  expect(screen.getByRole('button', { name: 'Validate rows' })).toBeDisabled()
  await userEvent.clear(name)
  await userEvent.type(name, 'score')
  await userEvent.click(screen.getByRole('button', { name: 'Validate rows' }))
  await waitFor(() => expect(bodies).toHaveLength(2))
  const body = JSON.parse(String(bodies[1].get('options')))
  expect(body.mapping).toEqual([{ column: 0, field: 'score', newField: { type: 'integer', label: 'score' } }])
})

it('restores the worksheet position for a failed replay without a stored source row', async () => {
  const diagnostic = { eventId: job.id, code: 'permanent_failure', reasons: [
    { row: 4, code: 'required', target: { scope: 'record', path: ['title'] }, message: { key: 'required' } },
  ] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json({ ...preview, digest: 'abc' }))
    .mockResolvedValueOnce(Response.json({ ...job, state: 'failed', rowFailure: { row: 4 }, diagnostic })))
  await open({}, 'Direct import')
  await userEvent.upload(screen.getByLabelText('Worksheet'), new File(['Title\nFirst'], 'albums.csv'))
  for (const name of ['Read columns', 'Validate rows', 'Start import']) {
    await userEvent.click(await screen.findByRole('button', { name }))
  }
  expect(await screen.findByText('Row 5')).toBeVisible()
  expect(screen.getByText('Source row 5 · Fill in this field.')).toBeVisible()
})

it('limits Windows-1251 to legacy CSV and discards the preview when switching back to UTF-8', async () => {
  const options: object[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    options.push(JSON.parse(String((init.body as FormData).get('options'))))
    return Response.json(preview)
  }))
  await open()
  await userEvent.click(await screen.findByRole('button', { name: 'Import' }))
  await userEvent.upload(screen.getByLabelText('Worksheet'), new File(['Title\nFirst'], 'albums.csv'))
  const legacy = screen.getByRole('checkbox', { name: /Legacy worksheet/ })
  expect(screen.queryByRole('combobox', { name: 'Encoding' })).toBeNull()
  await userEvent.click(legacy)
  await userEvent.click(screen.getByRole('combobox', { name: 'Encoding' }))
  await userEvent.click(await screen.findByRole('option', { name: 'windows-1251' }))
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  expect(await screen.findByText('First')).toBeVisible()
  expect(options[0]).toMatchObject({ format: 'csv', legacy: true, encoding: 'windows-1251' })
  await userEvent.click(legacy)
  expect(screen.queryByText('First')).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Encoding' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  expect(await screen.findByText('First')).toBeVisible()
  expect(options[1]).not.toHaveProperty('legacy')
  expect(options[1]).not.toHaveProperty('encoding')
})

it('validates a mapped CSV, applies its exact digest and reuses the write key after a lost response', async () => {
  const bodies: FormData[] = []
  const keys: (string | null)[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('csrf')
    if (url.endsWith('exports/file')) {
      expect(headers.get('Idempotency-Key')).not.toBe(keys[2])
      return Response.json({ ...job, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cd' }, { status: 202 })
    }
    expect(headers.has('Content-Type')).toBe(false)
    keys.push(headers.get('Idempotency-Key'))
    const body = init.body as FormData
    bodies.push(body)
    if (url.endsWith('preview')) return Response.json(bodies.length === 1 ? preview : { ...preview, digest: 'abc' })
    if (bodies.length === 3) throw new TypeError('network')
    return Response.json(job, { status: 202 })
  })
  vi.stubGlobal('fetch', fetcher)
  await open({}, 'Direct import')
  await userEvent.upload(await screen.findByLabelText('Worksheet'), new File(['Title\nFirst'], 'albums.csv'))
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  expect(await screen.findByText('First')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Start import' })).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Validate rows' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Start import' }))
  await screen.findByRole('alert')
  await reopen('Direct export')
  await userEvent.click(await screen.findByRole('button', { name: 'Start export' }))
  await screen.findByRole('button', { name: 'Download' })
  await reopen('Direct import')
  await screen.findByRole('alert')
  await userEvent.click(screen.getByRole('button', { name: 'Start import' }))
  expect(await screen.findByText('Completed')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
  expect(bodies).toHaveLength(4)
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

it('shows omitted worksheet reasons and clears the report when the worksheet changes', async () => {
  const failed = { ...preview, rows: 21, invalidRows: 21, errors: [{ row: 2, field: 'title', code: 'required' }],
    diagnostic: { eventId: job.id, code: 'invalid_sheet', truncated: true, additional: 1,
      reasons: [{ row: 2, code: 'required', target: { scope: 'record', path: ['title'] }, message: { key: 'required' } }] } }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json(failed)))
  await open({}, 'Direct import')
  await userEvent.upload(screen.getByLabelText('Worksheet'), new File(['Title\nFirst'], 'albums.csv'))
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Validate rows' }))
  expect(await screen.findByText('Some reasons were omitted · +1')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Copy safe details' })).toBeVisible()
  await userEvent.click(screen.getByRole('checkbox', { name: /Legacy worksheet/ }))
  expect(screen.queryByText(/Some reasons were omitted/)).toBeNull()
})

it('stores a worksheet failure even when polling finishes after closing the import dialog', async () => {
  const { DiagnosticHistory, useDiagnosticHistory } = await import('./DiagnosticReport')
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: 'sheet-owner' })
  function History() {
    useDiagnosticHistory('csrf')
    return <DiagnosticHistory dark={false} />
  }
  let finish!: (value: Response) => void
  const result = new Promise<Response>(resolve => { finish = resolve })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json({ ...preview, digest: 'abc' }))
    .mockResolvedValueOnce(Response.json({ ...job, state: 'running' }))
    .mockReturnValueOnce(result))
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <History />
    <Exchange />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(screen.getByRole('button', { name: 'Direct import' }))
  await userEvent.upload(screen.getByLabelText('Worksheet'), new File(['Title\nFirst'], 'albums.csv'))
  await userEvent.click(screen.getByRole('button', { name: 'Read columns' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Validate rows' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Start import' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Close' }))
  finish(Response.json({ ...job, state: 'failed', rowFailure: { row: 1, issues: [{ field: 'title', code: 'required' }] },
    diagnostic: { eventId: job.id, code: 'permanent_failure', reasons: [
      { row: 2, code: 'required', target: { scope: 'record', path: ['title'] }, message: { key: 'required' } },
    ] } }))
  expect(await screen.findByText(/Source row 2/)).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Direct import' }))
  expect(await screen.findByText('Row 2')).toBeVisible()
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  await userEvent.click(screen.getByRole('button', { name: 'Copy safe details' }))
  expect(JSON.parse(writeText.mock.calls[0][0]).reasons[0].row).toBe(2)
  writeText.mockRestore()
})
