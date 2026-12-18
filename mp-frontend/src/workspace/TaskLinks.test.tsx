import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import TaskLinks from './TaskLinks'
import { changeTaskContexts, taskContextChanges, useTaskContexts } from './task-context-model'

const row = { id: '00000000-0000-4000-8000-000000000001', version: 3, values: {} }
const deal = { object: 'Deal', id: '00000000-0000-4000-8000-000000000002', title: 'Prototype' }
const contact = { object: 'Contact', id: '00000000-0000-4000-8000-000000000003', title: 'Alex' }

afterEach(() => vi.unstubAllGlobals())

function Field() {
  const query = useTaskContexts('csrf', row.id, row.version)
  return <FieldSet layout="linear" usage="card" locale="en">
    <TaskLinks dark={false} csrfToken="csrf" query={query} pages={query.data?.pages} row={row} writable caption="CRM" />
  </FieldSet>
}

function setup(read: (offset: number) => unknown, write: (body: unknown) => void) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/web/records') return Response.json({ revision: 'r', items: [deal, contact].map(({ object }) =>
      ({ object, navigation: true, actions: ['read', 'relate'] })) })
    if (url === '/api/web/tasks/contexts') return Response.json(read(JSON.parse(String(init.body)).offset))
    if (url === '/api/web/tasks/context') {
      write(JSON.parse(String(init.body)))
      return new Response(null, { status: 204 })
    }
    if (url === '/api/web/records/Deal/schema') return Response.json({
      object: 'Deal', revision: 'r', maxHops: 2, titleField: 'name', fields: {
        name: { type: 'short_text', create: true, update: true, multiple: false, attributes: [] },
      },
    })
    if (url === '/api/web/records/Deal/query') return Response.json({
      items: [{ id: deal.id, version: 1, values: { name: deal.title } }],
    })
    throw new Error(url)
  })
  vi.stubGlobal('fetch', fetch)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Field />
  </QueryClientProvider></I18nProvider>)
  return fetch
}

it('loads every page before editing and changes only the authorized edge', async () => {
  const user = userEvent.setup()
  const write = vi.fn()
  const read = vi.fn((offset: number) => {
    const items = write.mock.calls.length ? [deal] : [{ ...deal, removable: true }, deal, { ...contact, removable: true }]
    return { multiple: true, canAttach: true, items: items.slice(offset, offset + 1),
      nextOffset: offset + 1 < items.length ? offset + 1 : undefined }
  })
  setup(read, write)
  await screen.findByRole('link', { name: 'Alex' })
  expect(screen.getAllByRole('link')).toHaveLength(2)
  expect(screen.queryByRole('button', { name: 'Remove Prototype' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Remove Alex' }))
  await waitFor(() => expect(screen.queryByText('Alex')).toBeNull())
  expect(await screen.findByRole('link', { name: 'Prototype' })).toHaveAttribute('href', '/crm/Deal/record/' + deal.id)
  expect(screen.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false')
  expect(read.mock.calls).toEqual([[0], [1], [2], [0]])
  expect(write.mock.calls).toEqual([[{ id: row.id, version: row.version, object: 'Contact', recordId: contact.id, remove: true }]])
})

it('offers only the original object for a missing imported owner and then protects it', async () => {
  const user = userEvent.setup()
  const write = vi.fn()
  const fetch = setup(() => ({ scope: 'crm:Deal', canAttach: !write.mock.calls.length, items: write.mock.calls.length ? [deal] : [] }), write)
  await user.click(await screen.findByRole('combobox', { name: 'CRM' }))
  await user.click(await screen.findByRole('option', { name: /Prototype/ }))
  await screen.findByRole('link', { name: 'Prototype' })
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  expect(fetch.mock.calls.some(([url]) => url.includes('/Contact/'))).toBe(false)
  expect(write.mock.calls).toEqual([[{ id: row.id, version: row.version, object: 'Deal', recordId: deal.id, remove: false }]])
})

it('stops at a rejected change and reloads the applied portion without replacing protected or hidden links', async () => {
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
  vi.stubGlobal('fetch', fetch)
  const sameId = { ...contact, id: deal.id }
  const changes = taskContextChanges([deal, { ...contact, removable: true }],
    [sameId, sameId, { ...deal, id: row.id }, { object: 'Task', id: row.id }], ['Deal', 'Contact'])
  expect(changes).toEqual([
    { object: 'Contact', id: deal.id, remove: false },
    { object: 'Deal', id: row.id, remove: false },
    { object: 'Contact', id: contact.id, remove: true },
  ])
  await expect(changeTaskContexts(client, 'csrf', row, changes)).rejects.toMatchObject({ status: 409 })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['crm', 'task-contexts', row.id] })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['crm', 'tasks', 'Contact'] })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['crm', 'task-workspace'] })
})
