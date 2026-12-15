import { z } from 'zod'

// Descriptors identify the generated PNG, never the original attachment.
export const imageVariant = z.object({
  id: z.guid(),
  width: z.int().positive(),
  height: z.int().positive(),
})
export type ImageVariant = z.infer<typeof imageVariant>

export type Thumbnail = ImageVariant & {
  source?: { object: string; id: string; field: string }
}

export const recordImages = z.object({
  avatar: imageVariant.optional(),
  cover: imageVariant.optional(),
})

export function avatarInitials(label: string) {
  return label.trim().split(/\s+/u, 2).map(word => Array.from(word)[0]).join('').toUpperCase()
}

export function recordAvatar(label: string, image?: Thumbnail) {
  return image && { src: image, initials: avatarInitials(label) }
}

export async function fetchThumbnail(image: Thumbnail, signal: AbortSignal) {
  const { id } = imageVariant.parse(image)
  const context = image.source
  const query = context ? '?' + new URLSearchParams({
    sourceObject: context.object, sourceId: context.id, sourceField: context.field,
  }) : ''
  const response = await fetch('/api/web/attachments/' + id + query, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
  })
  if (!response.ok) throw new Error('Image unavailable')
  // Attachments are returned as application/octet-stream with download disposition.
  const bytes = await response.blob()
  return bytes.slice(0, bytes.size, 'image/png')
}
