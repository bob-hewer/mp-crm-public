import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { AssignmentAnswers, AssignmentBlock, useAssignmentList, WorkflowAssignmentCard, WorkflowAssignments } from './WorkflowAssignments'

const id = '97ea885b-49f0-49d5-87be-7e4584dfed8a'
const record = '3b4dafc3-e753-4841-9c64-2656fa0ca895'
const run = { id, process: 'review', object: 'Album', node: 'later', status: 'waiting', waitRevision: 4 }

function Inbox() {
  const list = useAssignmentList(true, false)
  return <>
    <WorkflowAssignments list={list} dark={false} open={vi.fn()} />
    <WorkflowAssignmentCard id={id} dark={false} csrfToken="csrf" close={vi.fn()} />
  </>
}

function mount(responder: (path: string, init: RequestInit) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    return responder(init.method + ' ' + url.slice('/api/web/'.length), init)
  })
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: 'owner' })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/crm/tasks/inbox/' + id]}><Inbox /></MemoryRouter>
  </QueryClientProvider></I18nProvider>)
}

const click = async (name: string, role = 'button') =>
  userEvent.click(await screen.findByRole(role, { name }))
function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
}
afterEach(() => vi.unstubAllGlobals())

it('answers an assignment without a linked record and refreshes the inbox after the answer', async () => {
  let answered = false
  mount((path, init) => {
    if (path === 'GET workflow-inbox?id=' + id || path === 'GET workflow-inbox?limit=50') return Response.json({ items: answered ? [] : [
      { ...run, task: { title: 'Send report', description: 'Report the final decision' },
        form: { comment: { kind: 'text', label: 'Decision', required: true } } },
    ] })
    expect(path).toBe('POST workflow-runs/' + id + '/answer')
    expect(JSON.parse(String(init.body))).toEqual({ node: 'later', waitRevision: 4, values: { comment: 'Ready' } })
    answered = true
    return new Response(null, { status: 204 })
  })
  await screen.findByRole('heading', { name: 'Send report' })
  expect(await screen.findByRole('listitem')).toHaveTextContent('Send report')
  await screen.findByText('Report the final decision')
  await click('Fill in form')
  expect(await screen.findByRole('dialog')).toHaveTextContent('Report the final decision')
  await click('Send answer')
  expect(answered).toBe(false)
  fill('Decision', 'Ready')
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
  await screen.findByRole('alertdialog', { name: 'Discard changes?' })
  await click('No')
  expect(screen.getByDisplayValue('Ready')).toBeVisible()
  expect(answered).toBe(false)
  await click('Send answer')
  await screen.findByText('Answer sent')
  await waitFor(() => expect(screen.queryByRole('listitem')).toBeNull())
  expect(screen.queryByRole('button', { name: 'Fill in form' })).toBeNull()
  expect(answered).toBe(true)
})

it('retains the complete assignment draft after a rejected answer and retries with the corrected field', async () => {
  let attempts = 0
  let answered = false
  mount((path, init) => {
    if (path === 'GET workflow-inbox?id=' + id || path === 'GET workflow-inbox?limit=50') return Response.json({ items: answered ? [] : [
      { ...run, form: {
        count: { kind: 'integer', label: 'Count', required: true },
        price: { kind: 'decimal', label: 'Price' },
        notes: { kind: 'text[]', label: 'Notes' },
      } },
    ] })
    expect(path).toBe('POST workflow-runs/' + id + '/answer')
    attempts++
    expect(JSON.parse(String(init.body))).toEqual({
      node: 'later', waitRevision: 4, values: { count: attempts === 1 ? 2 : 3, price: '9.40', notes: ['Deliver', 'Today'] },
    })
    if (attempts === 1) return Response.json({ error: 'invalid_record', issue: { node: 'later', input: 'count' } }, { status: 400 })
    answered = true
    return new Response(null, { status: 204 })
  })
  await click('Fill in form')
  fill('Count', '2')
  fill('Price', '9.40')
  fill('Notes', 'Deliver')
  await click('Add · Notes')
  fill('Notes', 'Today')
  await click('Send answer')
  await screen.findByText('The server rejected the input without a reason. Check the form and report the problem.')
  expect(screen.getByText('Check this value.', { selector: '[role="alert"]' })).toBeInTheDocument()
  expect(screen.getByDisplayValue('9.40')).toBeVisible()
  expect(screen.getByDisplayValue('Deliver')).toBeVisible()
  expect(screen.getByDisplayValue('Today')).toBeVisible()
  fill('Count', '3')
  await click('Send answer')
  await screen.findByText('Answer sent')
  expect(attempts).toBe(2)
})

it('keeps form booleans named approved separate from an approval decision', async () => {
  let answered = false
  mount((path, init) => {
    if (path === 'GET workflow-inbox?id=' + id || path === 'GET workflow-inbox?limit=50') return Response.json({ items: answered ? [] : [
      { ...run, processLabel: 'Release album', nodeLabel: 'Review changes', recordId: record,
        recordLabel: 'Spring release', form: { approved: { kind: 'boolean', label: 'Reviewed', required: true } } },
    ] })
    expect(path).toBe('POST workflow-runs/' + id + '/answer')
    expect(JSON.parse(String(init.body))).toEqual({ node: run.node, waitRevision: 4, values: { approved: false } })
    answered = true
    return new Response(null, { status: 204 })
  })
  await screen.findByRole('heading', { name: 'Release album · Review changes' })
  expect(screen.getByRole('link', { name: 'Spring release' })).toHaveAttribute('href', '/crm/Album/record/' + record)
  await click('Fill in form')
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull()
  await click('Reviewed', 'combobox')
  await click('No', 'option')
  await click('Send answer')
  await screen.findByText('Answer sent')
})

it('leaves a linked question to the ordinary task list instead of duplicating its row', async () => {
  mount(() => Response.json({ items: [{ ...run, taskId: record, task: { title: 'Single question' } }] }))
  await screen.findByRole('heading', { name: 'Single question' })
  expect(screen.queryByRole('listitem')).toBeNull()
})

it('binds the task action to its exact wait revision and keeps the task open on dismissal', async () => {
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: 'owner' })
  const answer = vi.fn()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [{ ...run, taskId: record,
      task: { title: 'Sign contract' }, form: { name: { kind: 'text', required: true, label: 'Name' } } }] })
    answer(url, JSON.parse(String(init.body)))
    return new Response(null, { status: 204 })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}><MemoryRouter>
    <AssignmentAnswers dark={false} csrfToken="csrf">
      <AssignmentBlock dark={false} id={id} taskId={record} />
    </AssignmentAnswers>
  </MemoryRouter></QueryClientProvider></I18nProvider>)
  await click('Fill in form')
  await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' }))
  expect(answer).not.toHaveBeenCalled()
  await click('Fill in form')
  await screen.findByRole('dialog')
  fill('Name', 'Alex')
  await click('Send answer')
  await waitFor(() => expect(answer).toHaveBeenCalledWith('/api/web/workflow-runs/' + id + '/answer',
    { node: 'later', waitRevision: 4, values: { name: 'Alex' } }))
})
