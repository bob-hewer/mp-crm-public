import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it } from 'vitest'
import { assignSelf, CardBody, initialBody } from './CardBody'
import { initialCardLayout } from './card-layout'

function Card({ task = true, locale = 'ru' }: { task?: boolean; locale?: 'ru' | 'en' }) {
  const [value, setValue] = useState(() => initialBody(task))
  return <>
    <button onClick={() => setValue(assignSelf(value))}>Assign</button>
    <CardBody task={task} locale={locale} dark={false} value={value} onChange={setValue}
      tags={null} editor={null} stages={null} layout={initialCardLayout} />
  </>
}

it('keeps the assigned record and restores a cleared relation on Escape', async () => {
  const user = userEvent.setup()
  render(<Card />)
  await user.click(screen.getByText('Assign'))
  const owner = within(screen.getByText('Исполнитель').closest('[data-field-type]')!)
  const assigned = owner.getByRole('link').textContent
  await user.click(owner.getByRole('button', { name: 'Очистить' }))
  expect(owner.getByRole('combobox')).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(owner.getByRole('link')).toHaveTextContent(assigned!)
})

it('opens linked folders and keeps plain text comments when collapsing the section', async () => {
  const user = userEvent.setup()
  render(<Card />)
  await user.click(screen.getByRole('button', { name: /Файлы/ }))
  await user.click(screen.getByRole('button', { name: /Кофейня/ }))
  expect(screen.getByText('Договор.pdf')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Комментарий' }))
  await user.type(screen.getByRole('textbox', { name: 'Комментарий' }), '<b>OK</b>')
  const toggle = screen.getByRole('button', { name: 'Комментарии' })
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.keyboard('{Enter}')
  expect(screen.getByRole('textbox', { name: 'Комментарий' })).toHaveValue('<b>OK</b>')
  await user.click(screen.getByRole('button', { name: 'Отправить' }))
  expect(screen.getByText('<b>OK</b>')).toBeVisible()
  await user.click(toggle)
  expect(screen.getByText('<b>OK</b>')).not.toBeVisible()
  await user.click(toggle)
  expect(screen.getByText('<b>OK</b>')).toBeVisible()
})

it('opens an audit contact without offering relation edits and keeps read-only dates visible', async () => {
  const user = userEvent.setup()
  render(<Card task={false} locale="en" />)
  expect(screen.getByText('Created at')).toBeVisible()
  expect(screen.getByText('Updated at')).toBeVisible()
  const author = within(screen.getByText('Created by').closest('[data-field-type]')!)
  expect(author.queryByRole('button')).not.toBeInTheDocument()
  await user.click(author.getByRole('link'))
  const modal = within(await screen.findByRole('dialog'))
  expect(modal.getByText('Project manager')).toBeVisible()
  await user.click(modal.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('retains the selected assignee when the example language changes', async () => {
  const user = userEvent.setup()
  const { rerender } = render(<Card />)
  await user.click(screen.getByRole('combobox', { name: 'Исполнитель' }))
  await user.click(await screen.findByRole('option', { name: 'Анна Котова' }))
  rerender(<Card locale="en" />)
  const owner = within(screen.getByText('Assignee').closest('[data-field-type]')!)
  expect(owner.getByRole('link')).toHaveTextContent('Anna Kotova')
})

it('allows local file additions and removal without changing the related branch', async () => {
  const user = userEvent.setup()
  render(<Card locale="en" />)
  await user.click(screen.getByRole('button', { name: 'Files 1' }))
  const files = screen.getByLabelText('Add files')
  expect(files.closest('[data-field-type="attachments"]')).toHaveAttribute('data-field-layout', 'tile')
  await user.upload(files, new File(['print'], 'Proof.txt'))
  expect(screen.getByRole('button', { name: 'Files 2' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Remove Proof.txt' }))
  expect(screen.getByRole('button', { name: 'Files 1' })).toBeVisible()
  expect(screen.getByText('Facade measurements.pdf')).toBeVisible()
})
