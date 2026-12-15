import type { JSONContent } from '@tiptap/react'
import { z } from 'zod'

const utf8 = new TextEncoder()
const length = (text: string) => Array.from(text).length

export function commentLinkAllowed(href: string) {
  if (!/^https?:\/\/[^/]/i.test(href) || /[\s\p{Cc}\\]/u.test(href) || utf8.encode(href).length > 2048) return false
  try {
    const url = new URL(href)
    return !!url.hostname && !url.username && !url.password && !href.split('/')[2].includes('@')
  } catch {
    return false
  }
}

const styles = ['bold', 'italic', 'strike', 'code'] as const
const span = z.object({
  from: z.int().nonnegative(), to: z.int().positive(),
  bold: z.boolean().optional(), italic: z.boolean().optional(), strike: z.boolean().optional(),
  code: z.boolean().optional(), href: z.string().refine(commentLinkAllowed).optional(),
})
type Span = z.infer<typeof span>

export const commentFormat = span.array().max(256)

export function withinFormatLimit(format: Span[]) {
  return format.length <= 256 && format.reduce((bytes, mark) => bytes + (mark.href ? utf8.encode(mark.href).length : 0), 0) <= 16384
}

// Mention labels are subject to read permissions. Offsets refer only to the
// remaining text, in Unicode code points so supplementary characters count once.
export function messageBody(body?: JSONContent) {
  const mentions = new Set<string>()
  const format: Span[] = []
  let offset = 0
  let text = ''
  for (const [index, paragraph] of (body?.content ?? []).entries()) {
    if (index) {
      text += '\n'
      offset++
    }
    for (const node of paragraph.content ?? []) {
      if (node.type === 'mention') {
        if (typeof node.attrs?.id === 'string') mentions.add(node.attrs.id)
        continue
      }
      const part = node.type === 'hardBreak' ? '\n' : node.text ?? ''
      if (!part) continue
      const from = offset
      text += part
      offset += length(part)
      if (!node.marks?.length) continue
      const run: Span = { from, to: offset }
      for (const style of styles) if (node.marks.some(mark => mark.type === style)) run[style] = true
      const href = node.marks.find(mark => mark.type === 'link')?.attrs?.href
      if (typeof href === 'string') run.href = href
      if (run.href || styles.some(style => run[style])) format.push(run)
    }
  }
  if (mentions.size) {
    const skip = offset - length(text.trimStart())
    text = text.trim()
    const end = length(text)
    for (const run of format) {
      run.from = Math.max(0, run.from - skip)
      run.to = Math.min(end, run.to - skip)
    }
  }
  return { text, mentions: [...mentions], format: format.filter(run => run.from < run.to) }
}

export function formattedBody(text: string, format: Span[]): JSONContent {
  const points = Array.from(text)
  const content: JSONContent[] = []
  let pos = 0
  for (const run of format) {
    if (pos < run.from) content.push({ type: 'text', text: points.slice(pos, run.from).join('') })
    const marks: JSONContent['marks'] = styles.filter(style => run[style]).map(type => ({ type }))
    if (run.href) marks.push({ type: 'link', attrs: { href: run.href } })
    content.push({ type: 'text', text: points.slice(run.from, run.to).join(''), marks })
    pos = run.to
  }
  if (pos < points.length) content.push({ type: 'text', text: points.slice(pos).join('') })
  return { type: 'doc', content: [{ type: 'paragraph', content }] }
}
