import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { PipelineStrip } from './PipelineStrip'

afterEach(() => vi.unstubAllGlobals())

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const row = { object: 'Order', id, version: 3, values: { phase: 'start' } }
const options = ['start', 'review', 'transfer', 'hold', 'recheck', 'won', 'lost'].map(key => ({ key, label: key }))
const schema = {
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

function mount(reply: () => Response, state: unknown = base) {
  const calls = vi.fn(async (_url: string, init: RequestInit) =>
    init.method === 'GET' ? Response.json(state) : reply())
  vi.stubGlobal('fetch', calls)
  const refresh = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <PipelineStrip schema={schema} dark={false} csrfToken="token" row={row} version={3} paused={false} refresh={refresh} />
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

it('shows entry and exit guard failures rather than a generic invalid stage value', async () => {
  mount(() => Response.json({ error: 'INVALID_RECORD', issues: [
    { field: 'phase', code: 'pipeline_entry' }, { field: 'phase', code: 'pipeline_exit' },
  ] }, { status: 400 }))
  fireEvent.click(await screen.findByRole('button', { name: 'review' }))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('The destination stage conditions are not met.')
  expect(alert).toHaveTextContent('The current stage exit conditions are not met.')
})

const visit = { stage: 'start', enteredAt: '2026-03-20T08:30:00Z', durationSeconds: 3781 }

it('shows entry and duration from the current visit with no extra fetch', async () => {
  const { calls } = mount(() => Response.json({}), { ...base, history: [visit] })
  expect(await screen.findByRole('time')).toHaveAttribute('datetime', visit.enteredAt)
  expect(screen.getByText('01:03:01')).toBeVisible()
  expect(calls).toHaveBeenCalledOnce()
})

it.each([[], [{ ...visit, exitedAt: '2026-03-20T09:33:01Z' }], [{ ...visit, stage: 'hold' }, visit]].map(history => ({ history })))(
  'does not substitute old or unavailable stage history for current data ($history)', async ({ history }) => {
    mount(() => Response.json({}), { ...base, history })
    await screen.findByRole('button', { name: 'review' })
    expect(screen.queryByRole('time')).toBeNull()
  })

it('blocks commands against a stale model and offers a refresh', async () => {
  const { calls, refresh } = mount(() => Response.json({}), { ...base, modelRevision: 'r2', history: [visit] })
  expect(await screen.findByRole('button', { name: 'review' })).toBeDisabled()
  expect(screen.queryByRole('time')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
