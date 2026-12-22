import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import { RecordFields } from '../ui/field-edit'
import { TaskCardStage } from './TaskCardStage'

const task = '00000000-0000-4000-8000-000000000001'
const boardId = '00000000-0000-4000-8000-000000000002'
const first = '00000000-0000-4000-8000-000000000003'
const next = '00000000-0000-4000-8000-000000000004'
const row = { object: 'Task', id: task, version: 3, values: { status: 'open', boardId, stageId: first, stageName: 'Recording' } }
const schema = { object: 'Task', revision: 'r', maxHops: 1, fields: {
  stage: {
    type: 'relation', relation: 'one', targets: ['TaskStage'], create: true, update: true, multiple: false,
    attributes: [
      { key: 'stageId', kind: 'uuid', role: 'id', sortable: false },
      { key: 'stageName', kind: 'text', role: 'name', sortable: false },
    ],
  },
} }
const props = { dark: false, csrfToken: 'csrf', schema, row, writable: true }

function setup() {
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetch)
  fetch.mockResolvedValueOnce(Response.json({ items: [
    { id: first, version: 1, values: { name: 'Recording', boardId } },
    { id: next, version: 1, values: { name: 'Mix', boardId } },
    { id: boardId, version: 1, values: { name: 'Unrelated', boardId: first } },
  ] }))
  const wrapper = ({ children }: PropsWithChildren) =>
    <I18nProvider i18n={i18n}><QueryClientProvider client={client}><FieldSet layout="linear">{children}</FieldSet></QueryClientProvider></I18nProvider>
  return { wrapper, fetch }
}

afterEach(() => vi.unstubAllGlobals())

async function choose() {
  const user = userEvent.setup()
  const picker = screen.getByRole('combobox', { name: 'Status' })
  expect(picker.closest('[data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  expect(picker).toHaveTextContent('Recording')
  await waitFor(() => expect(picker).toBeEnabled())
  await user.click(picker)
  const option = await screen.findByRole('option', { name: 'Mix' })
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['Recording', 'Mix'])
  await user.click(option)
  return picker
}

it('shows the chosen column immediately without writing a status or declaring success early', async () => {
  const { wrapper, fetch } = setup()
  const saved = vi.fn()
  const changed = { ...row, version: 4, values: { ...row.values, stageId: next, stageName: 'Mix' } }
  let accept!: (response: Response) => void
  fetch.mockResolvedValueOnce(Response.json({ items: [changed] }))
    .mockImplementationOnce(() => new Promise(resolve => { accept = resolve }))
  const card = (snapshot: typeof row) =>
    <RecordFields object="Task" snapshot={snapshot} csrfToken="csrf" error="Error" conflict="Conflict" onSaved={saved}>
      <TaskCardStage {...props} row={snapshot} draft={false} />
    </RecordFields>
  const { rerender } = render(card(row), { wrapper })
  const picker = await choose()
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
  expect(picker).toHaveTextContent('Mix')
  expect(picker).toBeDisabled()
  expect(saved).not.toHaveBeenCalled()
  const [[query, criteria], [preview, plan], [apply, write]] = fetch.mock.calls
  expect(query).toBe('/api/web/records/TaskStage/query')
  expect(JSON.parse(String(criteria.body)).filter).toEqual({ field: 'board', op: 'has', value: boardId })
  expect([preview, apply]).toEqual(['/api/web/tasks/preview', '/api/web/tasks/apply'])
  for (const request of [plan, write]) {
    expect(request.method).toBe('POST')
    expect(JSON.parse(String(request.body))).toEqual({ changes: [{ id: task, version: 3, values: { stageId: next } }] })
  }
  accept(Response.json({ items: [changed] }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  rerender(card(changed))
  expect(picker).toHaveTextContent('Mix')
})

it('keeps a board selection local while creating a task', async () => {
  const { wrapper, fetch } = setup()
  const onChange = vi.fn()
  render(<TaskCardStage {...props} draft onChange={onChange} />, { wrapper })
  const picker = await choose()
  await waitFor(() => expect(picker).toHaveTextContent('Mix'))
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ stageId: next })
  expect(fetch).toHaveBeenCalledOnce()
})

it('does not fetch columns or expose a task state or ID for unavailable and restricted boards', () => {
  const { wrapper, fetch } = setup()
  const input = { ...props, draft: true, onChange: vi.fn() }
  const { rerender } = render(<TaskCardStage {...input} row={{ ...row, values: { ...row.values, boardId: null } }} />, { wrapper })
  const picker = screen.getByRole('combobox', { name: 'Status' })
  expect(picker).toBeDisabled()
  expect(picker.textContent).toBe('')
  rerender(<TaskCardStage {...input} writable={false} />)
  expect(picker).toBeDisabled()
  expect(picker).toHaveTextContent('Recording')
  rerender(<TaskCardStage {...input} row={{ ...row, values: { ...row.values, stageName: first }, ruleStates: { stage: { editable: false } } }} />)
  expect(picker).toBeDisabled()
  expect(picker.textContent).toBe('')
  rerender(<TaskCardStage {...input} row={{ ...row, ruleStates: { stage: { visible: false } } }} />)
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})
