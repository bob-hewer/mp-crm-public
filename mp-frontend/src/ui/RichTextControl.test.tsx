import { act, fireEvent, render, screen } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import { expect, it, vi } from 'vitest'
import { CrmField } from './CrmField'
import { RichTextControl } from './RichTextControl'
import { editableRoot } from './rich-text-value'

it('keeps the last cell of a pasted spreadsheet when it is empty', async () => {
  const initial = { schemaVersion: 1 as const, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }
  render(<CrmField label="Sheet" fieldType="rich_text" dark={false}>
    {control => <RichTextControl {...control} t={key => key} onValueChange={vi.fn()} value={initial} />}
  </CrmField>)
  const field = await screen.findByRole('textbox', { name: 'Sheet' })
  const clipboardData = new DataTransfer()
  clipboardData.setData('text/plain', 'A\tB\n1\t\n')
  fireEvent.paste(field, { clipboardData })
  expect(Array.from(field.querySelectorAll('td'), cell => cell.textContent)).toEqual(['A', 'B', '1', ''])
})

it('counts HTML characters and line separators as six bytes each in the server document limit', () => {
  const code = (count: number) => ({
    type: 'doc', content: [{ type: 'codeBlock', content: [{ type: 'text', text: '<>&\u2028\u2029'.repeat(count) }] }],
  })
  expect(editableRoot(code(33_320))).toBe(true)
  expect(editableRoot(code(33_333))).toBe(false)
})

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

it('keeps table contents and formatting when moving blocks between columns and the main document', async () => {
  const change = vi.fn()
  const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'bold' }] }] })
  const columns = {
    type: 'columns', content: ['A', 'B'].map(text => ({ type: 'column', content: [p(text)] })),
  }
  render(<CrmField label="Article" fieldType="rich_text" dark={false}>
    {control => <RichTextControl {...control} t={key => key} onValueChange={change}
      value={{ schemaVersion: 1, doc: { type: 'doc', content: [columns, p('End')] } }} />}
  </CrmField>)
  const field = await screen.findByRole('textbox', { name: 'Article' })
  const editor = 'editor' in field && field.editor
  if (!(editor instanceof Editor)) throw Error('Document editor missing')
  expect(field.querySelectorAll('[data-column]')).toHaveLength(2)
  act(() => { editor.commands.setTextSelection(3) })
  fireEvent.keyDown(field, { key: 'ArrowDown', altKey: true })
  expect(editor.state.doc.child(0).child(1).toJSON().content).toEqual([p('A'), p('B')])
  fireEvent.keyDown(field, { key: 'ArrowDown', altKey: true })
  fireEvent.keyDown(field, { key: 'ArrowDown', altKey: true })
  expect(editor.getJSON().content?.slice(1)).toEqual([p('A'), p('End')])
  act(() => { editor.commands.undo() })
  expect(editor.state.doc.child(0).child(1).toJSON().content).toEqual([p('B'), p('A')])
  act(() => { editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true }) })
  expect(field.querySelectorAll('[data-column] th')).toHaveLength(2)
  act(() => { editor.commands.addRowAfter() })
  act(() => { editor.commands.addColumnAfter() })
  expect(field.querySelectorAll('tr')).toHaveLength(3)
  expect(field.querySelectorAll('th')).toHaveLength(3)
})

it('embeds a single media URL or YouTube ID and keeps other pasted input literal', async () => {
  const change = vi.fn()
  const initial = { schemaVersion: 1 as const, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }
  render(<CrmField label="Clip" fieldType="rich_text" dark={false}>
    {control => <RichTextControl {...control} t={key => key} onValueChange={change}
      value={initial} />}
  </CrmField>)
  const field = await screen.findByRole('textbox', { name: 'Clip' })
  const editor = 'editor' in field && field.editor
  if (!(editor instanceof Editor)) throw Error('Document editor missing')
  const paste = (text: string) => {
    act(() => { editor.view.pasteText(text) })
  }
  paste('https://youtu.be/abcdefghijk?t=10')
  expect(editor.getJSON().content?.[0]).toEqual({ type: 'youtube', attrs: { videoId: 'abcdefghijk' } })
  paste('https://example.org/film.mp4?a=1')
  expect(editor.getJSON().content).toContainEqual({ type: 'media', attrs: { kind: 'video', src: 'https://example.org/film.mp4?a=1', fileId: null } })
  paste('https://youtube.com.example.org/watch?v=abcdefghijk')
  paste('https://example.org/a.mp3 normal text')
  paste('javascript:alert("bad");')
  expect(editor.state.doc.textContent).toContain('https://youtube.com.example.org/watch?v=abcdefghijk')
  expect(editor.state.doc.textContent).toContain('https://example.org/a.mp3 normal text')
  expect(editor.state.doc.textContent).toContain('javascript:alert("bad");')
  act(() => { editor.view.pasteHTML('<table><tr><th>Heading</th></tr><tr><td style="text-align:right" colspan="2">Cell</td></tr></table><iframe src="https://example.org"></iframe>') })
  expect(field.querySelector('th')?.textContent).toBe('Heading')
  expect(field.querySelector('td')?.textContent).toBe('Cell')
  expect(field.querySelector('td')?.hasAttribute('colspan')).toBe(false)
  expect(field.querySelector('[src="https://example.org"]')).toBeNull()
})

it('rejects malformed embeds and excessive nesting without replacing the current draft', async () => {
  const change = vi.fn()
  const initial = { schemaVersion: 1 as const, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }
  render(<CrmField label="Draft" fieldType="rich_text" dark={false}>
    {control => <RichTextControl {...control} t={key => key} onValueChange={change} value={initial} />}
  </CrmField>)
  const field = await screen.findByRole('textbox', { name: 'Draft' })
  const editor = 'editor' in field && field.editor
  if (!(editor instanceof Editor)) throw Error('Document editor missing')
  act(() => { editor.commands.insertContent({ type: 'media', attrs: { kind: 'video', src: 'data:video/mp4;base64,AA==' } }) })
  act(() => { editor.commands.insertContent({ type: 'youtube', attrs: { videoId: 'x?evil' } }) })
  act(() => { editor.view.pasteHTML('<blockquote>'.repeat(12) + '<p>Too deep</p>' + '</blockquote>'.repeat(12)) })
  expect(change).not.toHaveBeenCalled()
  expect(editor.getJSON()).toEqual(initial.doc)
  expect(field.querySelector('iframe,video')).toBeNull()
})
