import { Node, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { createContext, useContext, useEffect, useState } from 'react'
import type { RichTextLabels } from './RichTextFormatting'
import { safeMedia, safeVideo } from './rich-text-value'

export const DocumentContext = createContext<{ dark: boolean; t: RichTextLabels }>({ dark: false, t: key => key })

// Read through the protected attachment endpoint. The server sends a
// download disposition, so use a revocable URL for the verified bytes.
function useSource(fileId?: string | null) {
  const [loaded, setLoaded] = useState<{ id: string; url?: string }>()
  useEffect(() => {
    if (!fileId) return
    const controller = new AbortController()
    let url: string | undefined
    void fetch('/api/web/attachments/' + fileId, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        const bytes = await response.blob()
        if (controller.signal.aborted) return
        url = URL.createObjectURL(bytes)
        setLoaded({ id: fileId, url })
      }).catch(() => {
        if (!controller.signal.aborted) setLoaded({ id: fileId })
      })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [fileId])
  return loaded?.id === fileId ? loaded : undefined
}

function MediaView({ node, selected }: NodeViewProps) {
  const { t } = useContext(DocumentContext)
  const item = safeMedia(node.attrs) ? node.attrs : undefined
  const loaded = useSource(item?.fileId)
  const src = item?.src || loaded?.url
  const [failed, setFailed] = useState<string>()
  const video = node.type.name === 'youtube' && safeVideo(node.attrs.videoId) && node.attrs.videoId
  const common = { src, className: 'max-w-full max-h-96 rounded-md', onError: () => setFailed(src) }
  return <NodeViewWrapper contentEditable={false} className={selected ? 'ring-2 ring-accent' : ''}>
    {video ? <iframe title={t('youtube')} className="aspect-video w-full max-w-3xl rounded-md" loading="lazy"
      allow="encrypted-media; picture-in-picture; fullscreen" referrerPolicy="strict-origin-when-cross-origin"
      src={'https://www.youtube-nocookie.com/embed/' + video} /> :
      !item || (loaded && !src) || (src && failed === src) ? <span role="status">{t('mediaUnavailable')}</span> :
      !src ? <span aria-busy="true" /> :
      item.kind === 'image' ? <img {...common} alt={t('imageBlock')} referrerPolicy="no-referrer" /> :
      item.kind === 'audio' ? <audio {...common} controls preload="metadata" /> :
      <video {...common} controls preload="metadata" playsInline />}
  </NodeViewWrapper>
}

const MediaNode = Node.create({
  name: 'media', group: 'block', atom: true, draggable: true,
  addAttributes: () => ({ kind: { default: null }, src: { default: null }, fileId: { default: null } }),
  parseHTML: () => [{ tag: 'div[data-media]', getAttrs: el => {
    const attrs = { kind: el.dataset.media, src: el.dataset.source ?? null, fileId: el.dataset.file ?? null }
    return safeMedia(attrs) ? attrs : false
  } }],
  renderHTML: ({ node }) => ['div', {
    'data-media': node.attrs.kind, 'data-source': node.attrs.src, 'data-file': node.attrs.fileId,
  }],
  addNodeView: () => ReactNodeViewRenderer(MediaView),
})

const YouTubeNode = Node.create({
  name: 'youtube', group: 'block', atom: true, draggable: true,
  addAttributes: () => ({ videoId: { default: null } }),
  parseHTML: () => [{ tag: 'div[data-youtube]', getAttrs: el =>
    safeVideo(el.dataset.youtube) ? { videoId: el.dataset.youtube } : false }],
  renderHTML: ({ node }) => ['div', { 'data-youtube': node.attrs.videoId }],
  addNodeView: () => ReactNodeViewRenderer(MediaView),
})

export const mediaExtensions = [MediaNode, YouTubeNode]
