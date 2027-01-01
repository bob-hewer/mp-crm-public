import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { DraftPipelineStrip, PipelineStrip } from './PipelineStrip'

afterEach(() => vi.unstubAllGlobals())

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const row = { object: 'Order', id, version: 3, values: { phase: 'start' } }
const options = ['start', 'review', 'transfer', 'hold', 'recheck', 'won', 'lost'].map(key => ({ key, label: key }))
const graph = { key: 'main', label: 'Main graph', field: 'phase', start: 'start', stages: options.map(o => o.key),
  success: 'won', failure: 'lost', startActions: ['review', 'transfer', 'won', 'lost'] }
const schema = {
  pipelines: [graph],
  object: 'Order', revision: 'r1', maxHops: 1, fields: {
    phase: { type: 'enum', create: true, update: false, multiple: false, settings: { options },
      attributes: [{ key: 'phase', kind: 'text', role: 'value', sortable: true }] },
  },
}
const base = {
  field: 'phase', modelRevision: 'r1', version: 3, stage: 'start', kind: 'start', history: [],
  transitions: ['review', 'transfer', 'hold', 'recheck'].map(to => ({ from: 'start', to, kind: 'move' })),
}

it('keeps the same visible stage inert while refreshing a card version and clears a denied pipeline', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const calls = vi.fn(async (_url: string, _init: RequestInit) => Response.json(base))
  calls.mockImplementationOnce(async () => Response.json(base))
    .mockImplementationOnce(async () => { await pending; return Response.json({ ...base, version: 4 }) })
    .mockImplementationOnce(async () => new Response(null, { status: 403 }))
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const strip = (version: number) => <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <PipelineStrip schema={schema} dark={false} csrfToken="token" row={row} version={version} paused={false} refresh={vi.fn()} />
  </QueryClientProvider></I18nProvider>
  const { rerender } = render(strip(3))
  const move = await screen.findByRole('button', { name: 'review' })
  rerender(strip(4))
  expect(move).toBeVisible()
  expect(move.closest('[inert]')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(move)
  expect(calls).toHaveBeenCalledTimes(2)
  release()
  await waitFor(() => expect(move.closest('[inert]')).toBeNull())
  expect(move).toBeEnabled()
  rerender(strip(5))
  await waitFor(() => expect(move).not.toBeInTheDocument())
})

function mount(reply: () => Response, state: unknown = base, source = schema, locale = 'en') {
  const calls = vi.fn(async (_url: string, init: RequestInit) =>
    init.method === 'GET' ? Response.json(state) : reply())
  vi.stubGlobal('fetch', calls)
  const refresh = vi.fn()
  render(<I18nProvider i18n={createI18n([locale])}><QueryClientProvider client={new QueryClient()}>
    <PipelineStrip schema={source} dark={false} csrfToken="token" row={row} version={3} paused={false} refresh={refresh} />
  </QueryClientProvider></I18nProvider>)
  return { calls, refresh }
}

it('opens an overflow transition and shows capacity rejection without dropping the card or issuing a write', async () => {
  const { calls, refresh } = mount(() => Response.json({ error: 'PIPELINE_CAPACITY' }, { status: 409 }))
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Available transitions' }))
  await user.click(await screen.findByRole('menuitem', { name: 'recheck' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Work in progress limit reached')
  expect(refresh).not.toHaveBeenCalled()
  expect(calls).toHaveBeenCalledTimes(2)
  expect(calls.mock.calls[1][0]).toContain('/transition-preview')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({ version: 3, modelRevision: 'r1', to: 'recheck', values: {} })
})

it('distinguishes route conditions from entry and exit guard failures', async () => {
  mount(() => Response.json({ error: 'INVALID_RECORD', issues: [
    { field: 'phase', code: 'pipeline_transition' }, { field: 'phase', code: 'pipeline_entry' }, { field: 'phase', code: 'pipeline_exit' },
  ] }, { status: 400 }))
  fireEvent.click(await screen.findByRole('button', { name: 'review' }))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('The transition conditions are not met.')
  expect(alert).toHaveTextContent('The destination stage conditions are not met.')
  expect(alert).toHaveTextContent('The current stage exit conditions are not met.')
})

it.each(['Завершить', 'Отмена'])('explains why open subtasks block %s without sending a write', async label => {
  const { calls } = mount(() => Response.json({ error: 'invalid_record', issues: [
    { object: 'Task', code: 'task_open_subtasks' },
  ] }, { status: 400 }), { ...base, stage: 'review', kind: 'normal',
    transitions: [{ from: 'review', to: 'won', kind: 'complete' }, { from: 'review', to: 'lost', kind: 'cancel' }],
  }, schema, 'ru')
  fireEvent.click(await screen.findByRole('button', { name: label }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/^Есть незакрытые подзадачи\.$/)
  expect(screen.getByRole('button', { name: 'review' })).toHaveAttribute('aria-current', 'step')
  expect(calls).toHaveBeenCalledTimes(2)
  expect(calls.mock.calls[1][0]).toMatch(/\/transition-preview$/)
})

it('keeps a parent list or date conflict distinct from an open subtask', async () => {
  mount(() => Response.json({ error: 'invalid_record', issues: [{ object: 'Task', code: 'task_parent' }] },
    { status: 400 }), base, schema, 'ru')
  fireEvent.click(await screen.findByRole('button', { name: 'review' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/^Проверьте список и сроки родительской задачи\.$/)
})

const visit = { stage: 'start', enteredAt: '2026-03-20T08:30:00Z', durationSeconds: 3781 }

it('keeps entry and elapsed time in the clock log only, with no extra fetch', async () => {
  const { calls } = mount(() => Response.json({}), { ...base, history: [visit] })
  const history = await screen.findByRole('button', { name: 'Stage history' })
  expect(screen.queryByRole('time')).toBeNull()
  expect(screen.queryByText('Main graph')).toBeNull()
  expect(screen.queryByText('01:03:01')).toBeNull()
  fireEvent.click(history)
  expect(await screen.findByRole('time')).toHaveAttribute('datetime', visit.enteredAt)
  expect(screen.getByText('01:03:01')).toBeVisible()
  expect(calls).toHaveBeenCalledOnce()
})

it('omits cancellation on a draft with a single outcome preceding the start', () => {
  const minimal = { ...graph, failure: undefined, stages: ['won', 'start'], startActions: ['won'] }
  render(<I18nProvider i18n={createI18n(['en'])}>
    <DraftPipelineStrip dark={false} schema={schema} graph={minimal} />
  </I18nProvider>)
  expect(screen.getByRole('button', { name: 'start' })).toHaveAttribute('aria-current', 'step')
  expect(screen.getByRole('button', { name: 'Complete' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
})

it('uses the selected pipeline on an unsaved draft without requesting or enabling transitions', () => {
  const calls = vi.fn()
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['ru'])}>
    <DraftPipelineStrip dark={false} schema={schema} graph={{ ...graph, completeLabel: 'Принять' }} />
  </I18nProvider>)
  expect(screen.getByRole('button', { name: 'start' })).toHaveAttribute('aria-current', 'step')
  for (const name of ['review', 'transfer', 'Принять', 'Отмена']) {
    expect(screen.getByRole('button', { name })).toBeDisabled()
  }
  expect(screen.queryByRole('button', { name: 'hold' })).toBeNull()
  expect(calls).not.toHaveBeenCalled()
})

it('reconstructs the prefix after reopening and leaves other visited stages in the log', async () => {
  mount(() => Response.json({}), { ...base, stage: 'review', kind: 'normal',
    transitions: [{ from: 'review', to: 'won', kind: 'complete' }, { from: 'review', to: 'lost', kind: 'cancel' }],
    history: ['review', 'won', 'hold', 'review'].map(stage => ({ ...visit, stage })) })
  expect(await screen.findByRole('button', { name: 'review' })).toHaveAttribute('aria-current', 'step')
  expect(screen.getByRole('button', { name: 'start' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Complete' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'hold' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'won' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Stage history' }))
  expect(await screen.findByRole('dialog')).toHaveTextContent('hold')
})

it('keeps individual action labels on the selected graph while sending the destination key', async () => {
  const support = { ...graph, key: 'support', completeLabel: 'Resolve', cancelLabel: 'Decline' }
  const { calls } = mount(() => Response.json({ error: 'PIPELINE_CAPACITY' }, { status: 409 }), {
    ...base, pipeline: 'support', transitions: [
      { from: 'start', to: 'won', kind: 'complete' }, { from: 'start', to: 'lost', kind: 'cancel' },
    ],
  }, { ...schema, pipelines: [graph, support] })
  expect(await screen.findByRole('button', { name: 'Decline' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  expect(calls.mock.calls[1][0]).toContain('/transition-preview')
  expect(JSON.parse(String(calls.mock.calls[1][1].body)).to).toBe('won')
})

it('blocks commands against a stale model and offers a refresh', async () => {
  const { calls, refresh } = mount(() => Response.json({}), { ...base, modelRevision: 'r2', history: [visit] })
  expect(await screen.findByRole('button', { name: 'review' })).toBeDisabled()
  expect(screen.queryByRole('time')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
