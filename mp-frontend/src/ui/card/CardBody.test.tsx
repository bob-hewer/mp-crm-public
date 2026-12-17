import { act, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { useFieldPresentation } from '../field-presentation'
import { CardBody } from './CardBody'
import { CardColumnsContext, CardSizingContext, type CardColumns } from './card-columns'
import { CardFieldSlot } from './CardFrame'
import { assignSelf, CardPreviewBody, initialBody } from './CardPreviewBody'
import { useCommentDraft, type CardComment } from './CardComments'
import { fileTree, previewDocument, previewFileRecords } from './card-files'
import { useCardLabels } from './card-labels'
import { initialCardLayout } from './card-layout'

function Card({ task = true, locale = 'ru' }: { task?: boolean; locale?: 'ru' | 'en' }) {
  const [messages, setMessages] = useState<CardComment[]>([])
  const composer = useCommentDraft(message => setMessages(items => [...items, message]))
  const t = useCardLabels(locale)
  const [value, setValue] = useState(() => initialBody(task, [previewDocument(t('measurements'), t('measurementsContent'))]))
  const graph = fileTree(previewFileRecords(t, [
    { id: 'root', title: t('sampleFirst'), tasks: [], task, files: value.files },
    { id: 'client', title: t('sampleThird'), tasks: [], task: false, files: [previewDocument(t('contract'), t('contractContent'))] },
  ]), 'root')
  return <>
    <button onClick={() => setValue(assignSelf(value))}>Assign</button>
    <CardPreviewBody task={task} graph={graph} tasks={[]} locale={locale} dark={false} value={value} onChange={setValue}
      discussion={{ messages, composer }} tags={null} editor={null} stages={null} layout={initialCardLayout} />
  </>
}

it('keeps fields and drafts mounted and scrolls the description independently of a separate tab column', async () => {
  const card = (columns: CardColumns) => <CardColumnsContext value={columns}>
    <CardBody layout={initialCardLayout} dark={false} locale="en" label="Tabs" active="orders" select={vi.fn()}
      titleSlot={<input aria-label="Title" />} editor={<textarea aria-label="Description" data-description-text="" />}
      commentsLabel="Comments" comments={<input aria-label="Message" />}
      tabs={[{ id: 'orders', name: 'Orders', content: <input aria-label="Quantity" /> }]}>
      <input aria-label="Owner" />
    </CardBody>
  </CardColumnsContext>
  const { rerender } = render(card(1))
  const inputs = screen.getAllByRole('textbox')
  const message = screen.getByRole('textbox', { name: 'Message' })
  const editor = screen.getByRole('textbox', { name: 'Description' })
  const tabs = screen.getByRole('tablist')
  await userEvent.type(message, 'Draft')
  for (const columns of [2, 3, 2, 1] as const) {
    rerender(card(columns))
    for (const input of inputs) expect(input).toBeInTheDocument()
    expect(message).toHaveValue('Draft')
    expect(message).toHaveFocus()
    const scroll = editor.closest('[data-card-scroll]')
    expect(scroll).toHaveAttribute('data-scroll-group-y')
    expect(scroll?.contains(tabs)).toBe(columns === 1)
  }
  await userEvent.click(screen.getByRole('button', { name: 'Comments' }))
  expect(message).not.toBeVisible()
  rerender(card(3))
  expect(screen.queryByRole('button', { name: 'Comments' })).not.toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Comments' })).toContainElement(message)
  expect(message).toBeVisible()
  expect(message).toHaveValue('Draft')
  rerender(card(2))
  expect(screen.getByRole('button', { name: 'Comments' })).toHaveAttribute('aria-expanded', 'false')
  expect(message).not.toBeVisible()
})

it('limits columns to the regions available on this card, including a draft without a discussion', () => {
  const setLimit = vi.fn()
  const card = (tabs: boolean, discussion: boolean) => <CardSizingContext value={{ setLimit }}>
    <CardColumnsContext value={3}>
      <CardBody layout={initialCardLayout} dark={false} locale="en" label="Tabs" active="orders" select={vi.fn()}
        commentsLabel="Comments" comments={discussion && 'Messages'}
        tabs={tabs ? [{ id: 'orders', name: 'Orders', content: 'Open orders' }] : []} />
    </CardColumnsContext>
  </CardSizingContext>
  const { rerender } = render(card(true, true))
  expect(setLimit).toHaveBeenLastCalledWith(3)
  rerender(card(true, false))
  expect(setLimit).toHaveBeenLastCalledWith(2)
  rerender(card(false, false))
  expect(setLimit).toHaveBeenLastCalledWith(1)
  rerender(card(false, true))
  expect(setLimit).toHaveBeenLastCalledWith(2)
  expect(screen.getByRole('region', { name: 'Comments' })).toHaveTextContent('Messages')
})

it('uses the available main field width without remounting an active editor', async () => {
  function Editor() {
    const { layout } = useFieldPresentation()
    return <input data-layout={layout} />
  }
  const main = (width: number) => <div style={{ width }}><CardFieldSlot><Editor /></CardFieldSlot></div>
  const { rerender } = render(main(640))
  const input = screen.getByRole('textbox')
  expect(input).toHaveAttribute('data-layout', 'linear')
  await userEvent.type(input, 'draft')
  rerender(main(320))
  expect(input).toHaveAttribute('data-layout', 'linear')
  expect(input).toHaveFocus()
  rerender(main(630))
  expect(input).toHaveAttribute('data-layout', 'linear')
  expect(input).toHaveValue('draft')
  expect(input).toHaveFocus()
})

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

it('opens linked folders and keeps the editor mounted when collapsing comments', async () => {
  const user = userEvent.setup()
  render(<Card />)
  expect(screen.getByRole('tab', { name: /История/ })).toHaveAccessibleDescription('2')
  await user.click(screen.getByRole('tab', { name: 'Файлы' }))
  const tree = within(screen.getByRole('treegrid'))
  for (const name of ['Клиент', 'Кофейня «Маяк»']) await user.click(tree.getByText(name))
  await user.click(tree.getAllByText('Материалы')[1])
  expect(tree.getByText('Договор.txt')).toBeVisible()
  const input = screen.getByRole('textbox', { name: 'Комментарий к записи' })
  expect(screen.queryByRole('button', { name: 'Отправить' })).toBeNull()
  const toggle = screen.getByRole('button', { name: 'Комментарии' })
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(input).not.toBeVisible()
  await user.click(toggle)
  expect(input).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Комментарий к записи' })).toBe(input)
})

it('opens an audit contact without offering relation edits and keeps read-only dates visible', async () => {
  const user = userEvent.setup()
  render(<Card task={false} locale="en" />)
  expect(screen.getByText('Created at')).toBeVisible()
  expect(screen.getByText('Updated at')).toBeVisible()
  for (const name of ['Created at', 'Created by', 'Updated at', 'Updated by']) {
    expect(screen.getByText(name).closest('[data-field-type]')).toHaveAttribute('data-field-layout', 'tile')
  }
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
  const tab = screen.getByRole('tab', { name: 'Files' })
  expect(tab).toHaveAccessibleDescription('3')
  const files = screen.getByLabelText('Materials', { selector: 'input' })
  expect(files.closest('[data-field-type="attachments"]')).toHaveAttribute('data-field-layout', 'linear')
  await user.upload(files, new File(['print'], 'Proof.txt'))
  expect(tab).toHaveAccessibleDescription('4')
  await user.click(tab)
  expect(within(screen.getByRole('treegrid')).getByText('Proof.txt')).toBeVisible()
  await user.click(screen.getByRole('tab', { name: 'Details' }))
  await user.click(screen.getByRole('button', { name: 'Remove Proof.txt' }))
  expect(tab).toHaveAccessibleDescription('3')
  await user.click(tab)
  const tree = within(screen.getByRole('treegrid'))
  expect(tree.queryByText('Proof.txt')).toBeNull()
  expect(tree.getByText('Facade measurements.txt')).toBeVisible()
})

it('retains the comment and retry ID after failure, rejects duplicate sends and renews the ID after an edit', async () => {
  const post = vi.fn<(comment: CardComment) => Promise<void>>().mockRejectedValue(new Error('Offline'))
  const { result } = renderHook(() => useCommentDraft(post))
  act(() => result.current.change({ replyTo: 'example' }))
  expect(result.current.dirty).toBe(true)
  expect(result.current.canSend).toBe(false)
  const files = [new File(['test'], 'proof.txt')]
  act(() => result.current.change({ files }))
  await act(async () => { await Promise.all([result.current.send(), result.current.send()]) })
  expect(post).toHaveBeenCalledTimes(1)
  expect(result.current.error).toBe(true)
  expect(result.current.draft).toMatchObject({ replyTo: 'example', files })
  await act(async () => { await result.current.send() })
  expect(post.mock.calls[1][0].id).toBe(post.mock.calls[0][0].id)
  act(() => result.current.change({ body: { type: 'text', text: 'Updated' } }))
  post.mockResolvedValue(undefined)
  await act(async () => { await result.current.send() })
  expect(post.mock.calls[2][0].id).not.toBe(post.mock.calls[0][0].id)
  expect(result.current.draft).toEqual({ files: [] })
  expect(result.current.dirty).toBe(false)
  expect(result.current.error).toBe(false)
})

it('keeps expansion keys separate by path, includes files at depth four and counts shared originals once', () => {
  const names = ['root', 'job', 'customer', 'order', 'payment', 'extra']
  const rows = names.map((id, i) => ({
    id, title: id, folders: [
      { kind: 'attachments' as const, label: '', field: 'docs', files: [previewDocument('scan.txt', id)] },
      { kind: 'relation' as const, field: 'link', label: 'Links', records: [names[i+1], 'root', 'missing'] },
    ],
  }))
  const graph = fileTree(rows, 'root')
  expect(graph.count).toBe(5)
  expect(graph.entries[0].name).toBe('docs')
  const shared = fileTree([{ ...rows[0], folders: [...rows[0].folders,
    { kind: 'relation', field: 'other', label: 'Links', records: ['job'] }] }, ...rows.slice(1)], 'root')
  expect(shared.count).toBe(5)
  expect(shared.entries[1]).toMatchObject({ children: [{ id: 'root/link/job' }] })
  expect(shared.entries[2]).toMatchObject({ children: [{ id: 'root/other/job' }] })
})
