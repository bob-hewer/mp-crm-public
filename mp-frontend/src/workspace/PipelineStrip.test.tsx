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

function mount(reply: () => Response, state = base) {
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

it('blocks commands against a stale model and offers a refresh', async () => {
  const { calls, refresh } = mount(() => Response.json({}), { ...base, modelRevision: 'r2' })
  expect(await screen.findByRole('button', { name: 'review' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
