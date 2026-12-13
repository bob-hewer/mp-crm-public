import { IconPhoto, IconPhotoPlus, IconReplace, IconTrash, IconUser } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { ButtonControl } from './ActionControls'
import { defaultAppearance } from './control-appearance'
import { FieldMessage } from './feedback/Feedback'

type Labels = (key: 'addImage' | 'replaceImage' | 'removeImage' | 'invalidImage' | 'largeImage') => string
const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

// The two modes are views of one local file. The editor's host owns that
// file and any eventual upload. A browser object URL is never a receipt.
export function RecordImage({ mode, label, value, onValueChange, disabled, dark, t }: {
  mode: 'avatar' | 'cover'
  label: string
  value: File | null
  onValueChange: (next: File | null) => void
  disabled: boolean
  dark: boolean
  t: Labels
}) {
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<{ file: File; url: string }>()
  const [error, setError] = useState<'largeImage' | 'invalidImage'>()
  const request = useRef(0)
  useEffect(() => {
    setError(undefined)
    if (!value) {
      setPreview(undefined)
      return
    }
    const url = URL.createObjectURL(value)
    setPreview({ file: value, url })
    return () => URL.revokeObjectURL(url)
  }, [value])
  useEffect(() => () => { request.current++ }, [disabled, value])

  async function pick(file: File) {
    const attempt = ++request.current
    if (!formats.includes(file.type)) return setError('invalidImage')
    if (file.size > 32 * 1024 * 1024) return setError('largeImage')
    const url = URL.createObjectURL(file)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      if (request.current !== attempt) return
      const { naturalWidth: width, naturalHeight: height } = image
      if (width > 8192 || height > 8192 || width * height > 16_000_000) return setError('largeImage')
      onValueChange(file)
    } catch {
      if (request.current === attempt) setError('invalidImage')
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  const avatar = mode === 'avatar'
  const Icon = avatar ? IconUser : IconPhoto
  const { border, radius } = defaultAppearance
  const action = { dark, border, radius, tone: 'content', variant: 'subtle' } as const
  return (
    <div role="group" aria-label={label} data-image-mode={mode}
      className="grid min-w-0 justify-items-start gap-2 self-start aria-disabled:opacity-50 aria-disabled:grayscale"
      aria-disabled={disabled}>
      <span className="text-xs text-muted">{label}</span>
      <div className={`relative grid place-items-center overflow-hidden bg-elevated text-muted inset-ring inset-ring-control-border
        ${avatar ? 'size-24 rounded-full' : 'h-24 w-full rounded-lg'}`}>
        {preview?.file === value ? <img src={preview.url} alt={label} className="absolute inset-0 size-full object-cover" />
          : <Icon aria-hidden className="size-8" />}
      </div>
      <input ref={input} hidden disabled={disabled} type="file" aria-label={label} accept={formats.join(',')}
        onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void pick(file)
        }} />
      <div className="flex flex-wrap gap-1">
        <ButtonControl label={t(value ? 'replaceImage' : 'addImage')} disabled={disabled}
          leading={value ? <IconReplace /> : <IconPhotoPlus />} appearance={action} onClick={() => input.current?.click()} />
        {value && <ButtonControl label={t('removeImage')} title={t('removeImage')} iconOnly leading={<IconTrash />}
          disabled={disabled} appearance={{ ...action, variant: 'ghost' }}
          onClick={() => { request.current++; onValueChange(null) }} />}
      </div>
      {error && <div role="alert"><FieldMessage dark={dark} tone="error">{t(error)}</FieldMessage></div>}
    </div>
  )
}
