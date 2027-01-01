import type { Slice } from '@tiptap/pm/model'
import type { Editor, JSONContent } from '@tiptap/react'
import type { Transaction } from '@tiptap/pm/state'
import { mediaKind, mediaLink } from './rich-text-value'

// Parse into an inert tree before ProseMirror sees the HTML. Keep our
// serialized nodes and cell content, never active embeds or merged geometry.
export function cleanClipboard(html: string) {
  const root = document.createElement('template')
  root.innerHTML = html
  root.content.querySelectorAll('script,style,iframe,object,embed,img,video,audio,link,meta,svg,math,colgroup').forEach(node => node.remove())
  root.content.querySelectorAll('th,td').forEach(node => {
    for (const attr of ['style', 'align', 'colwidth', 'data-colwidth', 'rowspan', 'colspan']) node.removeAttribute(attr)
  })
  return root.innerHTML
}

export function pastedBlock(slice: Slice, data?: DataTransfer | null) {
  const first = slice.content.firstChild
  if (first?.type.name !== 'paragraph' || data?.getData('text/html').includes('data-pm-slice')) return
  const text = data?.getData('text/plain') || slice.content.textBetween(0, slice.content.size, '\n')
  const media = mediaLink(text)
  if (media) return media
  // A copied spreadsheet can arrive as TSV without an HTML representation.
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).map(line => line.split('\t'))
  if (lines.length < 2 || lines[0].length < 2 || !lines.every(line => line.length === lines[0].length)) return
  return {
    type: 'table', content: lines.map(row => ({
      type: 'tableRow', content: row.map(cell => ({
        type: 'tableCell', content: [{ type: 'paragraph', content: cell ? [{ type: 'text', text: cell }] : [] }],
      })),
    })),
  }
}

export type Upload = (file: File, signal: AbortSignal) => Promise<string>

// Map the insertion point through typing while bytes are in flight.
// Never insert into a disappeared editor, a cancelled edit or a code block.
export async function insertFiles(editor: Editor, files: File[], start: number, upload: Upload, signal: AbortSignal) {
  let pos = start
  const map = ({ transaction }: { transaction: Transaction }) => {
    pos = transaction.mapping.map(pos)
  }
  editor.on('transaction', map)
  try {
    const nodes: JSONContent[] = []
    for (const file of files) {
      const kind = mediaKind(file)
      if (!kind) throw new Error('Invalid media')
      const fileId = await upload(file, signal)
      if (signal.aborted || editor.isDestroyed || !editor.isEditable) return
      nodes.push({ type: 'media', attrs: { kind, fileId } })
    }
    if (!editor.state.doc.resolve(pos).parent.type.spec.code) {
      editor.chain().focus().insertContentAt(pos, [...nodes, { type: 'paragraph' }]).run()
    }
  } finally {
    editor.off('transaction', map)
  }
}
