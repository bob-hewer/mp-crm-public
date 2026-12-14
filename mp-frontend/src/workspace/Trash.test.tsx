import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Lifecycle } from './Trash'

afterEach(() => vi.unstubAllGlobals())

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const row = { id, version: 5, values: { name: 'Acme', code: null, city: null } }
const field = (key: string) => ({
  type: 'short_text', create: true, update: true, multiple: false, settings: { required: true, label: key },
  attributes: [{ key, role: 'value', kind: 'text', sortable: true }],
})
const schema = { object: 'Deal', revision: 'v1', maxHops: 2, fields: {
  code: field('code'), city: field('city'), private: { ...field('private'), update: false },
  customer: { ...field('customer'), relation: 'one' },
} }
const required = (key: string, target = id) => Response.json({
  error: 'validation_failed', issues: [{ object: 'Deal', id: target, code: 'required', field: key }],
}, { status: 400 })

function mount(handler: (path: string, init: RequestInit) => Response) {
  const calls = vi.fn(async (path: string, init: RequestInit) => handler(path, init))
  vi.stubGlobal('fetch', calls)
  const done = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Lifecycle dark={false} row={row} csrfToken="session" schema={schema} operation="restore" done={done} />
  </QueryClientProvider></I18nProvider>)
  return { calls, done }
}

async function click(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }))
}

it('keeps entered values through more validation errors, previews the correction and confirms once', async () => {
  const { calls, done } = mount((path, init) => {
    const body = JSON.parse(String(init.body))
    if (path.endsWith('/restore')) return Response.json({ ...row, version: 6 })
    if (!body.values?.code) return required('code')
    if (!body.values?.city) return required('city')
    return Response.json({ total: 3, counts: { Deal: 1, Note: 2 } })
  })
  await click('Restore')
  const code = await screen.findByRole('textbox', { name: 'code' })
  expect(code.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  expect(screen.getByRole('button', { name: 'Preview' })).toHaveClass('h-control-md')
  fireEvent.change(code, { target: { value: 'A01' } })
  await click('Preview')
  const city = await screen.findByRole('textbox', { name: 'city' })
  expect(screen.getByRole('textbox', { name: 'code' })).toHaveValue('A01')
  fireEvent.change(city, { target: { value: 'Lyon' } })
  await click('Preview')
  await screen.findByText(/Affected records.*3/)
  expect(screen.getByRole('button', { name: 'Confirm' })).toHaveClass('h-control-md')
  expect(done).not.toHaveBeenCalled()
  await click('Confirm')
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  const expected = { version: 5, values: { code: 'A01', city: 'Lyon' } }
  const [, , preview, commit] = calls.mock.calls
  expect(preview[0]).toBe('/api/web/records/Deal/' + id + '/lifecycle-preview')
  expect(JSON.parse(String(preview[1].body))).toEqual({ ...expected, action: 'restore' })
  expect(preview[1].headers).not.toHaveProperty('Idempotency-Key')
  expect(commit[0]).toBe('/api/web/records/Deal/trash/' + id + '/restore')
  expect(commit[1].headers).toHaveProperty('Idempotency-Key')
  expect(JSON.parse(String(commit[1].body))).toEqual(expected)
})

it.each([['code', 'different'], ['customer', id], ['private', id]])('does not edit an inaccessible or dependent %s', async (key, target) => {
  const { calls } = mount(() => required(key, target))
  await click('Restore')
  await screen.findByRole('alert')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(calls).toHaveBeenCalledOnce()
})
