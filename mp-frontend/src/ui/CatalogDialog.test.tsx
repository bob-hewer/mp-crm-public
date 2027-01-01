import { I18nProvider } from '@lingui/react'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { CatalogChoices } from './CatalogDialog'
import type { CatalogRow } from './catalog-model'

// Exercise the full draft without mounting a thousand sortable controls.
vi.mock('./records/RecordList', async importOriginal => ({
  ...await importOriginal<typeof import('./records/RecordList')>(),
  RecordList: ({ data, children }: { data: CatalogRow[]; children: (row: CatalogRow) => ReactNode }) => children(data[0]),
}))

it('replaces the entry row at the limit including hidden priorities and restores it after removal', () => {
  const options = [
    ...Array.from({ length: 999 }, (_, i) => ({ key: 'stage' + i, label: 'Stage ' + i })),
    { key: 'low', label: 'Low', active: false },
  ]
  const change = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <CatalogChoices dark={false} options={options} system="priority" usages={[]} onBlocked={vi.fn()} onChange={change} />
  </I18nProvider>)
  const message = 'The limit of 1,000 options has been reached'
  expect(screen.getByText(message)).toHaveClass('text-danger')
  expect(screen.queryByRole('button', { name: 'Add option' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove option · stage0' }))
  expect(screen.queryByText(message)).toBeNull()
  fireEvent.change(screen.getAllByLabelText('Option key').at(-1)!, { target: { value: 'extra' } })
  fireEvent.change(screen.getAllByLabelText('Value').at(-1)!, { target: { value: 'Extra' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add option' }))
  expect(change.mock.lastCall?.[0]).toHaveLength(1000)
  expect(screen.getByText(message)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Add option' })).toBeNull()
})
