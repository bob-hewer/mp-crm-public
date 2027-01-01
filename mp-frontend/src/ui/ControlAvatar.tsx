import { Avatar, AvatarFallback, AvatarImage } from '../components/ui/avatar'
import { useQuery } from '@tanstack/react-query'
import { useInView } from 'motion/react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { fetchThumbnail, type Thumbnail } from '../record-images'

export type AvatarValue = { src?: string | Thumbnail; initials: string }

function AvatarThumbnail({ image, root }: { image: Thumbnail; root: RefObject<HTMLSpanElement | null> }) {
  const visible = useInView(root, { once: true })
  const { data, isSuccess } = useQuery({
    queryKey: ['web', 'thumbnail', image.id, image.source],
    queryFn: ({ signal }) => fetchThumbnail(image, signal),
    enabled: visible,
    retry: false,
    gcTime: 0,
    refetchOnMount: false,
  })
  const blob = isSuccess ? data : undefined
  const [preview, setPreview] = useState<{ blob: Blob; src: string }>()
  useEffect(() => {
    if (!blob) {
      setPreview(undefined)
      return
    }
    const src = URL.createObjectURL(blob)
    setPreview({ blob, src })
    return () => URL.revokeObjectURL(src)
  }, [blob])
  // A different descriptor or a failed access check immediately drops the old image.
  const src = blob && preview?.blob === blob ? preview.src : undefined
  return <AvatarImage src={src} alt="" className="rounded-[inherit]" />
}

export function ControlAvatar({ avatar, className }: { avatar: AvatarValue; className: string }) {
  const root = useRef<HTMLSpanElement>(null)
  const { src, initials } = avatar
  return (
    <Avatar key={typeof src === 'string' ? src : src?.id} ref={root} aria-hidden
      className={`@container pointer-events-none size-auto aspect-square overflow-hidden after:rounded-[inherit] ${className}`}>
      {typeof src === 'object'
        ? <AvatarThumbnail image={src} root={root} />
        : src && <AvatarImage src={src} alt="" className="rounded-[inherit]" />}
      <AvatarFallback className="rounded-[inherit] text-tag-initials leading-none">{initials}</AvatarFallback>
    </Avatar>
  )
}
