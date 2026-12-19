import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { useFieldPresentation } from '../field-presentation'
import { CardBody } from './CardBody'
import { CardColumnsContext, CardSizingContext, type CardColumns } from './card-columns'
import { CardFieldSlot } from './CardFrame'
import { useCommentDraft, type CardComment } from './CardComments'
import { fileTree, previewDocument } from './card-files'
import { initialCardLayout } from './card-layout'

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
