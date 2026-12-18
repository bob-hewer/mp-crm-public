import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { WorkflowTargets } from './WorkflowTargets'

const first = '4efac5ff-581d-4c7f-9f2d-c39f0e2f5ee9'
const next = '40abbaa9-b277-4c50-aee9-0f1730e401e2'
const missing = 'ec139a8d-d04d-4aeb-ae42-4fb399c3f043'

function mount(object: string, value: string | string[], locale: 'ru' | 'en' = 'en') {
  const field = object === 'Contact' ? 'fullName' : 'name'
  const schema = { revision: 'r', maxHops: 1, object, titleField: field, fields: {
    [field]: { type: 'short_text', create: true, update: true, multiple: false,
      attributes: [{ key: field, kind: 'text', role: 'value', sortable: true }] },
  } }
  const queries: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/records/' + object + '/schema') return Response.json(schema)
    if (url !== '/api/web/records/' + object + '/query') throw new Error('Unexpected request ' + url)
    const body = JSON.parse(String(init.body))
    queries.push(body)
    if (body.id === missing) return Response.json({ items: [] })
    const id = body.id || next
    const values = { systemCode: 'TECHNICAL', name: 'Other name', [field]: id === first ? 'Dispatch' : 'Retail' }
    return Response.json({ items: [{ id, version: 3, values }] })
  })
  const change = vi.fn()
  function Field() {
    const [ids, set] = useState(Array.isArray(value) ? value : [value])
    return <CrmField standalone dark={false} widthUnits="full" fieldType="relation" label="Target">
      {control => <WorkflowTargets control={control} dark={false} csrfToken="csrf" object={object}
        multiple={Array.isArray(value)} disabled={false} values={Array.isArray(value) ? ids : undefined}
        value={Array.isArray(value) ? undefined : ids[0]} change={(ids, version) => { set(ids); change(ids, version) }} />}
    </CrmField>
  }
  render(<I18nProvider i18n={createI18n([locale])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet usage="admin" locale={locale}><Field /></FieldSet>
  </QueryClientProvider></I18nProvider>)
  return { queries, change }
}

afterEach(() => vi.unstubAllGlobals())

it('hydrates the configured title, uses it for search and emits the chosen identity and version', async () => {
  const { queries, change } = mount('Contact', first)
  expect(screen.queryByText(first)).toBeNull()
  await screen.findByText('Dispatch')
  expect(screen.queryByText('Other name')).toBeNull()
  expect(change).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
  await userEvent.type(screen.getByRole('combobox', { name: 'Target' }), 'Ret')
  await userEvent.click(await screen.findByRole('option', { name: 'Retail' }))
  expect(queries).toContainEqual(expect.objectContaining({ fields: ['fullName'], search: 'Ret' }))
  expect(change).toHaveBeenLastCalledWith([next], 3)
})

it('lets the author replace an inaccessible target without flashing its UUID', async () => {
  const { change } = mount('TaskBoard', missing, 'ru')
  expect(screen.queryByText(missing)).toBeNull()
  await screen.findByText('Запись недоступна')
  await userEvent.click(screen.getByRole('button', { name: 'Очистить' }))
  expect(change).toHaveBeenCalledWith([], undefined)
})

it('keeps unavailable members and the saved order when adding another list', async () => {
  const { change } = mount('TaskList', [missing, first])
  await screen.findByText('Record unavailable')
  await screen.findByText('Dispatch')
  expect(screen.queryByText(missing)).toBeNull()
  await userEvent.click(screen.getByRole('combobox', { name: 'Target' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Retail' }))
  expect(change).toHaveBeenLastCalledWith([missing, first, next], undefined)
})
