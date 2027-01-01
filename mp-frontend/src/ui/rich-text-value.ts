import type { JSONContent } from '@tiptap/react'

const youtubeID = /^[a-zA-Z0-9_-]{11}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const kinds = ['image', 'audio', 'video'] as const
export type MediaKind = typeof kinds[number]
export type Media = { kind: MediaKind; src?: string | null; fileId?: string | null }

function externalURL(raw: unknown) {
  if (typeof raw !== 'string' || !raw.startsWith('https://') || /[\s\p{Cc}\\<>]/u.test(raw) ||
    new TextEncoder().encode(raw).length > 4096 || !URL.canParse(raw)) return
  const url = new URL(raw)
  if (url.hostname && !url.username && !url.password && !raw.startsWith('https:///')) return url
}

export function safeMedia(attrs: Record<string, unknown>): attrs is Media {
  return Object.keys(attrs).every(key => ['kind', 'src', 'fileId'].includes(key)) &&
    kinds.some(kind => kind === attrs.kind) && (
      attrs.fileId == null ? !!externalURL(attrs.src) :
        attrs.src == null && typeof attrs.fileId === 'string' && uuid.test(attrs.fileId) && /[1-9a-f]/.test(attrs.fileId)
    )
}

export function safeVideo(id: unknown): id is string {
  return typeof id === 'string' && youtubeID.test(id)
}

function youtube(url: URL) {
  if (url.port) return
  const host = url.hostname.replace(/^(www\.|m\.)/, '')
  if (host === 'youtu.be') return url.pathname.slice(1)
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return
  if (url.pathname === '/watch') return url.searchParams.get('v')
  return /^\/(?:embed|shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1]
}

export function mediaLink(raw: string, kind?: MediaKind | 'youtube'): JSONContent | undefined {
  const src = raw.trim()
  const url = externalURL(src)
  if (!url) return
  const videoId = youtube(url)
  if (safeVideo(videoId)) return { type: 'youtube', attrs: { videoId } }
  if (kind === 'youtube') return
  kind ??= /\.(jpe?g|gif|webp|png|bmp|avif)$/i.test(url.pathname) ? 'image' :
    /\.(mp3|ogg|wav|flac|m4a|opus|aac)$/i.test(url.pathname) ? 'audio' :
    /\.(mp4|webm|ogv|mov|m4v)$/i.test(url.pathname) ? 'video' : undefined
  if (kind) return { type: 'media', attrs: { kind, src } }
}

export function mediaKind(file: File) {
  return kinds.find(kind => file.type.startsWith(kind + '/'))
}

const blocks = new Set(['paragraph', 'heading', 'orderedList', 'bulletList', 'taskList', 'horizontalRule',
  'blockquote', 'codeBlock', 'table', 'columns', 'media', 'youtube'])
const inline = new Set(['text', 'hardBreak'])
const allowedMarks = new Set(['bold', 'italic', 'underline', 'strike', 'code'])
const language = /^[A-Za-z0-9_+#.-]{1,64}$/

function keys(attrs: object, ...allowed: string[]) {
  return Object.keys(attrs).every(key => allowed.includes(key))
}

// Reject unsupported documents before Tiptap could strip unknown content.
// Link and mention documents keep their existing plain read-only projection.
export function editableRoot(doc: JSONContent) {
  let count = 0
  function check(node: JSONContent, depth: number): boolean {
    if (!node || typeof node !== 'object' || !node.type || ++count > 10000 || depth > 12 ||
      !keys(node, 'type', 'content', 'attrs', 'marks', 'text')) return false
    const { type, attrs = {}, content = [], marks = [] } = node
    if (!Array.isArray(content) || !Array.isArray(marks) || !attrs || Array.isArray(attrs) || typeof attrs !== 'object' ||
      !content.every(child => check(child, depth + 1))) return false
    if (type === 'text') return !node.content && keys(attrs) && typeof node.text === 'string' && !!node.text &&
      !node.text.includes('\0') && marks.every(mark => mark && keys(mark, 'type', 'attrs') && allowedMarks.has(mark.type) &&
        (mark.attrs === undefined || !!mark.attrs && !Array.isArray(mark.attrs) && typeof mark.attrs === 'object' && keys(mark.attrs))) &&
      new Set(marks.map(mark => mark.type)).size === marks.length && (marks.length < 2 || marks.every(mark => mark.type !== 'code'))
    if (node.text != null || node.marks) return false
    switch (type) {
      case 'youtube': return !node.content && keys(attrs, 'videoId') && safeVideo(attrs.videoId)
      case 'media': return !node.content && safeMedia(attrs)
      case 'horizontalRule': case 'hardBreak': return keys(attrs) && !node.content
      case 'codeBlock': return keys(attrs, 'language') && (attrs.language == null ||
        typeof attrs.language === 'string' && language.test(attrs.language)) && content.every(child => child.type === 'text' && !child.marks?.length)
      case 'heading': case 'paragraph': return (type === 'heading' ? keys(attrs, 'level') && Number.isInteger(attrs.level) &&
        attrs.level >= 1 && attrs.level <= 6 : keys(attrs)) && content.every(child => inline.has(child.type ?? ''))
      case 'columns': return keys(attrs) && content.length >= 2 && content.length <= 4 && content.every(child => child.type === 'column')
      case 'table': return keys(attrs) && content.length > 0 && content.every(child => child.type === 'tableRow' &&
        child.content?.length === content[0].content?.length)
      case 'tableRow': return keys(attrs) && content.length > 0 && content.every(child => ['tableHeader', 'tableCell'].includes(child.type ?? ''))
      case 'tableCell': case 'tableHeader':
        if (!keys(attrs, 'colspan', 'rowspan', 'colwidth', 'align') || attrs.colwidth != null || attrs.align != null ||
          attrs.colspan !== undefined && attrs.colspan !== 1 || attrs.rowspan !== undefined && attrs.rowspan !== 1) return false
        break
      case 'orderedList': case 'bulletList': case 'taskList':
        return (type === 'orderedList' ? keys(attrs, 'start', 'type') &&
          (attrs.start === undefined || Number.isInteger(attrs.start) && attrs.start >= 0 && attrs.start <= 10000) &&
          (attrs.type == null || ['1', 'a', 'A', 'i', 'I'].includes(attrs.type)) : keys(attrs)) &&
          content.length > 0 && content.every(child => child.type === (type === 'taskList' ? 'taskItem' : 'listItem'))
      case 'listItem': case 'taskItem':
        if (content[0]?.type !== 'paragraph' || (type === 'taskItem' ? !keys(attrs, 'checked') || typeof attrs.checked !== 'boolean' : !keys(attrs))) return false
        break
      case 'doc': case 'column': case 'blockquote': if (!keys(attrs)) return false; break
      default: return false
    }
    return content.length > 0 && content.every(child => blocks.has(child.type ?? ''))
  }
  if (doc?.type !== 'doc' || !check(doc, 1)) return false
  // Go's json.Marshal emits six-byte Unicode escapes for HTML characters
  // and line separators, which JSON.stringify leaves as one or three bytes.
  const json = JSON.stringify({ schemaVersion: 1, doc })
  let bytes = new TextEncoder().encode(json).length
  for (const [char] of json.matchAll(/[<>&\u2028\u2029]/g)) {
    bytes += char.charCodeAt(0) < 128 ? 5 : 3
    if (bytes > 1_000_000) return false
  }
  return bytes <= 1_000_000
}
