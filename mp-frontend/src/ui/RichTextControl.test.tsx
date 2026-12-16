import { act, fireEvent, render, screen } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import { expect, it, vi } from 'vitest'
import { CrmField } from './CrmField'
import { RichTextControl } from './RichTextControl'

it('keeps the selection and marks when moving several blocks and skips moves past the document edge', async () => {
  const [a, b, c] = ['A', 'B', 'C'].map(text => ({
    type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'bold' }] }],
  }))
  const change = vi.fn()
  render(<CrmField label="Notes" fieldType="rich_text" dark={false}>
    {control => <RichTextControl {...control} t={key => key} onValueChange={change}
      value={{ schemaVersion: 1, doc: { type: 'doc', content: [a, b, c] } }} />}
  </CrmField>)
  const field = await screen.findByRole('textbox', { name: 'Notes' })
  const editor = 'editor' in field && field.editor
  if (!(editor instanceof Editor)) throw Error('Document editor missing')
  // Each paragraph occupies three positions including its two boundaries.
  act(() => { editor.commands.setTextSelection({ from: 4, to: 8 }) })
  fireEvent.keyDown(field, { key: 'ArrowUp', altKey: true })
  expect(change).toHaveBeenLastCalledWith({ schemaVersion: 1, doc: { type: 'doc', content: [b, c, a] } })
  expect(editor.state.selection).toMatchObject({ from: 1, to: 5 })
  fireEvent.keyDown(field, { key: 'ArrowUp', altKey: true })
  expect(change).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(field, { key: 'ArrowDown', altKey: true })
  expect(change).toHaveBeenLastCalledWith({ schemaVersion: 1, doc: { type: 'doc', content: [a, b, c] } })
  expect(editor.state.selection).toMatchObject({ from: 4, to: 8 })
})
